import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Type } from "@sinclair/typebox";
import type { ParseResult } from "../../../src/contracts/parse.js";
import { persistedFormat } from "../../../src/contracts/persisted-format.js";
import {
  optionalParser,
  prepareJsonWrite,
  quarantineFile,
  readJsonFile,
} from "../../../src/platform/fs/json-file.js";
import { findJsonSyntaxPosition } from "../../../src/core/text/json-syntax-error.js";
import { BROKEN_JSON_WITH_MARK, JSON_MARK, withQuotingJsonParser } from "../../helpers/broken-json.js";

const isRoot = process.getuid?.() === 0;
const NOW = 1_700_000_000_000;

type Doc = { n: number };
const parseDoc = (raw: unknown): ParseResult<Doc> =>
  typeof raw === "object" && raw !== null && typeof (raw as { n?: unknown }).n === "number"
    ? { ok: true, value: raw as Doc }
    : { ok: false, issues: [{ path: "/n", message: "expected number" }] };
const docFormat = { parse: parseDoc };

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-json-file-"));
  file = path.join(dir, "doc.json");
});

afterEach(() => {
  fs.chmodSync(dir, 0o755);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("readJsonFile (T-1229)", () => {
  it("JF-1 파일이 없으면 absent", () => {
    expect(readJsonFile(file, docFormat)).toEqual({ kind: "absent" });
  });

  it("JF-1b 경로 중간이 파일이면(ENOTDIR) 있을 수 없으므로 absent", () => {
    fs.writeFileSync(path.join(dir, "blocker"), "x");
    expect(readJsonFile(path.join(dir, "blocker", "doc.json"), docFormat)).toEqual({ kind: "absent" });
  });

  it("JF-2 그 자리에 폴더가 있으면(EISDIR) unreadable 이고 오류 코드가 실린다", () => {
    fs.mkdirSync(file);
    const read = readJsonFile(file, docFormat);
    expect(read.kind).toBe("unreadable");
    expect(read.kind === "unreadable" && read.reason).toMatch(/EISDIR/);
  });

  it.skipIf(isRoot)("JF-3 읽기 권한이 없으면 unreadable — corrupt 가 아니다", () => {
    fs.writeFileSync(file, JSON.stringify({ n: 1 }));
    fs.chmodSync(file, 0o000);
    try {
      const read = readJsonFile(file, docFormat);
      expect(read.kind).toBe("unreadable");
      expect(read.kind === "unreadable" && read.reason).toMatch(/EACCES/);
    } finally {
      fs.chmodSync(file, 0o600);
    }
  });

  it("JF-4 JSON 이 아니면 corrupt", () => {
    fs.writeFileSync(file, "{not json");
    expect(readJsonFile(file, docFormat).kind).toBe("corrupt");
  });

  it("JF-5 파서가 거부하면 corrupt — ParseResult 실패도, optionalParser 의 undefined 도", () => {
    fs.writeFileSync(file, JSON.stringify({ n: "x" }));
    expect(readJsonFile(file, docFormat)).toEqual({ kind: "corrupt", reason: "/n: expected number" });
    expect(readJsonFile(file, { parse: optionalParser(() => undefined) }).kind).toBe("corrupt");
  });

  it("JF-6 정상이면 ok 와 값", () => {
    fs.writeFileSync(file, JSON.stringify({ n: 3 }));
    expect(readJsonFile(file, docFormat)).toEqual({ kind: "ok", value: { n: 3 } });
    expect(readJsonFile(file, { parse: optionalParser((raw) => raw as Doc) })).toEqual({ kind: "ok", value: { n: 3 } });
  });
});

describe("quarantineFile (T-1229)", () => {
  it("성공하면 <file>.corrupt-<ms> 로 옮기고 바이트가 같다", () => {
    fs.writeFileSync(file, "{broken");
    expect(quarantineFile(file, NOW)).toEqual({ backupPath: `${file}.corrupt-${NOW}` });
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(`${file}.corrupt-${NOW}`, "utf-8")).toBe("{broken");
  });

  it("파일이 없으면 던지지 않고 error 를 돌려준다", () => {
    const moved = quarantineFile(file, NOW);
    expect(moved.backupPath).toBeUndefined();
    expect(typeof moved.error).toBe("string");
  });

  it.skipIf(isRoot)("폴더에 쓸 수 없으면 던지지 않고 원본 그대로", () => {
    fs.writeFileSync(file, "{broken");
    fs.chmodSync(dir, 0o555);
    const moved = quarantineFile(file, NOW);
    fs.chmodSync(dir, 0o755);
    expect(moved.error).toBeDefined();
    expect(fs.readFileSync(file, "utf-8")).toBe("{broken");
  });

  it("같은 ms 로 두 번 격리해도 첫 격리본은 지워지지 않는다", () => {
    fs.writeFileSync(file, "first");
    quarantineFile(file, NOW);
    fs.writeFileSync(file, "second");
    expect(quarantineFile(file, NOW).error).toBeDefined();
    expect(fs.readFileSync(`${file}.corrupt-${NOW}`, "utf-8")).toBe("first");
    expect(fs.readFileSync(file, "utf-8")).toBe("second");
  });
});

describe("prepareJsonWrite — 쓰는 쪽 정책 하나 (T-1229)", () => {
  it("ok 면 현재 값, absent 면 undefined 로 쓴다", () => {
    expect(prepareJsonWrite(file, docFormat, NOW)).toEqual({ kind: "write", current: undefined });
    fs.writeFileSync(file, JSON.stringify({ n: 1 }));
    expect(prepareJsonWrite(file, docFormat, NOW)).toEqual({ kind: "write", current: { n: 1 } });
  });

  it("corrupt 면 먼저 격리하고 빈 값에서 쓴다", () => {
    fs.writeFileSync(file, "{broken");
    const gate = prepareJsonWrite(file, docFormat, NOW);
    expect(gate).toMatchObject({ kind: "write", current: undefined, backupPath: `${file}.corrupt-${NOW}` });
    expect(fs.readFileSync(`${file}.corrupt-${NOW}`, "utf-8")).toBe("{broken");
  });

  it("corrupt 인데 격리가 실패하면 쓰지 않는다", () => {
    fs.writeFileSync(file, "{broken");
    fs.writeFileSync(`${file}.corrupt-${NOW}`, "older copy");
    expect(prepareJsonWrite(file, docFormat, NOW).kind).toBe("refuse");
    expect(fs.readFileSync(file, "utf-8")).toBe("{broken");
  });

  it("unreadable 이면 거부한다", () => {
    fs.mkdirSync(file);
    expect(prepareJsonWrite(file, docFormat, NOW).kind).toBe("refuse");
  });
});

describe("더 새 빌드가 쓴 파일 — newer (T-1542)", () => {
  const Schema = Type.Object(
    { version: Type.Literal(1), items: Type.Array(Type.Object({ a: Type.String() }, { additionalProperties: false })) },
    { additionalProperties: false },
  );
  const format = persistedFormat(Schema);
  const leftovers = (): string[] => fs.readdirSync(dir).filter((f) => f.includes(".corrupt-"));

  it.each([
    ["판 +1", { version: 2, items: [] }, false],
    ["최상위 모르는 칸", { version: 1, items: [{ a: "x" }], futureField: 1 }, true],
    ["항목 안 모르는 칸", { version: 1, items: [{ a: "x", b: 1 }] }, false],
  ])("T-1542 %s → newer, 쓰기는 newer 로 거부하고 옮기지 않는다", (_label, value, hasKnown) => {
    fs.writeFileSync(file, JSON.stringify(value));
    const before = fs.readFileSync(file, "utf-8");
    const read = readJsonFile(file, format);
    expect(read.kind).toBe("newer");
    expect(read.kind === "newer" && read.known !== undefined).toBe(hasKnown);
    expect(prepareJsonWrite(file, format, NOW)).toMatchObject({ kind: "refuse", cause: "newer" });
    expect(fs.readFileSync(file, "utf-8")).toBe(before);
    expect(leftovers()).toEqual([]);
  });

  it("T-1542 최상위 모르는 칸의 known 은 그 칸만 뺀 값", () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, items: [{ a: "x" }], futureField: 1 }));
    const read = readJsonFile(file, format);
    expect(read.kind === "newer" && read.known).toEqual({ version: 1, items: [{ a: "x" }] });
  });

  it.each([
    ["모르는 칸 + 진짜 불일치", { version: 1, items: "x", futureField: 1 }],
    ["낮은 판", { version: 0, items: [] }],
  ])("T-1542 %s 는 지금처럼 corrupt 로 격리된다", (_label, value) => {
    fs.writeFileSync(file, JSON.stringify(value));
    expect(readJsonFile(file, format).kind).toBe("corrupt");
    expect(prepareJsonWrite(file, format, NOW)).toMatchObject({ kind: "write", backupPath: `${file}.corrupt-${NOW}` });
  });

  const V2 = Type.Object(
    { version: Type.Literal(2), items: Type.Array(Type.Object({ a: Type.String() }, { additionalProperties: false })) },
    { additionalProperties: false },
  );

  it("T-1732 JW-1 옮기지 못한 옛 판은 쓰기 거부 — 옮기지 않고 그대로", () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, items: [] }));
    const before = fs.readFileSync(file, "utf-8");
    expect(readJsonFile(file, persistedFormat(V2))).toMatchObject({ kind: "newer", newer: { kind: "older", found: 1, known: 2 } });
    expect(prepareJsonWrite(file, persistedFormat(V2), NOW)).toMatchObject({ kind: "refuse", cause: "newer" });
    expect(fs.readFileSync(file, "utf-8")).toBe(before);
    expect(leftovers()).toEqual([]);
  });

  it("T-1732 JW-2 거부 이유는 종류별 — 옛 판과 더 새 판", () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, items: [] }));
    const older = prepareJsonWrite(file, persistedFormat(V2), NOW);
    expect(older.kind === "refuse" && older.reason).toContain("older version not upgraded");
    expect(older.kind === "refuse" && older.reason).not.toContain("written by a newer build");
    fs.writeFileSync(file, JSON.stringify({ version: 3, items: [] }));
    const newer = prepareJsonWrite(file, persistedFormat(V2), NOW);
    expect(newer.kind === "refuse" && newer.reason).toContain("written by a newer build");
  });
});

describe("T-1725 corrupt 이유는 위치만", () => {
  it.each(BROKEN_JSON_WITH_MARK)("T-1725 JF-7 %s — 파일 내용이 없고 위치가 있다", (_name, content) => {
    fs.writeFileSync(file, content);
    const at = findJsonSyntaxPosition(content)!;
    const expected = {
      kind: "corrupt",
      reason: `JSON parse failed: JSON syntax error (line ${at.line}, column ${at.column})`,
    };
    expect(readJsonFile(file, docFormat)).toStrictEqual(expected);
    // The parser's own error quotes the whole file here: none of it may come through.
    const read = withQuotingJsonParser(() => readJsonFile(file, docFormat));
    expect(read).toStrictEqual(expected);
    expect(JSON.stringify(read)).not.toContain(JSON_MARK);
  });
});
