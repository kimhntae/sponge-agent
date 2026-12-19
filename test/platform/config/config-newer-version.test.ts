/**
 * T-1615 — a sponge.config.json a newer build wrote (version above this build's): never written, wizard not opened.
 * Covers every write path through `updateConfig`, the refusal sentence and the pre-wizard notice.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ConfigCorruptError,
  ConfigNewerError,
  describeConfigCorrupt,
  describeConfigWriteRefusal,
  isConfigWriteRefusal,
  setupBlockedByConfig,
  updateConfig,
} from "../../../src/platform/config/config-file.js";
import { configFileText } from "../../../src/platform/config/config-file-text.js";
import { patchSpongeConfig } from "../../../src/platform/config/sponge-config.js";
import { changeDefaultModel, saveDefaultModel } from "../../../src/platform/config/model-config.js";
import { createAgentProfile, updateAgentProfile } from "../../../src/platform/config/agent-profiles.js";
import { needsSetup, saveWizardConfig } from "../../../src/platform/config/wizard-config-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { WizardConfig } from "../../../src/contracts/config/wizard-config.js";
import { PROVIDER_DESCRIPTORS } from "../../../src/contracts/providers/descriptor.js";

const NEWER = { version: 2, x: "new", defaultModel: "m", channels: { cli: { enabled: true } }, providers: {} };
const NEWER_TEXT = JSON.stringify(NEWER, null, 2);

let dir: string;
let file: string;
const savedEnv: Record<string, string | undefined> = {};
const envNames = [
  ...PROVIDER_DESCRIPTORS.flatMap((d) => (d.keyEnvName === null ? [] : [d.keyEnvName])),
  "CLAUDE_CODE_PROVIDER",
];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cfg-newer-"));
  file = path.join(dir, "sponge.config.json");
  for (const name of envNames) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  for (const name of envNames) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
});

const writeNewer = (): fs.Stats => {
  fs.writeFileSync(file, NEWER_TEXT, "utf-8");
  return fs.statSync(file);
};
/** The file is byte-for-byte the same and the folder holds nothing else (no `.corrupt-*`, no temp file). */
const expectUntouched = (before: fs.Stats): void => {
  expect(fs.readFileSync(file, "utf-8")).toBe(NEWER_TEXT);
  expect(fs.statSync(file).mtimeMs).toBe(before.mtimeMs);
  expect(fs.readdirSync(dir)).toEqual(["sponge.config.json"]);
};

describe("T-1615 더 새 판 설정 파일 — 모든 쓰기를 거부한다", () => {
  it("T-1615 WR1 updateConfig 는 ConfigNewerError 로 거부하고 파일·폴더를 그대로 둔다 · 로그 1건", async () => {
    const before = writeNewer();
    const logger = new InMemoryStructuredLogger();
    let called = 0;
    const err = await updateConfig(
      file,
      (c) => {
        called++;
        return { ...c, y: 1 };
      },
      { logger },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigNewerError);
    expect(err).not.toBeInstanceOf(ConfigCorruptError);
    expect(called).toBe(0);
    expectUntouched(before);
    const events = logger.snapshot().map((e) => e.event);
    expect(events.filter((e) => e === "config.newer_write_rejected")).toHaveLength(1);
    expect(events.some((e) => e.startsWith("config.corrupt"))).toBe(false);
    const record = logger.snapshot().find((e) => e.event === "config.newer_write_rejected");
    expect(record?.["path"]).toBe(file);
    expect(JSON.stringify(record)).not.toContain('"new"');
  });

  it("T-1615 WR1b 받은 객체를 그대로 돌려주는 갱신도 거부된다 — 갱신 함수는 불리지 않는다", async () => {
    const before = writeNewer();
    let called = 0;
    await expect(
      updateConfig(file, (c) => {
        called++;
        return c;
      }),
    ).rejects.toBeInstanceOf(ConfigNewerError);
    expect(called).toBe(0);
    expectUntouched(before);
  });

  it("T-1615 WR2 config.patch 경로(patchSpongeConfig)", async () => {
    const before = writeNewer();
    await expect(patchSpongeConfig(file, { a: 1 })).rejects.toBeInstanceOf(ConfigNewerError);
    expectUntouched(before);
  });

  it("T-1615 WR3 기본 모델 저장(saveDefaultModel)", async () => {
    const before = writeNewer();
    await expect(saveDefaultModel(file, "p1")).rejects.toBeInstanceOf(ConfigNewerError);
    expectUntouched(before);
  });

  it("T-1615 WR4 agents 추가·수정", async () => {
    const before = writeNewer();
    const created = await createAgentProfile(file, "writer", {}).catch((e: unknown) => e);
    expect(isConfigWriteRefusal(created)).toBe(true);
    const updated = await updateAgentProfile(file, "writer", {}).catch((e: unknown) => e);
    expect(isConfigWriteRefusal(updated)).toBe(true);
    expectUntouched(before);
  });

  it("T-1615 WR5 위자드 저장 — 판을 1 로 내리지 않는다", async () => {
    const before = writeNewer();
    const written: WizardConfig = {
      version: 1,
      providers: {},
      defaultModel: "m2",
      channels: { cli: { enabled: true } },
    };
    await expect(saveWizardConfig(file, written)).rejects.toBeInstanceOf(ConfigNewerError);
    expectUntouched(before);
    expect(JSON.parse(fs.readFileSync(file, "utf-8")).version).toBe(2);
  });

  it("T-1615 WR6 version 1·파일 없음은 지금처럼 쓴다", async () => {
    await updateConfig(file, (c) => ({ ...c, a: 1 }));
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({ a: 1 });
    fs.writeFileSync(file, JSON.stringify({ version: 1 }), "utf-8");
    await updateConfig(file, (c) => ({ ...c, b: 2 }));
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({ version: 1, b: 2 });
  });

  it("T-1615 Q1·Q2 겹친 쓰기는 둘 다 거부되고, version 1 로 되돌리면 다음 쓰기가 반영된다", async () => {
    const before = writeNewer();
    const results = await Promise.allSettled([
      updateConfig(file, (c) => ({ ...c, a: 1 })),
      patchSpongeConfig(file, { b: 2 }),
    ]);
    for (const r of results) {
      expect(r.status).toBe("rejected");
      if (r.status === "rejected") expect(r.reason).toBeInstanceOf(ConfigNewerError);
    }
    expectUntouched(before);
    fs.writeFileSync(file, JSON.stringify({ version: 1 }), "utf-8");
    await updateConfig(file, (c) => ({ ...c, c: 3 }));
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({ version: 1, c: 3 });
  });
});

describe("T-1615 거부 문장", () => {
  it("T-1615 RF1 isConfigWriteRefusal 은 두 거부만 참이다", () => {
    expect(isConfigWriteRefusal(new ConfigNewerError("/c", 2, 1))).toBe(true);
    expect(isConfigWriteRefusal(new ConfigCorruptError("/c", { kind: "not-object" }))).toBe(true);
    expect(isConfigWriteRefusal(new Error("x"))).toBe(false);
    expect(isConfigWriteRefusal("x")).toBe(false);
  });

  it("T-1615 RF2 손상은 기존 문장, 더 새 판은 writeRejectedNewer — 두 언어가 다르다", () => {
    const corrupt = new ConfigCorruptError("/c", { kind: "not-object" }, "/c.bak");
    expect(describeConfigWriteRefusal(corrupt, "ko")).toBe(describeConfigCorrupt(corrupt, "ko"));
    const newer = new ConfigNewerError("/c", 2, 1);
    const ko = describeConfigWriteRefusal(newer, "ko");
    const en = describeConfigWriteRefusal(newer, "en");
    expect(ko).toBe(configFileText("ko").writeRejectedNewer("/c", 2, 1));
    expect(en).toBe(configFileText("en").writeRejectedNewer("/c", 2, 1));
    expect(ko).not.toBe(en);
    expect(ko).toContain("/c");
  });

  it("T-1615 MC1 changeDefaultModel 은 던지지 않고 문장을 돌려주며 파일을 그대로 둔다", async () => {
    const before = writeNewer();
    const change = await changeDefaultModel(file, "p1", { locale: "en" });
    expect(change.ok).toBe(false);
    if (!change.ok) {
      expect(change.error).toBeInstanceOf(ConfigNewerError);
      expect(change.text).toBe(configFileText("en").writeRejectedNewer(file, 2, 1));
    }
    expectUntouched(before);
  });
});

describe("T-1615 위자드 전 안내·위자드 필요 여부", () => {
  it("T-1615 SB1·SB4 더 새 판 파일이면 경로를 담은 안내 — 읽기만 한다", async () => {
    const before = writeNewer();
    const notice = await setupBlockedByConfig(file, "ko");
    expect(notice).toBe(configFileText("ko").setupBlockedNewer(file, 2, 1));
    expect(notice).toContain(file);
    expectUntouched(before);
  });

  it("T-1615 SB2 손상 파일은 기존 손상 안내", async () => {
    fs.writeFileSync(file, "[]", "utf-8");
    expect(await setupBlockedByConfig(file, "ko")).toBe(
      configFileText("ko").setupBlocked(file, configFileText("ko").reason.notObject),
    );
  });

  it("T-1615 SB3 version 1 정상 파일·파일 없음은 undefined", async () => {
    expect(await setupBlockedByConfig(file, "ko")).toBeUndefined();
    fs.writeFileSync(file, JSON.stringify({ version: 1 }), "utf-8");
    expect(await setupBlockedByConfig(file, "ko")).toBeUndefined();
  });

  it("T-1615 LC1 안내는 두 언어에서 다르다", async () => {
    writeNewer();
    const ko = await setupBlockedByConfig(file, "ko");
    const en = await setupBlockedByConfig(file, "en");
    expect(ko).toBe(configFileText("ko").setupBlockedNewer(file, 2, 1));
    expect(en).toBe(configFileText("en").setupBlockedNewer(file, 2, 1));
    expect(ko).not.toBe(en);
  });

  it("T-1615 NS1 env provider 없이 { version: 2 } 만 있어도 needsSetup 은 false", async () => {
    fs.writeFileSync(file, JSON.stringify({ version: 2 }), "utf-8");
    expect(await needsSetup(file)).toBe(false);
  });

  it("T-1615 NS2 version 1 인데 defaultModel 이 없으면 그대로 true", async () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, providers: {}, channels: { cli: { enabled: true } } }), "utf-8");
    expect(await needsSetup(file)).toBe(true);
  });
});
