import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { configFileText } from "../../../../src/platform/config/config-file-text.js";
import { ConfigCorruptError, describeConfigCorrupt } from "../../../../src/platform/config/config-file.js";
import { ConfigNewerError, describeConfigWriteRefusal } from "../../../../src/platform/config/config-file.js";
import { buildConfigHandlers } from "../../../../src/adapters/gateway/handlers/config-handlers.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";

import { telegramSetupDescriptor } from "../../../../src/adapters/channels/telegram/setup-descriptor.js";
import { secretChanges } from "../../../../src/core/setup/setup-secrets.js";
import { buildWizardConfig } from "../../../../src/core/setup/wizard-config-build.js";
import { createInitialState } from "../../../../src/core/setup/wizard-machine.js";
import { openTestSetup } from "../../../helpers/open-setup.js";

const logger = new InMemoryStructuredLogger();

async function withTmpDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "config-handlers-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("config-handlers — config.get", () => {
  it("파일 없으면 빈 객체 반환", async () => {
    await withTmpDir(async (dir) => {
      const configPath = join(dir, "sponge.config.json");
      const handlers = buildConfigHandlers({ locale: "ko", configPath, logger });
      const result = await handlers["config.get"]!(undefined);
      expect(result).toEqual({});
    });
  });

  it("기존 config.json 내용 반환", async () => {
    await withTmpDir(async (dir) => {
      const configPath = join(dir, "sponge.config.json");
      await writeFile(configPath, JSON.stringify({ defaultModel: "claude-sonnet-5", theme: "dark" }), "utf-8");
      const handlers = buildConfigHandlers({ locale: "ko", configPath, logger });
      const result = await handlers["config.get"]!(undefined) as Record<string, unknown>;
      expect(result["defaultModel"]).toBe("claude-sonnet-5");
      expect(result["theme"]).toBe("dark");
    });
  });
});

describe("config-handlers — config.patch", () => {
  it("N9 키를 옮긴 설정은 get 에도, 다른 칸을 고친 뒤에도 값이 없다 (T-2433)", async () => {
    await withTmpDir(async (dir) => {
      const configPath = join(dir, "sponge.config.json");
      const key = "FAKE-moved-key";
      await writeFile(configPath, JSON.stringify({ providers: { anthropic: { apiKey: key } } }), "utf-8");
      const { state, start } = await (async () => {
        const opened = await openTestSetup(configPath);
        return { state: createInitialState("Telegram", undefined, opened.prefill), start: opened.start };
      })();
      await start.save({
        config: buildWizardConfig(state, telegramSetupDescriptor),
        skillSwitches: {},
        changes: secretChanges(state),
        place: "keychain",
      });
      const handlers = buildConfigHandlers({ locale: "ko", configPath, logger });
      const got = await handlers["config.get"]!(undefined);
      const patched = await handlers["config.patch"]!({ theme: "dark" });
      expect(patched).toMatchObject({ theme: "dark", providers: { anthropic: {} }, secrets: { store: "keychain" } });
      expect(JSON.stringify([got, patched]) + (await readFile(configPath, "utf-8"))).not.toContain(key);
    });
  });

  it("단일 키 수정 후 config.get으로 확인", async () => {
    await withTmpDir(async (dir) => {
      const configPath = join(dir, "sponge.config.json");
      const handlers = buildConfigHandlers({ locale: "ko", configPath, logger });
      await handlers["config.patch"]!({ defaultModel: "gpt-4o" });
      const result = await handlers["config.get"]!(undefined) as Record<string, unknown>;
      expect(result["defaultModel"]).toBe("gpt-4o");
    });
  });

  it("기존 키 보존 확인 (merge, not replace)", async () => {
    await withTmpDir(async (dir) => {
      const configPath = join(dir, "sponge.config.json");
      await writeFile(configPath, JSON.stringify({ theme: "dark", lang: "en" }), "utf-8");
      const handlers = buildConfigHandlers({ locale: "ko", configPath, logger });
      await handlers["config.patch"]!({ defaultModel: "gpt-4o" });
      const result = await handlers["config.get"]!(undefined) as Record<string, unknown>;
      expect(result["theme"]).toBe("dark");
      expect(result["lang"]).toBe("en");
      expect(result["defaultModel"]).toBe("gpt-4o");
    });
  });

  it("H1 중첩 패치는 형제 칸을 남긴다 (RFC 7396)", async () => {
    await withTmpDir(async (dir) => {
      const configPath = join(dir, "sponge.config.json");
      await writeFile(configPath, JSON.stringify({ agents: { list: [{ id: "a" }] } }), "utf-8");
      const handlers = buildConfigHandlers({ locale: "ko", configPath, logger });
      const expected = { agents: { list: [{ id: "a" }], defaults: { model: "y" } } };
      expect(await handlers["config.patch"]!({ agents: { defaults: { model: "y" } } })).toEqual(expected);
      expect(await handlers["config.get"]!(undefined)).toEqual(expected);
    });
  });

  it("H2 null 은 키를 지운다 (RFC 7396)", async () => {
    await withTmpDir(async (dir) => {
      const configPath = join(dir, "sponge.config.json");
      await writeFile(configPath, JSON.stringify({ historyLimit: 30, theme: "dark" }), "utf-8");
      const handlers = buildConfigHandlers({ locale: "ko", configPath, logger });
      expect(await handlers["config.patch"]!({ historyLimit: null })).toEqual({ theme: "dark" });
      expect(await handlers["config.get"]!(undefined)).toEqual({ theme: "dark" });
    });
  });

  it("잘못된 params → INVALID_REQUEST", async () => {
    await withTmpDir(async (dir) => {
      const configPath = join(dir, "sponge.config.json");
      const handlers = buildConfigHandlers({ locale: "ko", configPath, logger });
      await expect(handlers["config.patch"]!("not-an-object")).rejects.toMatchObject({
        gatewayError: { code: "INVALID_REQUEST" },
      });
    });
  });
});

describe("T-1615 config.patch — 더 새 빌드가 쓴 설정", () => {
  it("T-1615 CH1 더 새 판 설정이면 writeRejectedNewer 문장(표시 언어)으로 거부하고 파일을 그대로 둔다", async () => {
    await withTmpDir(async (dir) => {
      const configPath = join(dir, "sponge.config.json");
      const text = JSON.stringify({ version: 2, a: 1 });
      await writeFile(configPath, text, "utf-8");
      const handlers = buildConfigHandlers({ locale: "en", configPath, logger });
      await expect(handlers["config.patch"]!({ patch: { a: 2 } })).rejects.toThrow(
        configFileText("en").writeRejectedNewer(configPath, 2, 1),
      );
      expect(await readFile(configPath, "utf-8")).toBe(text);
    });
  });

  it("T-1615 CH2 손상 설정이면 기존 손상 문장 그대로", async () => {
    await withTmpDir(async (dir) => {
      const configPath = join(dir, "sponge.config.json");
      await writeFile(configPath, "[]", "utf-8");
      const handlers = buildConfigHandlers({ locale: "ko", configPath, logger });
      const err = await handlers["config.patch"]!({ patch: { a: 2 } }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).cause).toBeInstanceOf(ConfigCorruptError);
      expect((err as Error).message).toBe(describeConfigCorrupt((err as Error).cause as ConfigCorruptError, "ko"));
    });
  });
});

describe("T-1637 config.patch — 거부 문장은 표시 언어를 따른다", () => {
  it.each([
    ["newer", JSON.stringify({ version: 2, a: 1 }), ConfigNewerError],
    ["corrupt", "[]", ConfigCorruptError],
  ] as const)("T-1637 C9 %s 설정 — ko 문장, cause 는 원 오류, 파일 무수정", async (_name, text, errorClass) => {
    await withTmpDir(async (dir) => {
      const configPath = join(dir, "sponge.config.json");
      await writeFile(configPath, text, "utf-8");
      const handlers = buildConfigHandlers({ locale: "ko", configPath, logger });
      const err = (await handlers["config.patch"]!({ patch: { a: 2 } }).catch((e: unknown) => e)) as Error;
      expect(err.cause).toBeInstanceOf(errorClass);
      const refusal = err.cause as ConfigNewerError | ConfigCorruptError;
      expect(err.message).toBe(describeConfigWriteRefusal(refusal, "ko"));
      expect(err.message).toMatch(/[가-힣]/);
      expect(await readFile(configPath, "utf-8")).toBe(text);
    });
  });
});
