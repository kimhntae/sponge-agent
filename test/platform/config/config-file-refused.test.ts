/**
 * T-1958 — 설정 파일 읽기를 OS 가 거부하면(대화 셸의 커널 봉인 `EPERM`, 파일 권한 `EACCES`) 손상과 나눠 말한다.
 * 거부도 못 쓰는 설정이라 `{}` 로 읽지 않고(쓰기 거부·Gateway 시작 거부), 문장은 "이 셸에서는 읽을 수 없다 — 봉인"이며
 * 고치거나 지우라고 하지 않는다. 손상·EISDIR·없음·newer 의 기존 문장은 그대로다.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// EPERM (the kernel seal) cannot be produced by file modes, so reads of one marked path are refused with it here.
const EPERM_MARK = "sealed-eperm";
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: (async (file: Parameters<typeof actual.readFile>[0], ...rest: unknown[]) => {
      if (String(file).includes(EPERM_MARK)) {
        throw Object.assign(new Error(`EPERM: operation not permitted, open '${String(file)}'`), { code: "EPERM" });
      }
      return (actual.readFile as (...args: unknown[]) => Promise<unknown>)(file, ...rest);
    }) as typeof actual.readFile,
  };
});

const {
  ConfigCorruptError,
  corruptConfigNotice,
  describeConfigCorrupt,
  describeCorruptConfigStart,
  readConfigFile,
  readConfigForWrite,
  setupBlockedByConfig,
} = await import("../../../src/platform/config/config-file.js");
const { patchSpongeConfig, loadSpongeConfig } = await import("../../../src/platform/config/sponge-config.js");
const { saveDefaultModel } = await import("../../../src/platform/config/model-config.js");
const { saveWizardConfig } = await import("../../../src/platform/config/wizard-config-store.js");
const { InMemoryStructuredLogger } = await import("../../../src/platform/observability/structured-logger.js");
import type { WizardConfig } from "../../../src/contracts/config/wizard-config.js";
import { CATALOGS } from "../../../src/contracts/copy/catalogs.js";
import type { ConfigCorruptReason } from "../../../src/platform/config/config-file.js";

const isRoot = process.getuid?.() === 0;
const FORBIDDEN = { ko: /손상|깨져|고치|지우/, en: /corrupt|fix|delete|remove/i } as const;
const SEAL = { ko: "봉인", en: "seal" } as const;
const REFUSED: ConfigCorruptReason = { kind: "refused", code: "EPERM" };

function expectSealedSentence(sentence: string | undefined, configPath: string, locale: "ko" | "en", code = "EPERM"): void {
  expect(sentence).toBeDefined();
  expect(sentence).toContain(configPath);
  expect(sentence).toContain(code);
  expect(sentence!.toLowerCase()).toContain(SEAL[locale]);
  expect(sentence).not.toMatch(FORBIDDEN[locale]);
  expect(sentence).not.toContain("{");
}

describe("T-1958 설정 파일 읽기 거부", () => {
  let dir: string;
  let sealedFile: string;
  let lockedFile: string;
  const corruptCopies = () => fs.readdirSync(dir).filter((name) => name.includes(".corrupt-"));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cfg-refused-"));
    sealedFile = path.join(dir, `${EPERM_MARK}.json`);
    fs.writeFileSync(sealedFile, JSON.stringify({ apiKey: "sk-keep" }), "utf-8");
    lockedFile = path.join(dir, "sponge.config.json");
    fs.writeFileSync(lockedFile, JSON.stringify({ apiKey: "sk-keep" }), "utf-8");
  });
  afterEach(() => {
    fs.chmodSync(lockedFile, 0o600);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("SR-1 EPERM 은 refused 사유 — 겉 갈래는 corrupt, 설정 값이 없다", async () => {
    const read = await readConfigFile(sealedFile);
    expect(read).toEqual({ kind: "corrupt", reason: { kind: "refused", code: "EPERM" } });
    expect("config" in read).toBe(false);
  });

  it.skipIf(isRoot)("SR-1 실제 0o000 파일은 EACCES 로 refused", async () => {
    fs.chmodSync(lockedFile, 0o000);
    expect(await readConfigFile(lockedFile)).toEqual({ kind: "corrupt", reason: { kind: "refused", code: "EACCES" } });
  });

  it("SR-2 EISDIR 은 지금처럼 unreadable — refused 가 아니다", async () => {
    const folder = path.join(dir, "folder.json");
    fs.mkdirSync(folder);
    const read = await readConfigFile(folder);
    expect(read.kind).toBe("corrupt");
    expect(read.kind === "corrupt" && read.reason.kind).toBe("unreadable");
  });

  it("SR-3 ENOENT 는 지금처럼 없음 — 쓰기는 빈 설정에서 시작", async () => {
    const missing = path.join(dir, "missing.json");
    expect(await readConfigFile(missing)).toEqual({ kind: "missing" });
    expect(await readConfigForWrite(missing)).toEqual({});
  });

  it.each(["ko", "en"] as const)("SR-4 Gateway 시작 거부 문장(%s) — 경로·코드·봉인, 손상·지우기 말 없음", async (locale) => {
    expectSealedSentence(describeCorruptConfigStart(sealedFile, REFUSED, locale), sealedFile, locale);
    expectSealedSentence(await corruptConfigNotice(sealedFile, { locale }), sealedFile, locale);
  });

  it.each(["ko", "en"] as const)("SR-5 위자드 시작 거부 문장(%s)", async (locale) => {
    expectSealedSentence(await setupBlockedByConfig(sealedFile, locale), sealedFile, locale);
  });

  it.each(["ko", "en"] as const)("SR-6 저장 거부 문장(%s) — 백업 경로 문장 없음", (locale) => {
    const error = new ConfigCorruptError(sealedFile, REFUSED);
    expectSealedSentence(describeConfigCorrupt(error, locale), sealedFile, locale);
    if (locale === "en") expectSealedSentence(error.message, sealedFile, "en");
    expect(describeConfigCorrupt(error, locale)).not.toContain(".corrupt-");
  });

  it.skipIf(isRoot)("SR-7 거부된 파일에 세 writer — 모두 거부, 파일 그대로, .corrupt 없음, 백업 실패 경고 없음", async () => {
    const before = fs.readFileSync(lockedFile);
    fs.chmodSync(lockedFile, 0o000);
    const logger = new InMemoryStructuredLogger();
    const writers = [
      () => patchSpongeConfig(lockedFile, { a: 1 }, { logger }),
      () => saveDefaultModel(lockedFile, "p1", { logger }),
      () => saveWizardConfig(lockedFile, {} as WizardConfig),
    ];
    for (const write of writers) {
      await expect(write()).rejects.toBeInstanceOf(ConfigCorruptError);
    }
    await expect(readConfigForWrite(lockedFile, { logger })).rejects.toMatchObject({
      reason: { kind: "refused", code: "EACCES" },
      backupPath: undefined,
    });
    fs.chmodSync(lockedFile, 0o600);
    expect(fs.readFileSync(lockedFile).equals(before)).toBe(true);
    expect(corruptCopies()).toEqual([]);
    const events = logger.snapshot();
    expect(events.filter((entry) => entry.event === "config.corrupt_backup_failed")).toEqual([]);
    const rejected = events.filter((entry) => entry.event === "config.corrupt_write_rejected");
    expect(rejected.length).toBeGreaterThan(0);
    expect(String(rejected[0]!["reason"])).toContain("EACCES");
  });

  it("SR-8 읽기 전용 로드는 거부도 {} 로 계속하되, 쓰기는 {} 위에 덮지 않는다", async () => {
    expect(await loadSpongeConfig(sealedFile)).toEqual({});
    await expect(patchSpongeConfig(sealedFile, { a: 1 })).rejects.toBeInstanceOf(ConfigCorruptError);
    expect(JSON.parse(fs.readFileSync(sealedFile, "utf-8"))).toEqual({ apiKey: "sk-keep" });
    expect(corruptCopies()).toEqual([]);
  });

  it.each(["ko", "en"] as const)("SR-9 손상·EISDIR 의 기존 문장은 그대로(%s)", async (locale) => {
    const broken = path.join(dir, "broken.json");
    fs.writeFileSync(broken, "{", "utf-8");
    const syntax = await setupBlockedByConfig(broken, locale);
    expect(syntax).toMatch(FORBIDDEN[locale]);
    const folder = path.join(dir, "folder.json");
    fs.mkdirSync(folder);
    expect(await corruptConfigNotice(folder, { locale })).toMatch(FORBIDDEN[locale]);
    const notObject = describeConfigCorrupt(new ConfigCorruptError(broken, { kind: "not-object" }, `${broken}.corrupt-1`), locale);
    expect(notObject).toContain(`${broken}.corrupt-1`);
    expect(notObject).toMatch(FORBIDDEN[locale]);
  });
});

describe("T-1958 SR-10 문구 카탈로그", () => {
  const placeholders = (text: string): string[] => [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!).sort();
  // Read through the catalog module the product binds, not the JSON files (T-1599: src/ is read by fs only in test/tooling).
  const catalog = (locale: "ko" | "en") =>
    CATALOGS[locale].configFile as unknown as { reason: Record<string, string> } & Record<string, string>;

  it("SR-10 새 키 넷이 ko·en 모두에 있고 자리표시가 같다", () => {
    const ko = catalog("ko");
    const en = catalog("en");
    expect(placeholders(ko.reason["refused"]!)).toEqual(["code"]);
    expect(placeholders(en.reason["refused"]!)).toEqual(["code"]);
    for (const key of ["startRefusedSealed", "setupBlockedSealed", "writeRejectedSealed"]) {
      expect(placeholders(ko[key]!)).toEqual(["configPath", "reason"]);
      expect(placeholders(en[key]!)).toEqual(placeholders(ko[key]!));
    }
  });
});
