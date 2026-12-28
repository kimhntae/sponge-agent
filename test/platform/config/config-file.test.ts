import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigCorruptError, configReadFailure, corruptConfigNotice, parseConfigText, readConfigFile, readConfigForWrite, setupBlockedByConfig } from "../../../src/platform/config/config-file.js";
import { loadSpongeConfig, patchSpongeConfig } from "../../../src/platform/config/sponge-config.js";
import { saveDefaultModel } from "../../../src/platform/config/model-config.js";
import { saveWizardConfig } from "../../../src/platform/config/wizard-config-store.js";
import type { WizardConfig } from "../../../src/contracts/config/wizard-config.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

describe("config-file — 파손된 설정 보호", () => {
  let dir: string;
  let file: string;
  const backups = () => fs.readdirSync(dir).filter((n) => n.startsWith("sponge.config.json.corrupt-"));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cfg-corrupt-"));
    file = path.join(dir, "sponge.config.json");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("JSON 파손: 세 writer 모두 거부하고 원본을 바꾸지 않으며 백업을 남긴다", async () => {
    const content = '{"apiKey": "sk-secret", ';
    fs.writeFileSync(file, content, "utf-8");
    const writers = [
      () => patchSpongeConfig(file, { a: 1 }),
      () => saveDefaultModel(file, "p1"),
      () => saveWizardConfig(file, {} as WizardConfig),
    ];
    for (const write of writers) {
      await expect(write()).rejects.toBeInstanceOf(ConfigCorruptError);
    }
    expect(fs.readFileSync(file, "utf-8")).toBe(content);
    // 같은 내용은 백업을 중복해 만들지 않는다.
    expect(backups()).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, backups()[0]!), "utf-8")).toBe(content);
  });

  it.each([
    ["배열", "[]"],
    ["null", "null"],
  ])("최상위 %s 은 객체가 아니라 파손으로 읽는다 (T-586)", async (_label, content) => {
    fs.writeFileSync(file, content, "utf-8");
    expect(await readConfigFile(file)).toEqual({ kind: "corrupt", reason: { kind: "not-object" } });
  });

  it("파일이 없으면(ENOENT) 정상 — 빈 설정으로 시작, 백업 없음", async () => {
    expect(await readConfigForWrite(file)).toEqual({});
    await patchSpongeConfig(file, { a: 1 });
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({ a: 1 });
    expect(backups()).toHaveLength(0);
  });

  it("설정 파일을 읽을 수 없으면(없음이 아닌 오류) '없음'으로 보지 않는다 — 세 writer 모두 거부하고 덮어쓰지 않는다", async () => {
    // 설정 파일 자리에 폴더가 있다 — 읽기가 ENOENT가 아닌 오류(EISDIR)로 실패한다.
    fs.mkdirSync(file);
    expect((await readConfigFile(file)).kind).toBe("corrupt");
    const writers = [
      () => patchSpongeConfig(file, { a: 1 }),
      () => saveDefaultModel(file, "p1"),
      () => saveWizardConfig(file, {} as WizardConfig),
    ];
    for (const write of writers) {
      await expect(write()).rejects.toBeInstanceOf(ConfigCorruptError);
    }
    expect(fs.statSync(file).isDirectory()).toBe(true);
  });

  it("기존 백업을 읽을 수 없으면(없음이 아닌 오류) '없음'으로 넘기지 않는다 — 백업 실패 경고가 남고 새 백업이 생기지 않는다", async () => {
    const content = '{"apiKey": "sk-secret", ';
    fs.writeFileSync(file, content, "utf-8");
    // 백업 이름 자리에 폴더가 있다 — 그 항목 읽기가 ENOENT가 아닌 오류(EISDIR)로 실패한다.
    fs.mkdirSync(`${file}.corrupt-1`);
    const logger = new InMemoryStructuredLogger();

    await expect(readConfigForWrite(file, { logger })).rejects.toBeInstanceOf(ConfigCorruptError);

    expect(logger.snapshot().filter((entry) => entry.event === "config.corrupt_backup_failed")).toHaveLength(1);
    expect(backups()).toEqual(["sponge.config.json.corrupt-1"]);
    expect(fs.readFileSync(file, "utf-8")).toBe(content);
  });

  it("정상 설정은 병합해 저장한다", async () => {
    fs.writeFileSync(file, JSON.stringify({ keep: true }), "utf-8");
    await patchSpongeConfig(file, { a: 1 });
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({ keep: true, a: 1 });
  });

  it("읽기 전용 로드는 파손이어도 {}로 계속하고 경고만 남긴다", async () => {
    fs.writeFileSync(file, "{ nope", "utf-8");
    const logger = new InMemoryStructuredLogger();
    expect(await loadSpongeConfig(file, { logger })).toEqual({});
    expect(logger.snapshot().find((e) => e.event === "config.corrupt_read")).toMatchObject({ level: "warn" });
    expect(fs.readFileSync(file, "utf-8")).toBe("{ nope");
  });

  it("파손 안내는 경로와 위치를 말하고 경고 로그를 남긴다", async () => {
    // 문법 오류에는 파일에서 읽어 낸 줄·칸이 붙는다 (`config-file-locale.test.ts` 가 위치를 단언한다).
    fs.writeFileSync(file, '{\n  "a": 1,\n', "utf-8");
    const logger = new InMemoryStructuredLogger();
    const notice = await corruptConfigNotice(file, { locale: "ko", logger });
    expect(notice).toContain(file);
    expect(notice).toContain("JSON 문법 오류");
    expect(notice).toContain("sponge gateway start");
    expect(notice).not.toContain("restart");
    expect(logger.snapshot().find((e) => e.event === "config.corrupt_read")).toMatchObject({ level: "warn" });
  });

  it("고쳐진 뒤에는 다시 저장된다 (거부는 일시적)", async () => {
    fs.writeFileSync(file, "{ nope", "utf-8");
    await expect(patchSpongeConfig(file, { a: 1 })).rejects.toBeInstanceOf(ConfigCorruptError);
    fs.writeFileSync(file, "{}", "utf-8");
    await patchSpongeConfig(file, { a: 1 });
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({ a: 1 });
  });
});

describe("T-1711 parseConfigText — 설정 본문 판정", () => {
  const NOT_OBJECT = ["[]", "null", "1", '"x"', "true"];
  const BROKEN = ["{", '{"apiKey": sk-LEAKCHECK123'];

  it.each<[string, Record<string, unknown>]>([
    ["{}", {}],
    ['{"a":1}', { a: 1 }],
  ])("T-1711 P1 %s 는 ok", (body, config) => {
    expect(parseConfigText(body)).toEqual({ kind: "ok", config });
  });

  it.each(NOT_OBJECT)("T-1711 P2 %s 는 not-object", (body) => {
    expect(parseConfigText(body)).toEqual({ kind: "corrupt", reason: { kind: "not-object" } });
  });

  it.each(BROKEN)("T-1711 P3 %s 는 syntax 이고 이유에 파일 내용이 없다", (body) => {
    const read = parseConfigText(body);
    expect(read).toMatchObject({ kind: "corrupt", reason: { kind: "syntax" } });
    expect(JSON.stringify(read)).not.toContain("LEAKCHECK");
    expect(JSON.stringify(read)).not.toContain("sk-");
  });

  it("T-1711 P4 같은 본문은 같은 판정", () => {
    for (const body of ["{}", ...NOT_OBJECT, ...BROKEN]) expect(parseConfigText(body)).toEqual(parseConfigText(body));
  });

  it("T-1711 P5 readConfigFile 의 판정과 같다", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cfg-parse-"));
    try {
      const file = path.join(dir, "sponge.config.json");
      for (const body of ["{}", '{"a":1}', ...NOT_OBJECT, ...BROKEN]) {
        fs.writeFileSync(file, body, "utf-8");
        expect(await readConfigFile(file), body).toEqual(parseConfigText(body));
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("T-2329 configReadFailure — 설정을 열지 못한 까닭의 판정", () => {
  const failure = (code: string) => configReadFailure(Object.assign(new Error(`${code}: x`), { code }));

  it("F1 없음 · 거부 · 그 밖을 나눈다", () => {
    expect(failure("ENOENT")).toEqual({ kind: "missing" });
    for (const code of ["EPERM", "EACCES"]) expect(failure(code)).toEqual({ kind: "corrupt", reason: { kind: "refused", code } });
    for (const code of ["EISDIR", "ENOTDIR", "EIO"]) {
      expect(failure(code)).toEqual({ kind: "corrupt", reason: { kind: "unreadable", message: `${code}: x` } });
    }
    expect(configReadFailure(new Error("boom"))).toEqual({ kind: "corrupt", reason: { kind: "unreadable", message: "boom" } });
  });

  it("F2 readConfigFile 이 실제 파일에서 같은 판정을 낸다", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cfg-open-"));
    try {
      expect(await readConfigFile(path.join(dir, "none.json"))).toEqual({ kind: "missing" });
      expect(await readConfigFile(dir)).toMatchObject({ kind: "corrupt", reason: { kind: "unreadable" } });
      if (process.getuid?.() !== 0) {
        const locked = path.join(dir, "locked.json");
        fs.writeFileSync(locked, "{}", { mode: 0o000 });
        expect(await readConfigFile(locked)).toEqual({ kind: "corrupt", reason: { kind: "refused", code: "EACCES" } });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("setupBlockedByConfig — 위자드를 시작하지 않을 이유 (3번)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-setup-blocked-"));
  const file = path.join(dir, "sponge.config.json");

  it("깨진 설정이면 경로·사유가 든 안내를 돌려주고 파일 내용은 섞이지 않는다", async () => {
    fs.writeFileSync(file, '{"providers":{"anthropic":{"apiKey": sk-canary-7777');
    const notice = await setupBlockedByConfig(file, "ko");
    expect(notice).toContain("설치 위자드를 시작하지 않습니다");
    expect(notice).toContain(file);
    expect(notice).toContain("JSON 문법 오류");
    expect(notice).not.toContain("canary");
  });
});
