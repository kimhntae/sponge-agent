// T-2042 — 모델 목록을 받지 못했고 앞선 목록도 없을 때: 내장 목록에 없다는 이유로 새 대화를 막지 않고, 저장한 모델로 간다.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createProfilesAccessor } from "../../../src/platform/models/profiles-accessor.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { ModelProfileEntry } from "../../../src/contracts/gateway/payloads.js";
import type { FetchProfiles } from "../../../src/contracts/models/profiles-accessor.js";

const entry = (provider: string, model: string): ModelProfileEntry => ({ profileId: model, provider, model, isDefault: false });
const builtIn = entry("anthropic", "claude-sonnet-5-5");
const NEW = "claude-haiku-9";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function files(saved: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unlisted-"));
  dirs.push(dir);
  const configPath = path.join(dir, "sponge.config.json");
  const save = (model: string) => fs.writeFileSync(configPath, JSON.stringify({ defaultModel: model }));
  save(saved);
  return { configPath, modelCachePath: path.join(dir, "models.json"), save };
}

const failing: FetchProfiles = async (_request, onListFailed) => {
  onListFailed?.("anthropic");
  return [builtIn];
};
const succeeding: FetchProfiles = async () => [builtIn];

function accessorWith(fetchProfiles: FetchProfiles, paths: { configPath: string; modelCachePath: string }, nowMs?: () => number) {
  return createProfilesAccessor({
    modelProfiles: [builtIn],
    fetchProfiles,
    logger: new InMemoryStructuredLogger(),
    configPath: paths.configPath,
    modelCache: { path: paths.modelCachePath, enabledProviders: ["anthropic"] },
    ...(nowMs ? { nowMs } : {}),
  });
}

const defaultOf = (profiles: ModelProfileEntry[]) => profiles.find((p) => p.isDefault)?.profileId;

describe("createProfilesAccessor — 목록을 받지 못한 provider (T-2042)", () => {
  it("U1 첫 조회가 실패하면 저장한 모델을 목록에 더해 막지 않고 그 모델이 기본값이다", async () => {
    const { profiles, defaultModelMismatch } = await accessorWith(failing, files(NEW)).getProfiles();
    expect(defaultModelMismatch).toEqual({ matched: true });
    expect(defaultOf(profiles)).toBe(NEW);
    expect(profiles.find((p) => p.profileId === NEW)?.provider).toBe("anthropic");
  });

  it("U2 성공한 목록에 없는 모델은 지금처럼 불일치다", async () => {
    const { profiles, defaultModelMismatch } = await accessorWith(succeeding, files(NEW)).getProfiles();
    expect(defaultModelMismatch.matched).toBe(false);
    expect(profiles.map((p) => p.profileId)).not.toContain(NEW);
  });

  it("U3 실패 때의 내장 목록이 캐시에 남아도 막지 않는다 — 다시 시작하고 저장한 모델을 바꿔도", async () => {
    const paths = files(NEW);
    await accessorWith(failing, paths).getProfiles();
    paths.save("claude-opus-9");
    const restarted = accessorWith(succeeding, paths); // the day-old limit is not reached: no re-list
    const { profiles, defaultModelMismatch } = await restarted.getProfiles();
    expect(defaultModelMismatch).toEqual({ matched: true });
    expect(defaultOf(profiles)).toBe("claude-opus-9");
  });

  it("U4 다음 조회가 성공하면 다시 막는다", async () => {
    let now = 0;
    let calls = 0;
    const accessor = accessorWith(async (request) => (calls++ === 0 ? failing(request) : succeeding(request)), files(NEW), () => now);
    await accessor.getProfiles();
    now += 25 * 60 * 60 * 1000;
    expect((await accessor.getProfiles()).defaultModelMismatch.matched).toBe(false);
  });

  it("U5 앞선 성공 목록이 있는 재조회 실패는 여전히 막는다", async () => {
    let now = 0;
    let calls = 0;
    const accessor = accessorWith(async (request) => (calls++ === 0 ? succeeding(request) : failing(request)), files(NEW), () => now);
    await accessor.getProfiles();
    now += 25 * 60 * 60 * 1000;
    expect((await accessor.getProfiles()).defaultModelMismatch.matched).toBe(false);
  });

  it("U7 캐시 파일에 적고, 유효 기간 안에서는 다시 조회하지 않는다. 내장 목록에 있는 모델은 한 번만", async () => {
    const paths = files(builtIn.profileId);
    let calls = 0;
    const accessor = accessorWith(async (request, onListFailed) => (calls++, failing(request, onListFailed)), paths);
    await accessor.getProfiles();
    const { profiles } = await accessor.getProfiles();
    expect(calls).toBe(1);
    expect(profiles.map((p) => p.profileId)).toEqual([builtIn.profileId]);
    expect(JSON.parse(fs.readFileSync(paths.modelCachePath, "utf-8"))).toMatchObject({ unlisted: ["anthropic"] });
  });

  it("U8 더해진 모델의 창은 내장 규칙을 따른다", async () => {
    const { profiles } = await accessorWith(failing, files("claude-haiku-9-9")).getProfiles();
    expect(profiles.find((p) => p.profileId === "claude-haiku-9-9")?.contextWindow).toBe(1_000_000);
  });

  it("U6 다른 provider 의 저장 모델은 더하지 않는다", async () => {
    const { defaultModelMismatch } = await accessorWith(failing, files("openrouter:some/model")).getProfiles();
    expect(defaultModelMismatch.matched).toBe(false);
  });
});
