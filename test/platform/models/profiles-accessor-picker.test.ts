/** T-2164 A1~A6 — 화면용 목록은 설정에 적은 모델을 더해 거르고, 전체 목록·캐시·fallback 은 그대로다. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProfileEntry } from "../../../src/contracts/gateway/payloads.js";
import { buildCandidateChain } from "../../../src/core/models/candidate-chain.js";
import { createProfilesAccessor } from "../../../src/platform/models/profiles-accessor.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { CLAUDE_13, claude13, idsOf, profileOf, shownWith } from "../../helpers/claude-models.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

let dir: string;
beforeEach(() => {
  dir = makeTempDir("sponge-picker-");
});
afterEach(() => cleanupDir(dir));

const fallback = (model: string, written = model) => ({
  configured: { provider: "default", model: written },
  resolved: { provider: "anthropic", model },
});

function make(extra: { addedProfiles?: ModelProfileEntry[]; fallbacks?: ReturnType<typeof fallback>[] } = {}) {
  const fetchProfiles = vi.fn(async () => claude13());
  const logger = new InMemoryStructuredLogger();
  const path = join(dir, "model-cache.json");
  const accessor = createProfilesAccessor({
    modelProfiles: [],
    fetchProfiles,
    logger,
    configPath: join(dir, "sponge.config.json"),
    modelCache: { path, enabledProviders: ["anthropic"] },
    ...extra,
  });
  const picker = async () => idsOf(accessor.pickerProfiles((await accessor.getProfiles()).profiles));
  return { accessor, fetchProfiles, logger, path, picker };
}

describe("createProfilesAccessor — pickerProfiles (T-2164)", () => {
  it("A1 업체 목록에도 있는 모델을 설정에 적으면 한 번 보인다", async () => {
    expect(await make({ addedProfiles: [profileOf("claude-opus-4-6")] }).picker()).toEqual(shownWith("claude-opus-4-6"));
  });

  it("A2 models.fallbacks 의 옛 모델은 보이고 '없는 모델' 경고가 없다", async () => {
    const t = make({ fallbacks: [fallback("claude-sonnet-4-6", "steady")] });
    expect(await t.picker()).toEqual(shownWith("claude-sonnet-4-6"));
    expect(t.logger.snapshot().filter((e) => e.event === "model-selection.fallback-unavailable")).toEqual([]);
  });

  it("A3 업체 목록에 없는 옛 모델도 설정에 적으면 보인다", async () => {
    const ids = await make({ addedProfiles: [profileOf("claude-opus-4-1")] }).picker();
    expect(ids).toHaveLength(7);
    expect(new Set(ids)).toEqual(new Set([...shownWith(), "claude-opus-4-1"]));
  });

  it("A4 전체 목록은 화면용 목록을 만든 뒤에도 13개이고 다시 조회하지 않는다", async () => {
    const t = make();
    expect(idsOf((await t.accessor.getProfiles()).profiles)).toEqual(CLAUDE_13);
    expect(await t.picker()).toEqual(shownWith());
    expect(idsOf((await t.accessor.getProfiles()).profiles)).toEqual(CLAUDE_13);
    expect(idsOf(t.accessor.getCachedProfiles() ?? [])).toEqual(CLAUDE_13);
    expect(t.fetchProfiles).toHaveBeenCalledTimes(1);
  });

  it("A5 캐시 파일은 바뀌지 않고, 그 파일로 다시 떠도 13개다", async () => {
    const t = make();
    await t.accessor.getProfiles();
    const before = readFileSync(t.path, "utf-8");
    await t.picker();
    await t.accessor.getProfiles();
    expect(readFileSync(t.path, "utf-8")).toBe(before);
    const restarted = make();
    expect(idsOf((await restarted.accessor.getProfiles()).profiles)).toEqual(CLAUDE_13);
    expect(restarted.fetchProfiles).not.toHaveBeenCalled();
  });

  it("A6 숨는 모델도 models.fallbacks 의 후보로 선언한 순서대로 남는다", async () => {
    const declared = ["claude-opus-4-5-20251101", "claude-sonnet-5"];
    const t = make({ fallbacks: declared.map((m) => fallback(m)) });
    await t.picker();
    const { profiles } = await t.accessor.getProfiles();
    const ids = t.accessor.fallbackProfileIds(profiles);
    expect(ids).toEqual(declared);
    expect(buildCandidateChain("claude-opus-5-6", idsOf(profiles), 3, ids)).toEqual(["claude-opus-5-6", ...declared]);
  });
});
