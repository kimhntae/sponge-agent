/**
 * 설정 파일 파손 — 사유는 값이고, 화면 문장은 언어를 따르고, 로그는 영어다. 저장 거부와 "원문을 내보내지 않는다"는
 * 언어와 무관하다.
 *
 * 한국어 문장의 글자는 `config-file.test.ts` 가 지킨다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ConfigCorruptError,
  corruptConfigNotice,
  describeConfigCorrupt,
  describeCorruptReason,
  parseConfigText,
  readConfigFile,
  setupBlockedByConfig,
} from "../../../src/platform/config/config-file.js";
import { describeJsonSyntaxPosition } from "../../../src/core/text/json-syntax-error.js";
import { saveDefaultModel } from "../../../src/platform/config/model-config.js";
import { patchSpongeConfig } from "../../../src/platform/config/sponge-config.js";
import { saveWizardConfig } from "../../../src/platform/config/wizard-config-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { HANGUL } from "../../helpers/copy-leaves.js";
import { startCpuTimer } from "../../helpers/cpu-time.js";

const MARK = "sk-TESTSECRET-9f3";

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "config-file-locale-"));
  file = path.join(dir, "sponge.config.json");
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** 파손 세 종류. `unreadable` 은 파일 자리에 디렉토리를 둔다(읽기가 OS 오류로 끝난다). */
const CORRUPT: Array<[string, () => void, string]> = [
  ["syntax", () => fs.writeFileSync(file, `{\n  "a": "${MARK}",\n`), "syntax"],
  ["not-object", () => fs.writeFileSync(file, `["${MARK}"]`), "not-object"],
  ["unreadable", () => fs.mkdirSync(file), "unreadable"],
];

describe("설정 파일 파손의 사유는 값이다", () => {
  it("문법 오류는 위치만, 객체가 아니면 종류만, 읽지 못하면 OS 오류 문장을 갖는다", async () => {
    fs.writeFileSync(file, `{\n  "a": "${MARK}",\n`);
    expect(await readConfigFile(file)).toEqual({ kind: "corrupt", reason: { kind: "syntax", line: 3, column: 1 } });
    // 파서가 위치를 알려 주지 않는 오류에도 줄·칸이 붙는다 (T-1721).
    fs.writeFileSync(file, `{"a": ${MARK}}`);
    expect(await readConfigFile(file)).toEqual({ kind: "corrupt", reason: { kind: "syntax", line: 1, column: 7 } });
    fs.writeFileSync(file, "[]");
    expect(await readConfigFile(file)).toEqual({ kind: "corrupt", reason: { kind: "not-object" } });
    fs.rmSync(file);
    fs.mkdirSync(file);
    const unreadable = await readConfigFile(file);
    expect(unreadable).toMatchObject({ kind: "corrupt", reason: { kind: "unreadable" } });
    expect(JSON.stringify(unreadable)).toContain("EISDIR");
  });

  it("T-24 사유 문장 — 위치가 없어도 문장이 완성된다", () => {
    expect(describeCorruptReason({ kind: "syntax", line: 3, column: 8 }, "ko")).toBe("JSON 문법 오류 (3번째 줄 8번째 칸)");
    expect(describeCorruptReason({ kind: "syntax", line: 3, column: 8 }, "en")).toBe("JSON syntax error (line 3, column 8)");
    expect(describeCorruptReason({ kind: "syntax" }, "ko")).toBe("JSON 문법 오류");
    expect(describeCorruptReason({ kind: "syntax" }, "en")).toBe("JSON syntax error");
    // 줄만 있고 칸이 없는 값도 `undefined` 를 글자로 찍지 않는다.
    expect(describeCorruptReason({ kind: "syntax", line: 3 }, "en")).toBe("JSON syntax error");
    expect(describeCorruptReason({ kind: "not-object" }, "ko")).toBe("최상위 값이 객체가 아닙니다");
    expect(HANGUL.test(describeCorruptReason({ kind: "not-object" }, "en"))).toBe(false);
  });

  it("T-25 읽지 못한 파일의 OS 오류 문장은 두 언어 모두 글자 그대로다", () => {
    const message = "EACCES: permission denied, open '/c/sponge.config.json'";
    for (const locale of ["ko", "en"] as const) {
      expect(describeCorruptReason({ kind: "unreadable", message }, locale)).toBe(message);
      expect(describeConfigCorrupt(new ConfigCorruptError("/c/sponge.config.json", { kind: "unreadable", message }), locale)).toContain(message);
    }
  });
});

describe.each(CORRUPT)("파손(%s) — 안내와 저장 거부", (_name, corrupt, kind) => {
  it("T-22 쓰기 함수 셋이 모두 거부하고 파일을 건드리지 않는다", async () => {
    corrupt();
    const before = kind === "unreadable" ? fs.readdirSync(file).join() : fs.readFileSync(file, "utf8");
    const writes: Array<[string, () => Promise<unknown>]> = [
      ["saveDefaultModel", () => saveDefaultModel(file, "p1")],
      ["saveWizardConfig", () => saveWizardConfig(file, { version: 1, providers: {}, defaultModel: "p1", channels: {} } as never)],
      ["patchSpongeConfig", () => patchSpongeConfig(file, { defaultModel: "p1" })],
    ];
    for (const [name, write] of writes) {
      const error = await write().then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(error, name).toBeInstanceOf(ConfigCorruptError);
      const corruptError = error as ConfigCorruptError;
      expect(corruptError.reason.kind, name).toBe(kind);
      expect(corruptError.configPath, name).toBe(file);
      // 오류의 메시지는 영어 고정이다 — 화면에 내는 쪽이 언어에 맞춰 다시 만든다.
      expect(HANGUL.test(corruptError.message), name).toBe(false);
      expect(corruptError.message, name).toBe(describeConfigCorrupt(corruptError, "en"));
      if (corruptError.backupPath !== undefined) expect(corruptError.message).toContain(corruptError.backupPath);
    }
    const after = kind === "unreadable" ? fs.readdirSync(file).join() : fs.readFileSync(file, "utf8");
    expect(after).toBe(before);
  });

  it("T-23 어떤 문장·오류·로그에도 파일 원문이 섞이지 않는다", async () => {
    // The parser's own error text quotes a fragment of the source, so also try inputs that make it fail at different spots.
    const setups: Array<() => void> = [corrupt];
    if (kind === "syntax") {
      for (const content of [
        `{"apiKey": ${MARK}}`,
        `{"apiKey": "${MARK}", `,
        MARK,
        `{"k": "${MARK}"} x`,
        `\uFEFF{"k":"${MARK}"}`,
        `["${MARK}",]`,
        `// ${MARK}\n{}`,
      ]) {
        setups.push(() => fs.writeFileSync(file, content));
      }
    }
    for (const setup of setups) {
      fs.rmSync(file, { recursive: true, force: true });
      setup();
      const logger = new InMemoryStructuredLogger();
      const outputs: string[] = [JSON.stringify(await readConfigFile(file))];
      for (const locale of ["ko", "en"] as const) {
        outputs.push((await corruptConfigNotice(file, { locale, logger })) ?? "");
        outputs.push((await setupBlockedByConfig(file, locale)) ?? "");
        const error = await patchSpongeConfig(file, { a: 1 }, { logger }).then(
          () => undefined,
          (err: unknown) => err as ConfigCorruptError,
        );
        outputs.push(error?.message ?? "", describeConfigCorrupt(error!, locale), JSON.stringify(error?.reason));
      }
      outputs.push(JSON.stringify(logger.snapshot()));
      expect(outputs.every((o) => o !== "")).toBe(true);
      for (const output of outputs) expect(output).not.toContain("TESTSECRET");
    }
  });

  it("T-24 영어 안내에 한글이 없고 경로를 담는다 — 한국어 안내와 같은 것을 말한다", async () => {
    corrupt();
    const en = [await corruptConfigNotice(file, { locale: "en" }), await setupBlockedByConfig(file, "en")];
    const ko = [await corruptConfigNotice(file, { locale: "ko" }), await setupBlockedByConfig(file, "ko")];
    for (const [i, notice] of en.entries()) {
      expect(notice).toContain(file);
      expect(HANGUL.test((notice ?? "").replaceAll(file, ""))).toBe(false);
      expect(notice).not.toContain("undefined");
      expect(HANGUL.test(ko[i] ?? "")).toBe(true);
      // 사유 자리의 숫자(줄·칸)는 두 언어가 같다.
      const numbers = (s: string | undefined) => (s ?? "").replaceAll(file, "").match(/\d+/g) ?? [];
      expect(numbers(notice)).toEqual(numbers(ko[i]));
    }
    expect(en[0]).toContain("`sponge gateway start`");
  });

  it("관측성 — 로그의 이벤트와 레벨은 그대로이고 사유는 영어다", async () => {
    corrupt();
    const logger = new InMemoryStructuredLogger();
    await corruptConfigNotice(file, { locale: "ko", logger });
    await patchSpongeConfig(file, { a: 1 }, { logger }).catch(() => undefined);
    // 읽을 수 없는 파일은 백업도 실패해 그 경고가 하나 더 남는다 — 사유를 싣는 두 이벤트만 본다.
    const events = logger.snapshot().filter((e) => ["config.corrupt_read", "config.corrupt_write_rejected"].includes(e.event));
    expect(events.map((e) => [e.event, e.level])).toEqual([
      ["config.corrupt_read", "warn"],
      ["config.corrupt_write_rejected", "warn"],
    ]);
    for (const event of events) {
      const reason = String(event["reason"]);
      expect(reason).not.toBe("");
      expect(HANGUL.test(reason)).toBe(false);
      if (kind === "syntax") expect(reason).toBe("JSON syntax error (line 3, column 1)");
    }
  });
});

describe("T-1721 문법 오류의 줄·칸", () => {
  it.each<[string, string, number, number]>([
    ["P1 쉼표 빠짐", '{\n  "a": "x"\n  "b": 1\n}', 3, 3],
    ["P2 객체 끝 쉼표", '{"a":1,}', 1, 8],
    ["P3 따옴표 없는 키", "{a:1}", 1, 2],
    ["P4 값 뒤의 글자", "{} x", 1, 4],
    ["P5 CRLF", '{\r\n  "a": 1\r\n  "b": 2\r\n}', 3, 3],
    ["P6 이모지 뒤", '{"😀": 1 x}', 1, 10],
    ["P7 콜론 빠짐", '{\n\t"a" 1}', 2, 6],
    ["N1 따옴표 없는 값", `{"a": ${MARK}}`, 1, 7],
    ["N2 배열 끝 쉼표", '{\n  "list": [1,\n  ]\n}', 3, 3],
    ["N3 주석", "// c\n{}", 1, 1],
    ["N4 BOM", "\uFEFF{}", 1, 1],
    ["N5 빈 파일", "", 1, 1],
    ["N6 값 자리에서 잘림", '{\n  "a":\n', 3, 1],
    ["N7 잘못된 리터럴", '{"a": tru}', 1, 10],
    ["N8 CRLF 의 낯선 글자", '{\r\n  "a": x\r\n}', 2, 8],
  ])("T-1721 %s", async (_name, content, line, column) => {
    fs.writeFileSync(file, content);
    expect(await readConfigFile(file)).toStrictEqual({ kind: "corrupt", reason: { kind: "syntax", line, column } });
  });

  it("T-1721 파서의 오류 문장은 읽지 않는다 — 위치는 파일 본문에서 얻는다", () => {
    const spy = vi.spyOn(JSON, "parse").mockImplementationOnce(() => {
      throw new SyntaxError(`Unexpected token in JSON at position 0 ${MARK}`);
    });
    try {
      const read = parseConfigText('{"a": x}');
      expect(read).toStrictEqual({ kind: "corrupt", reason: { kind: "syntax", line: 1, column: 7 } });
      expect(JSON.stringify(read)).not.toContain("TESTSECRET");
    } finally {
      spy.mockRestore();
    }
  });

  it("T-1721 본문이 문법에 맞는데 파서가 거절하면 위치 없는 문법 오류다", () => {
    const spy = vi.spyOn(JSON, "parse").mockImplementationOnce(() => {
      throw new SyntaxError("refused");
    });
    try {
      expect(parseConfigText('{"a":1}')).toStrictEqual({ kind: "corrupt", reason: { kind: "syntax" } });
    } finally {
      spy.mockRestore();
    }
  });

  it.each<[string, () => string, number, number]>([
    ["깊게 중첩된 본문", () => "[".repeat(1_000_000), 1, 1_000_001],
    ["긴 본문", () => `{\n${'"a":1,\n'.repeat(200_000)}@`, 200_002, 1],
  ])("T-1721 %s도 던지지 않고 줄·칸을 낸다", (_name, content, line, column) => {
    const raw = content();
    const used = startCpuTimer();
    const read = parseConfigText(raw);
    expect(used()).toBeLessThan(5_000);
    expect(read).toStrictEqual({ kind: "corrupt", reason: { kind: "syntax", line, column } });
  });

  it.each([
    ["ko", "JSON 문법 오류 (1번째 줄 7번째 칸)"],
    ["en", "JSON syntax error (line 1, column 7)"],
  ] as const)("T-1721 %s 안내에 줄·칸이 보인다", async (locale, sentence) => {
    fs.writeFileSync(file, `{"a": ${MARK}}`);
    const logger = new InMemoryStructuredLogger();
    expect(await corruptConfigNotice(file, { locale, logger })).toContain(sentence);
    expect(await setupBlockedByConfig(file, locale)).toContain(sentence);
    await patchSpongeConfig(file, { a: 1 }, { logger }).catch(() => undefined);
    const reasons = logger
      .snapshot()
      .filter((e) => ["config.corrupt_read", "config.corrupt_write_rejected"].includes(e.event))
      .map((e) => e["reason"]);
    expect(reasons).toEqual(["JSON syntax error (line 1, column 7)", "JSON syntax error (line 1, column 7)"]);
  });
});

describe("파손되지 않은 설정", () => {
  it("정상이거나 없으면 어느 언어에서도 안내가 없다", async () => {
    for (const locale of ["ko", "en"] as const) {
      expect(await corruptConfigNotice(file, { locale })).toBeUndefined();
      expect(await setupBlockedByConfig(file, locale)).toBeUndefined();
    }
    fs.writeFileSync(file, "{}");
    expect(await corruptConfigNotice(file, { locale: "en" })).toBeUndefined();
    expect(await setupBlockedByConfig(file, "en")).toBeUndefined();
  });
});

describe("T-1725 위치 문장은 설정 파일과 상태 파일이 같이 쓴다", () => {
  it.each([
    ["ko", "JSON 문법 오류 (3번째 줄 8번째 칸)", "JSON 문법 오류"],
    ["en", "JSON syntax error (line 3, column 8)", "JSON syntax error"],
  ] as const)("T-1725 describeJsonSyntaxPosition 은 describeCorruptReason 과 같은 문장 (%s)", (locale, placed, bare) => {
    const rows = [
      [{ line: 3, column: 8 }, placed],
      [undefined, bare],
      [{ line: 3 }, bare],
    ] as const;
    for (const [position, sentence] of rows) {
      expect(describeJsonSyntaxPosition(position, locale)).toBe(sentence);
      expect(describeCorruptReason({ kind: "syntax", ...position }, locale)).toBe(sentence);
    }
  });
});
