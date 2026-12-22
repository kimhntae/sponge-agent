// T-2057 — 목록이 준 모델별 출력 최대치는 캐시 파일을 거쳐 재기동 뒤에도 남고, 업체별로 찾는다.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProfilesAccessor } from "../../../src/platform/models/profiles-accessor.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { ModelProfileEntry } from "../../../src/contracts/gateway/payloads.js";
import type { FetchProfiles } from "../../../src/contracts/models/profiles-accessor.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const HOUR = 3_600_000;
const START = 1_000 * HOUR;
const PROVIDERS = ["anthropic", "minimax"];

const entry = (provider: string, model: string, extra: Partial<ModelProfileEntry> = {}): ModelProfileEntry => ({
  profileId: model, provider, model, isDefault: false, ...extra,
});
const HAIKU = entry("anthropic", "claude-haiku-5-5", { maxOutputTokens: 128_000 });

let dir: string;
let cachePath: string;
let now: number;
let fetches: number;
beforeEach(() => {
  dir = makeTempDir("sponge-output-limit-");
  cachePath = path.join(dir, "model-cache.json");
  now = START;
  fetches = 0;
});
afterEach(() => cleanupDir(dir));

function start(answer: FetchProfiles) {
  return createProfilesAccessor({
    modelProfiles: [],
    fetchProfiles: (request, onListFailed) => {
      fetches += 1;
      return answer(request, onListFailed);
    },
    logger: new InMemoryStructuredLogger(),
    modelCache: { path: cachePath, enabledProviders: PROVIDERS },
    nowMs: () => now,
  });
}

describe("createProfilesAccessor — maxOutputTokens (T-2057)", () => {
  it("T-2057 C7 받은 값이 파일에 적히고, 재기동하면 조회 없이 같은 값이다", async () => {
    await start(async () => [HAIKU]).getProfiles();
    const file = JSON.parse(fs.readFileSync(cachePath, "utf-8")) as { profiles: ModelProfileEntry[] };
    expect(file.profiles[0]!.maxOutputTokens).toBe(128_000);

    fetches = 0;
    const restarted = start(async () => []);
    expect(restarted.maxOutputTokens("anthropic", "claude-haiku-5-5")).toBe(128_000);
    await restarted.getProfiles();
    expect(fetches).toBe(0);
  });

  it("T-2057 C8 두 업체가 같은 이름을 가져도 제 업체의 값만 준다", async () => {
    const accessor = start(async () => [entry("minimax", "same"), entry("anthropic", "same", { maxOutputTokens: 64_000 })]);
    await accessor.getProfiles();
    expect(accessor.maxOutputTokens("anthropic", "same")).toBe(64_000);
    expect(accessor.maxOutputTokens("minimax", "same")).toBeUndefined();
  });

  it("T-2057 C9 프로필 id 가 아니라 요청에 나가는 이름으로 찾는다", async () => {
    const accessor = start(async () => [entry("anthropic", "wire-name", { profileId: "anthropic:wire-name", maxOutputTokens: 32_000 })]);
    await accessor.getProfiles();
    expect(accessor.maxOutputTokens("anthropic", "wire-name")).toBe(32_000);
  });

  it("T-2057 C10 하루 뒤 재조회가 실패하면 앞선 값이 남는다", async () => {
    let failing = false;
    const accessor = start(async (request, onListFailed) => {
      if (!failing) return [HAIKU];
      onListFailed?.("anthropic");
      return [...(request?.previous ?? [])];
    });
    await accessor.getProfiles();
    failing = true;
    now += 25 * HOUR;
    await accessor.getProfiles();
    expect(fetches).toBe(2);
    expect(accessor.maxOutputTokens("anthropic", "claude-haiku-5-5")).toBe(128_000);
  });

  it("T-2057 C11 옛 캐시·받기 전·없는 모델은 undefined 이고, 옛 캐시는 다시 조회하지 않는다", async () => {
    expect(start(async () => [HAIKU]).maxOutputTokens("anthropic", "claude-haiku-5-5")).toBeUndefined();

    const old = { profiles: [entry("anthropic", "claude-haiku-5-5")], fetchedAt: START - HOUR, providers: PROVIDERS };
    fs.writeFileSync(cachePath, JSON.stringify(old), "utf-8");
    const accessor = start(async () => [HAIKU]);
    await accessor.getProfiles();
    expect(accessor.maxOutputTokens("anthropic", "claude-haiku-5-5")).toBeUndefined();
    expect(accessor.maxOutputTokens("anthropic", "nope")).toBeUndefined();
    expect(fetches).toBe(0);
  });
});
