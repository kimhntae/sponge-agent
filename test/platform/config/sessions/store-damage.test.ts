/**
 * T-1318 — `JsonMapFiles` 가 손상·읽기 불가를 호출마다 받은 `report` 로 알린다(대화 목록이 쓴다).
 * 손상은 파일을 옮긴 그 한 번(옮긴 경로), 읽기 불가는 원래 경로를 알린 뒤 전처럼 던진다.
 * T-1345 — 일부 항목만 거른 파일은 원본을 복사한 그 한 번 rejected(사본 경로·빠진 수)로 알린다(sessions.json).
 * T-1627 — 대화 목록은 맞지 않는 항목을 사본 없이 파일에 남기고 다시 쓰며, 객체(기동)마다 한 번 rejected(파일 경로)로 알린다.
 * T-1344 — 깨진 파일을 옮기지 못하면 원래 경로로 quarantine_failed 를 알리고 던진다(쓰기 거부). 항목 복사 실패는 쓰기만 거부한다.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ConversationListFiles,
  MapFileWriteRefusedError,
  SessionStoreFiles,
  type MapFileProblem,
} from "../../../../src/platform/config/sessions/store.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

let dir: string;
let file: string;
let problems: MapFileProblem[];
const report = (p: MapFileProblem) => problems.push(p);
const files = () => new ConversationListFiles(() => 4242);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-mapfile-damage-"));
  file = path.join(dir, "conversations.json");
  problems = [];
});
afterEach(() => {
  fs.chmodSync(dir, 0o700);
  if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("JsonMapFiles 손상 보고 (T-1318)", () => {
  it("USD-MF-1 깨진 파일 read → {}, 옮겨지고 옮긴 경로로 corrupt 1회", () => {
    fs.writeFileSync(file, "{not json");
    expect(files().read(file, undefined, report)).toEqual({});
    expect(problems).toEqual([{ kind: "corrupt", path: `${file}.corrupt-4242` }]);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(`${file}.corrupt-4242`, "utf-8")).toBe("{not json");
  });

  it("USD-MF-2 report 없이도 결과가 같고 던지지 않는다", () => {
    fs.writeFileSync(file, "{not json");
    const logger = new InMemoryStructuredLogger();
    expect(files().read(file, logger)).toEqual({});
    expect(fs.existsSync(`${file}.corrupt-4242`)).toBe(true);
    expect(logger.snapshot().filter((e) => e.event === "conversation-list.corrupt-reset")).toHaveLength(1);
  });

  it.skipIf(isRoot)("USD-MF-3 읽을 수 없는 파일 read → 원래 경로로 unreadable 1회 뒤 전처럼 던진다", () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, conversations: {} }));
    fs.chmodSync(file, 0o000);
    expect(() => files().read(file, undefined, report)).toThrow();
    expect(problems).toEqual([{ kind: "unreadable", path: file }]);
  });

  it("USD-MF-4 깨진 파일 update → 안의 다시 읽기에서 corrupt 1회, 갱신은 빈 맵 위에 적용된다", async () => {
    fs.writeFileSync(file, "{not json");
    await files().update(
      file,
      (store) => {
        expect(store).toEqual({});
      },
      undefined,
      report,
    );
    expect(problems).toEqual([{ kind: "corrupt", path: `${file}.corrupt-4242` }]);
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({ version: 1, conversations: {} });
  });

  it("USD-MF-5 일부 항목만 거른 파일은 rejected(파일 경로)로 한 번 알린다 — 사본 없이 파일에 남긴다 (T-1345 → T-1627)", () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, conversations: { bad: { foo: 1 } } }));
    expect(files().read(file, undefined, report)).toEqual({});
    expect(problems).toEqual([{ kind: "rejected", path: file, count: 1 }]);
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.existsSync(`${file}.corrupt-4242`)).toBe(false);
  });

  it.skipIf(isRoot)(
    "USD-MF-6 옮기지 못하면(폴더 쓰기 금지) read 가 던지고 quarantine_failed 를 알리며 update 는 원본을 덮지 않는다 (T-1344)",
    async () => {
      fs.writeFileSync(file, "{not json");
      fs.chmodSync(dir, 0o555);
      const f = files();
      expect(() => f.read(file, undefined, report)).toThrow(MapFileWriteRefusedError);
      expect(problems).toEqual([{ kind: "quarantine_failed", path: file }]);
      let calls = 0;
      await expect(f.update(file, () => void calls++, undefined, report)).rejects.toBeInstanceOf(
        MapFileWriteRefusedError,
      );
      expect(calls).toBe(0);
      expect(fs.readFileSync(file, "utf-8")).toBe("{not json");
    },
  );

  it("USD-MF-7 파일이 없으면 알리지 않는다", async () => {
    expect(files().read(file, undefined, report)).toEqual({});
    await files().update(file, () => undefined, undefined, report);
    expect(problems).toEqual([]);
  });
});

/**
 * T-1344 — 원본을 옆에 두지 못하면 그 파일에 쓰지 않는다. 쓰기 거부는 폴더가 쓸 수 있는 상태에서 사본 이름 충돌로 주입한다
 * (폴더 쓰기 금지는 save 도 막아 "거부" 와 "우연한 저장 실패" 를 가르지 못한다). 두 인스턴스 모두 같은 규칙.
 */
const item = (sessionId: string, at: number) => ({
  sessionId,
  createdAt: at,
  updatedAt: at,
  origin: { channel: "cli", seat: "agent:p:cli" },
  kind: "owner-direct",
  preview: "",
  usage: {
    totalRuns: 0,
    completedRuns: 0,
    failedRuns: 0,
    toolCalls: 0,
    assistantMessages: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
  },
});

const KINDS = [
  {
    name: "conversations.json",
    make: () => new ConversationListFiles(() => 4242),
    good: () => JSON.stringify({ version: 1, conversations: { a: item("a", 1) } }),
    mixed: () =>
      JSON.stringify({
        version: 1,
        conversations: { a: item("a", 1), b: { foo: 1 } },
      }),
    write: (store: Record<string, unknown>) => void (store["c"] = item("c", 2)),
    keysOnDisk: (raw: string) =>
      Object.keys((JSON.parse(raw) as { conversations: Record<string, unknown> }).conversations),
    /** T-1627: entries that do not fit stay in the file — no copy, so the copy cases do not apply. */
    copiesRejected: false,
  },
  {
    name: "sessions.json",
    make: () => new SessionStoreFiles(() => 4242),
    good: () => JSON.stringify({ "agent:p:a": { sessionId: "a", updatedAt: 1 } }),
    mixed: () =>
      JSON.stringify({
        "agent:p:a": { sessionId: "a", updatedAt: 1 },
        "agent:p:b": { sessionId: 5 },
      }),
    write: (store: Record<string, unknown>) => void (store["agent:p:c"] = { sessionId: "c", updatedAt: 2 }),
    keysOnDisk: (raw: string) => Object.keys(JSON.parse(raw) as Record<string, unknown>),
    copiesRejected: true,
  },
] as const;

describe.each(KINDS)("JsonMapFiles 원본 없이 쓰지 않는다 — $name (T-1344)", (kind) => {
  let target: string;
  let copy: string;
  beforeEach(() => {
    target = path.join(dir, kind.name);
    copy = `${target}.corrupt-4242`;
  });
  afterEach(() => {
    if (fs.existsSync(target)) fs.chmodSync(target, 0o600);
  });

  it("USD-MF-8 사본 이름이 이미 있으면 옮기지 않고 update 를 거부한다 — 원본·옛 사본 그대로, quarantine_failed 1회", async () => {
    fs.writeFileSync(target, "{not json");
    fs.writeFileSync(copy, "OLD COPY");
    let calls = 0;
    await expect(kind.make().update(target, () => void calls++, undefined, report)).rejects.toBeInstanceOf(
      MapFileWriteRefusedError,
    );
    expect(calls).toBe(0);
    expect(fs.readFileSync(target, "utf-8")).toBe("{not json");
    expect(fs.readFileSync(copy, "utf-8")).toBe("OLD COPY");
    expect(problems).toEqual([{ kind: "quarantine_failed", path: target }]);
  });

  it("USD-MF-9 충돌 사본을 치우면 다음 read 가 다시 옮겨 {} 와 corrupt 를 낸다", () => {
    fs.writeFileSync(target, "{not json");
    fs.writeFileSync(copy, "OLD COPY");
    const f = kind.make();
    expect(() => f.read(target, undefined, report)).toThrow(MapFileWriteRefusedError);
    fs.rmSync(copy);
    expect(f.read(target, undefined, report)).toEqual({});
    expect(problems).toEqual([
      { kind: "quarantine_failed", path: target },
      { kind: "corrupt", path: copy },
    ]);
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readFileSync(copy, "utf-8")).toBe("{not json");
  });

  it.runIf(kind.copiesRejected)("USD-MF-10 항목 거부 복사가 실패하면 read 는 맞는 항목, update 는 거부 — 원본·옛 사본 그대로", async () => {
    const raw = kind.mixed();
    fs.writeFileSync(target, raw);
    fs.writeFileSync(copy, "OLD COPY");
    const f = kind.make();
    expect(Object.keys(f.read(target, undefined, report))).toHaveLength(1);
    let calls = 0;
    await expect(f.update(target, () => void calls++, undefined, report)).rejects.toBeInstanceOf(
      MapFileWriteRefusedError,
    );
    expect(calls).toBe(0);
    expect(fs.readFileSync(target, "utf-8")).toBe(raw);
    expect(fs.readFileSync(copy, "utf-8")).toBe("OLD COPY");
    expect(problems).toEqual([]);
  });

  it.runIf(kind.copiesRejected)("USD-MF-11 복사가 계속 실패하면 update 는 두 번 다 거부된다", async () => {
    const raw = kind.mixed();
    fs.writeFileSync(target, raw);
    fs.writeFileSync(copy, "OLD COPY");
    const f = kind.make();
    await expect(f.update(target, kind.write)).rejects.toBeInstanceOf(MapFileWriteRefusedError);
    await expect(f.update(target, kind.write)).rejects.toBeInstanceOf(MapFileWriteRefusedError);
    expect(fs.readFileSync(target, "utf-8")).toBe(raw);
  });

  it.runIf(kind.copiesRejected)("USD-MF-12 충돌 사본을 치우면 다음 update 가 복사한 뒤 진행하고, 그다음은 다시 복사하지 않는다", async () => {
    const raw = kind.mixed();
    fs.writeFileSync(target, raw);
    fs.writeFileSync(copy, "OLD COPY");
    const f = kind.make();
    await expect(f.update(target, kind.write)).rejects.toBeInstanceOf(MapFileWriteRefusedError);
    fs.rmSync(copy);
    let calls = 0;
    await f.update(target, (store) => {
      calls++;
      kind.write(store);
    });
    expect(calls).toBe(1);
    expect(fs.readFileSync(copy, "utf-8")).toBe(raw);
    expect(kind.keysOnDisk(fs.readFileSync(target, "utf-8"))).toHaveLength(2);
    await f.update(target, kind.write);
    expect(fs.readdirSync(dir).filter((n) => n.startsWith(`${kind.name}.corrupt-`))).toEqual([
      `${kind.name}.corrupt-4242`,
    ]);
  });

  it.runIf(kind.copiesRejected)("USD-MF-13 항목 거부 + 복사 성공이면 update 성공, 복사한 그 한 번 rejected 1회 (T-1345)", async () => {
    fs.writeFileSync(target, kind.mixed());
    const f = kind.make();
    expect(Object.keys(f.read(target, undefined, report))).toHaveLength(1);
    await f.update(target, kind.write, undefined, report);
    expect(fs.existsSync(copy)).toBe(true);
    expect(problems).toEqual([{ kind: "rejected", path: copy, count: 1 }]);
  });

  it("USD-MF-14 옮기지 못하는 동안 read 는 매번 던지고 매번 quarantine_failed 를 낸다", () => {
    fs.writeFileSync(target, "{not json");
    fs.writeFileSync(copy, "OLD COPY");
    const f = kind.make();
    for (let i = 0; i < 3; i++) expect(() => f.read(target, undefined, report)).toThrow(MapFileWriteRefusedError);
    expect(problems).toEqual(
      Array.from({ length: 3 }, () => ({
        kind: "quarantine_failed",
        path: target,
      })),
    );
  });

  it.runIf(kind.copiesRejected)("USD-MF-15 복사 실패는 entries-rejected 경고의 backupError 로 남는다", () => {
    fs.writeFileSync(target, kind.mixed());
    fs.writeFileSync(copy, "OLD COPY");
    const logger = new InMemoryStructuredLogger();
    kind.make().read(target, logger, report);
    const warn = logger.snapshot().find((e) => String(e.event).endsWith(".entries-rejected"));
    expect(warn?.backupError).toEqual(expect.any(String));
    expect(warn?.backupPath).toBeUndefined();
  });

  it.skipIf(isRoot || !kind.copiesRejected)(
    "USD-MF-16 폴더 쓰기 금지 + 항목 거부 파일 → update 는 MapFileWriteRefusedError(EACCES 아님), updater 0회",
    async () => {
      const raw = kind.mixed();
      fs.writeFileSync(target, raw);
      fs.chmodSync(dir, 0o555);
      let calls = 0;
      await expect(kind.make().update(target, () => void calls++)).rejects.toBeInstanceOf(MapFileWriteRefusedError);
      expect(calls).toBe(0);
      expect(fs.readFileSync(target, "utf-8")).toBe(raw);
    },
  );

  it("USD-MF-17 정상 파일은 그대로 읽고 쓴다", async () => {
    fs.writeFileSync(target, kind.good());
    const f = kind.make();
    await f.update(target, kind.write, undefined, report);
    expect(kind.keysOnDisk(fs.readFileSync(target, "utf-8"))).toHaveLength(2);
    expect(problems).toEqual([]);
  });
});

/**
 * T-1627 — 대화 목록의 맞지 않는 항목은 파일에 원문 그대로 남고(사본 없음) 쓰기마다 다시 쓰인다. 알림은 객체(= Gateway 기동)마다
 * 한 번, 경로는 그 파일. (T-1345 의 "사본을 만든 그 한 번"을 결정 1 로 바꾼 케이스들 — 사본 경로는 sessions.json 이 위에서 본다.)
 */
describe("JsonMapFiles 대화 목록 거부 항목은 파일에 남는다 (T-1627)", () => {
  const bad = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`bad${i}`, { foo: i }]));
  const mixed = (good: number, rejected: number) =>
    JSON.stringify({
      version: 1,
      conversations: {
        ...Object.fromEntries(Array.from({ length: good }, (_, i) => [`g${i}`, item(`g${i}`, i + 1)])),
        ...bad(rejected),
      },
    });
  const copies = () => fs.readdirSync(dir).filter((n) => n.includes(".corrupt-"));
  const onDisk = () => (JSON.parse(fs.readFileSync(file, "utf-8")) as { conversations: Record<string, unknown> }).conversations;
  const rejectedOnly = () => problems.filter((p) => p.kind === "rejected");

  it("USD-MF-18 거부 항목은 쓰지 않고 rejected(파일 경로·빠진 수)로 한 번 알린다 — 사본은 없다", () => {
    const raw = mixed(2, 3);
    fs.writeFileSync(file, raw);
    expect(Object.keys(files().read(file, undefined, report)).sort()).toEqual(["g0", "g1"]);
    expect(problems).toEqual([{ kind: "rejected", path: file, count: 3 }]);
    expect(copies()).toEqual([]);
    expect(fs.readFileSync(file, "utf-8")).toBe(raw);
  });

  it("USD-MF-19 같은 객체에서는 다시 알리지 않고, 쓰기 뒤에도 거부 항목이 원문 그대로 남는다 — 새 객체(다음 기동)는 다시 한 번", async () => {
    fs.writeFileSync(file, mixed(2, 3));
    const f = files();
    f.read(file, undefined, report);
    f.read(file, undefined, report);
    await f.update(file, (store: Record<string, unknown>) => void (store["g0"] = item("g0", 9)), undefined, report);
    await f.update(file, (store: Record<string, unknown>) => void (store["n"] = item("n", 3)), undefined, report);
    expect(Object.keys(onDisk()).sort()).toEqual(["bad0", "bad1", "bad2", "g0", "g1", "n"]);
    expect(onDisk()["bad1"]).toStrictEqual({ foo: 1 });
    expect(problems).toHaveLength(1);
    files().read(file, undefined, report);
    expect(problems).toHaveLength(2);
    expect(copies()).toEqual([]);
  });

  it("USD-MF-20 남기는 것은 마지막 디스크 읽기의 원문이다 — 손으로 지웠으면 쓰기 뒤에도 없고, 바꿨으면 바꾼 원문", async () => {
    // Within the cache TTL a read answers from memory; the clock moves past it so the next write reads the disk.
    let now = 4242;
    const f = new ConversationListFiles(() => now);
    fs.writeFileSync(file, mixed(1, 2));
    f.read(file, undefined, report);
    const edited = JSON.parse(fs.readFileSync(file, "utf-8")) as { conversations: Record<string, unknown> };
    delete edited.conversations["bad0"];
    edited.conversations["bad1"] = { foo: "edited" };
    fs.writeFileSync(file, JSON.stringify(edited));
    now = 60_000;
    await f.update(file, (store: Record<string, unknown>) => void (store["c"] = item("c", 5)), undefined, report);
    expect(Object.keys(onDisk()).sort()).toEqual(["bad1", "c", "g0"]);
    expect(onDisk()["bad1"]).toStrictEqual({ foo: "edited" });
    expect(rejectedOnly()).toHaveLength(1);
  });

  it("USD-MF-21 update 경로에서 처음 만나도 한 번 알리고 쓰기는 성공한다", async () => {
    fs.writeFileSync(file, mixed(1, 2));
    await files().update(file, (store: Record<string, unknown>) => void (store["c"] = item("c", 5)), undefined, report);
    expect(problems).toEqual([{ kind: "rejected", path: file, count: 2 }]);
    expect(Object.keys(onDisk()).sort()).toEqual(["bad0", "bad1", "c", "g0"]);
  });

  it("USD-MF-22 forget 뒤 같은 파일은 다시 한 번 알린다 — 사본은 여전히 없다", () => {
    let now = 4242;
    const f = new ConversationListFiles(() => now);
    fs.writeFileSync(file, mixed(1, 1));
    f.read(file, undefined, report);
    f.forget(file);
    now = 5000;
    f.read(file, undefined, report);
    expect(problems).toEqual([
      { kind: "rejected", path: file, count: 1 },
      { kind: "rejected", path: file, count: 1 },
    ]);
    expect(copies()).toEqual([]);
  });

  it("USD-MF-23 알림이 로그를 대신하지 않는다 — entries-rejected 경고는 객체마다 한 번, 사본 경로 없이", () => {
    let now = 4242;
    const f = new ConversationListFiles(() => now);
    fs.writeFileSync(file, mixed(2, 3));
    const logger = new InMemoryStructuredLogger();
    f.read(file, logger, report);
    now = 60_000;
    f.read(file, logger, report);
    const warns = logger.snapshot().filter((e) => e.event === "conversation-list.entries-rejected");
    expect(warns).toHaveLength(1);
    expect(warns[0]?.rejectedKeys).toEqual(["bad0", "bad1", "bad2"]);
    expect(warns[0]?.backupPath).toBeUndefined();
  });
});
