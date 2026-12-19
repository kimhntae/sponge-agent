/**
 * T-336 — `createProfileFetcher` marks `isDefault` on the profile a run uses (`pickDefaultProfile`), exactly one.
 * The live Anthropic listing is stubbed to answer with the built-in table, so no network is touched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProfileFetcher } from "../../../src/app/bootstrap/model-selection.js";
import type { SpongeEnv } from "../../../src/platform/config/env.js";
import type { ModelProfileEntry } from "../../../src/contracts/gateway/payloads.js";

vi.mock("../../../src/adapters/providers/anthropic/models.js", () => ({
  listAnthropicModels: async (input: { fallback: unknown }) => input.fallback,
}));

const env = { providers: { anthropic: "sk-test" }, providerModels: {}, providerSettings: {} } as unknown as SpongeEnv;

let dir: string;
let configPath: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "t336-default-mark-"));
  configPath = join(dir, "sponge.config.json");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const defaults = (profiles: ModelProfileEntry[]) => profiles.filter((p) => p.isDefault).map((p) => p.profileId);

async function list(saved: string | undefined) {
  if (saved !== undefined) await writeFile(configPath, JSON.stringify({ defaultModel: saved }));
  return createProfileFetcher({ env, configPath })();
}

describe("T-336 createProfileFetcher 의 isDefault 는 실행과 같은 선택", () => {
  it("저장된 선택이 목록에 없으면 첫 항목 하나만 기본", async () => {
    const profiles = await list("gone/x");
    expect(defaults(profiles)).toEqual([profiles[0]!.profileId]);
  });

  it("저장된 선택이 목록에 있으면 그 항목 하나만 기본", async () => {
    const base = await list(undefined);
    const second = base[1]!;
    const profiles = await list(second.profileId);
    expect(defaults(profiles)).toEqual([second.profileId]);
  });

  it("저장된 선택이 없으면 첫 항목 하나만 기본", async () => {
    const profiles = await list(undefined);
    expect(defaults(profiles)).toEqual([profiles[0]!.profileId]);
  });
});
