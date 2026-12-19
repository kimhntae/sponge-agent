import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  changeDefaultModel,
  loadDefaultModel,
  readModelSelection,
  saveDefaultModel,
} from "../../../src/platform/config/model-config.js";
import { ConfigCorruptError } from "../../../src/platform/config/config-file.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { failFsCalls } from "../../helpers/fs-failure.js";

describe("모델 설정", () => {
  let tmpDir: string;
  let configPath: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "sponge-model-config-test-"));
    configPath = join(tmpDir, "sponge.config.json");
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  describe("loadDefaultModel", () => {
    it("파일 없으면 undefined 반환", async () => {
      const result = await loadDefaultModel(configPath);
      expect(result).toBeUndefined();
    });

    it("JSON 파싱 실패해도 undefined 반환", async () => {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(configPath, "not-json", "utf-8");
      const result = await loadDefaultModel(configPath);
      expect(result).toBeUndefined();
    });

    it("defaultModel 없는 파일 → undefined 반환", async () => {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(configPath, JSON.stringify({ otherKey: "value" }), "utf-8");
      const result = await loadDefaultModel(configPath);
      expect(result).toBeUndefined();
    });

    it("defaultModel 있으면 profileId 반환", async () => {
      await saveDefaultModel(configPath, "claude-sonnet-5");
      const result = await loadDefaultModel(configPath);
      expect(result).toBe("claude-sonnet-5");
    });
  });

  describe("saveDefaultModel", () => {
    it("파일 신규 생성 + defaultModel 설정", async () => {
      await saveDefaultModel(configPath, "gpt-4o");
      const result = await loadDefaultModel(configPath);
      expect(result).toBe("gpt-4o");
    });

    it("기존 파일 업데이트 — 다른 필드 보존", async () => {
      const { writeFile, readFile } = await import("node:fs/promises");
      await writeFile(configPath, JSON.stringify({ existingKey: "existing-value" }), "utf-8");
      await saveDefaultModel(configPath, "claude-sonnet-5");
      const raw = await readFile(configPath, "utf-8");
      const config = JSON.parse(raw) as Record<string, unknown>;
      expect(config["defaultModel"]).toBe("claude-sonnet-5");
      expect(config["existingKey"]).toBe("existing-value");
    });

    it("기존 defaultModel 덮어쓰기", async () => {
      await saveDefaultModel(configPath, "gpt-4o");
      await saveDefaultModel(configPath, "claude-sonnet-5");
      const result = await loadDefaultModel(configPath);
      expect(result).toBe("claude-sonnet-5");
    });
  });

  describe("T1532 changeDefaultModel — 기본 모델 저장은 한 곳", () => {
    it("M1 정상 저장 → ok, 파일 반영, 로그 config.default_model.saved 1건", async () => {
      const logger = new InMemoryStructuredLogger();
      await expect(changeDefaultModel(configPath, "gpt-4o", { logger, locale: "ko" })).resolves.toEqual({ ok: true });
      expect(await loadDefaultModel(configPath)).toBe("gpt-4o");
      const saved = logger.snapshot().filter((e) => e.event === "config.default_model.saved");
      expect(saved).toHaveLength(1);
      expect(saved[0]?.["profileId"]).toBe("gpt-4o");
    });

    it("M2 손상된 설정 → ok:false·표시 언어 문장, 경고 로그 1건, 파일은 그대로", async () => {
      const { writeFile, readFile } = await import("node:fs/promises");
      const broken = '{"defaultModel": broken';
      await writeFile(configPath, broken, "utf-8");
      const logger = new InMemoryStructuredLogger();
      const ko = await changeDefaultModel(configPath, "gpt-4o", { logger, locale: "ko" });
      const en = await changeDefaultModel(configPath, "gpt-4o", { locale: "en" });
      expect(ko.ok).toBe(false);
      expect(en.ok).toBe(false);
      if (ko.ok || en.ok) return;
      expect(ko.error).toBeInstanceOf(ConfigCorruptError);
      expect(ko.text).toContain(configPath);
      expect(en.text.length).toBeGreaterThan(0);
      expect(en.text).not.toBe(ko.text);
      expect(logger.snapshot().filter((e) => e.event === "config.default_model.save_failed")).toHaveLength(1);
      expect(logger.snapshot().filter((e) => e.event === "config.default_model.saved")).toHaveLength(0);
      expect(await readFile(configPath, "utf-8")).toBe(broken);
    });

    it("M3 손상이 아닌 실패는 삼키지 않고 던진다", async () => {
      // A readable config in a folder that cannot be written: the write fails, the config is not corrupt.
      const { writeFile, mkdir } = await import("node:fs/promises");
      const lockedDir = join(tmpDir, "locked");
      await mkdir(lockedDir);
      const lockedPath = join(lockedDir, "sponge.config.json");
      await writeFile(lockedPath, JSON.stringify({ defaultModel: "old" }), "utf-8");
      const write = failFsCalls(fs, "writeFileSync", (p) => p.startsWith(lockedDir + "/"));
      try {
        const outcome = changeDefaultModel(lockedPath, "gpt-4o", { locale: "ko" });
        await expect(outcome).rejects.toThrow();
        await expect(outcome).rejects.not.toBeInstanceOf(ConfigCorruptError);
      } finally {
        write.restore();
      }
    });
  });
});

describe("옛 cc 고정 ID 는 변환하지 않는다 (T-120)", () => {
  it("CK-40 저장된 defaultModel `cc-claude-sonnet-5` 를 그대로 읽는다", async () => {
    const { writeFile } = await import("node:fs/promises");
    const dir = await mkdtemp(join(tmpdir(), "sponge-model-legacy-"));
    try {
      const p = join(dir, "sponge.config.json");
      await writeFile(p, JSON.stringify({ defaultModel: "cc-claude-sonnet-5" }), "utf-8");
      expect(await loadDefaultModel(p)).toBe("cc-claude-sonnet-5");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("CK-41 models 절은 저장된 문자열 그대로 읽고 파일은 다시 쓰지 않는다 — defaultModel 은 selection 이 아니다(T-557)", async () => {
    const { writeFile, readFile } = await import("node:fs/promises");
    const dir = await mkdtemp(join(tmpdir(), "sponge-model-legacy-"));
    try {
      const p = join(dir, "sponge.config.json");
      await writeFile(p, JSON.stringify({ defaultModel: "cc-claude-sonnet-5" }), "utf-8");
      const select = async () =>
        readModelSelection(JSON.parse(await readFile(p, "utf-8")) as Record<string, unknown>, p, new InMemoryStructuredLogger());
      expect(await select()).toBeUndefined();

      const body = JSON.stringify({
        models: { fallbacks: [{ provider: "anthropic", model: "claude-sonnet-5-5" }] },
      });
      await writeFile(p, body, "utf-8");
      const sel = await select();
      expect(sel).toEqual({ fallbacks: [{ provider: "anthropic", model: "claude-sonnet-5-5" }] });
      expect(await readFile(p, "utf-8")).toBe(body);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("anthropic 고정 ID·별칭은 변환하지 않는다", async () => {
    const { writeFile } = await import("node:fs/promises");
    const dir = await mkdtemp(join(tmpdir(), "sponge-model-migrate-"));
    try {
      const p = join(dir, "sponge.config.json");
      await writeFile(p, JSON.stringify({ defaultModel: "claude-sonnet-5" }), "utf-8");
      expect(await loadDefaultModel(p)).toBe("claude-sonnet-5");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("readModelSelection — 문자열 정규화·은퇴 키·파싱 실패 경고 (T-320 · T-557)", () => {
  const p = "/data/config/sponge.config.json";
  let logger: InMemoryStructuredLogger;

  beforeEach(() => {
    logger = new InMemoryStructuredLogger();
  });

  const selectModels = (models: unknown) => readModelSelection({ models }, p, logger);
  const selectionEvents = () => logger.snapshot().filter((e) => e.event.startsWith("model-selection."));
  const eventsNamed = (name: string) => logger.snapshot().filter((e) => e.event === name);
  const problemsOf = (name: string) => {
    const found = eventsNamed(name);
    expect(found).toHaveLength(1);
    return found[0]!["problems"] as string[];
  };

  const retiredEvents = () => eventsNamed("model-selection.retired-key");

  it("L1 T-559 models.primary 는 조용히 무시되고(경고 없음) fallbacks 는 그대로", () => {
    expect(selectModels({ primary: "fast", fallbacks: ["anthropic:claude-sonnet-5-5"] })).toEqual({
      fallbacks: [{ provider: "anthropic", model: "claude-sonnet-5-5" }],
    });
    expect(retiredEvents()).toHaveLength(0);
  });

  it("L2 T-557 은퇴 키의 틀린 모양도 섹션을 무효로 만들지 않는다", () => {
    expect(selectModels({ primary: 42, aliases: { x: 1 }, fallbacks: ["anthropic:claude-sonnet-5-5"] })?.fallbacks).toEqual([
      { provider: "anthropic", model: "claude-sonnet-5-5" },
    ]);
    expect(eventsNamed("model-selection.invalid")).toHaveLength(0);
    expect(retiredEvents()).toHaveLength(0);
  });

  it("L3 T-559 models.aliases 만 있으면 빈 selection, 경고 없음", () => {
    expect(selectModels({ aliases: { fast: "anthropic:claude-sonnet-5-5" } })).toEqual({});
    expect(selectionEvents()).toHaveLength(0);
  });

  it("L5 T-557 fallbacks 만 있으면 retired-key 경고가 없다", () => {
    selectModels({ fallbacks: ["anthropic:claude-sonnet-5-5"] });
    expect(retiredEvents()).toHaveLength(0);
  });

  it("L7 T-559 은퇴 키의 값은 어떤 로그에도 실리지 않는다", () => {
    selectModels({ primary: "SENTINEL-VALUE", aliases: { k: "SENTINEL-VALUE" } });
    expect(retiredEvents()).toHaveLength(0);
    expect(JSON.stringify(logger.snapshot())).not.toContain("SENTINEL-VALUE");
  });

  it("C9 fallbacks 문자열 항목도 정규화한다", () => {
    expect(selectModels({ fallbacks: ["openai:gpt-5", { provider: "google", model: "gemini-3" }] })?.fallbacks).toEqual([
      { provider: "openai", model: "gpt-5" },
      { provider: "google", model: "gemini-3" },
    ]);
    expect(selectionEvents()).toHaveLength(0);
  });

  it("C10 models 절이 없으면 조용히 undefined", () => {
    expect(readModelSelection({}, p, logger)).toBeUndefined();
    expect(selectionEvents()).toHaveLength(0);
  });

  it("C12 스키마 위반이면 섹션 전체를 버리고 칸 경로와 함께 경고한다", () => {
    expect(selectModels({ fallbacks: 42 })).toBeUndefined();
    expect(problemsOf("model-selection.invalid").some((s) => /^\/fallbacks.*: .+/.test(s))).toBe(true);
    expect(eventsNamed("model-selection.invalid")[0]!["path"]).toBe(p);
  });
});

describe("T-333 loadDefaultModel — 파일 없음과 손상을 가른다", () => {
  let dir: string;
  let p: string;
  let logger: InMemoryStructuredLogger;
  const EVENT = "model-config.config_unreadable";
  const unreadable = () => logger.snapshot().filter((e) => e.event === EVENT);
  const write = async (body: string) => {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(p, body, "utf-8");
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sponge-default-model-"));
    p = join(dir, "sponge.config.json");
    logger = new InMemoryStructuredLogger();
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("M1 정상 파일은 저장된 모델을 돌려주고 경고가 없다", async () => {
    await write(JSON.stringify({ defaultModel: "claude-sonnet-5" }));
    expect(await loadDefaultModel(p, { logger })).toBe("claude-sonnet-5");
    expect(unreadable()).toHaveLength(0);
  });

  it("M2 파일이 없으면 조용히 undefined — warn 0건", async () => {
    expect(await loadDefaultModel(p, { logger })).toBeUndefined();
    expect(logger.snapshot().filter((e) => e.level === "warn")).toHaveLength(0);
  });

  it("M3 JSON 문법 오류는 경고 1건(path·reason) 뒤 undefined", async () => {
    await write('{"defaultModel":');
    expect(await loadDefaultModel(p, { logger })).toBeUndefined();
    const found = unreadable();
    expect(found).toHaveLength(1);
    expect(found[0]!.level).toBe("warn");
    expect(found[0]!["path"]).toBe(p);
    expect(typeof found[0]!["reason"]).toBe("string");
    expect(found[0]!["reason"]).not.toBe("");
  });

  it("M4 경고에 파일 내용(키)이 섞이지 않는다", async () => {
    await write('{"apiKey": sk-SECRET-should-not-leak, "defaultModel": "x"');
    expect(await loadDefaultModel(p, { logger })).toBeUndefined();
    const found = unreadable();
    expect(found).toHaveLength(1);
    expect(JSON.stringify(found[0])).not.toContain("sk-SECRET-should-not-leak");
  });

  it("M5 읽기 오류(경로가 디렉토리)도 경고 1건 뒤 undefined, throw 없음", async () => {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(p);
    expect(await loadDefaultModel(p, { logger })).toBeUndefined();
    expect(unreadable()).toHaveLength(1);
  });

  it("M6 객체가 아닌 JSON 은 경고 1건 뒤 undefined", async () => {
    await write("[1,2]");
    expect(await loadDefaultModel(p, { logger })).toBeUndefined();
    expect(unreadable()).toHaveLength(1);
  });

  it("M7 로거 없이 불러도 손상 파일에서 throw 하지 않는다", async () => {
    await write('{"defaultModel":');
    await expect(loadDefaultModel(p)).resolves.toBeUndefined();
  });
});
