// T-2121 — 저장한 모델 목록은 만들 때의 켜진 업체가 지금과 같을 때만 쓴다. "다시 만든다"는 Gateway 재시작이다.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProfilesAccessor } from "../../../src/platform/models/profiles-accessor.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { ModelProfileEntry } from "../../../src/contracts/gateway/payloads.js";
import type { ProfileFetchRequest } from "../../../src/contracts/models/profiles-accessor.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const NOW = 10 * DAY;

const entry = (provider: string, model: string): ModelProfileEntry => ({ profileId: model, provider, model, isDefault: false });
const CC = entry("claudecode", "cc-sonnet");
const GPT = entry("openai", "gpt-old");
const CLAUDE = entry("anthropic", "claude-new");
const LLAMA = entry("ollama", "llama-old");
const LLAMA_NEW = entry("ollama", "llama-new");

let dir: string;
let cachePath: string;
beforeEach(() => {
  dir = makeTempDir("sponge-model-providers-");
  cachePath = path.join(dir, "model-cache.json");
});
afterEach(() => cleanupDir(dir));

type StoredFile = { profiles: ModelProfileEntry[]; fetchedAt: number; providers?: string[]; unlisted?: string[] };
const writeFile = (file: StoredFile) => fs.writeFileSync(cachePath, JSON.stringify(file), "utf-8");
const readFile = () => JSON.parse(fs.readFileSync(cachePath, "utf-8")) as StoredFile;

/** An accessor over the shared file; `answer` is what a full listing gives, `requests` every fetcher call. */
function start(enabledProviders: string[], answer: () => Promise<ModelProfileEntry[]> = async () => [CLAUDE], localServersOn = false) {
  const requests: Array<ProfileFetchRequest | undefined> = [];
  const accessor = createProfilesAccessor({
    modelProfiles: [],
    fetchProfiles: async (request) => {
      requests.push(request);
      return request?.only === "local" ? [LLAMA_NEW] : answer();
    },
    logger: new InMemoryStructuredLogger(),
    modelCache: { path: cachePath, enabledProviders },
    nowMs: () => NOW,
    localServersOn,
  });
  const ids = async () => (await accessor.getProfiles()).profiles.map((p) => p.profileId);
  const full = () => requests.filter((r) => r?.only !== "local");
  return { accessor, requests, ids, full };
}

describe("createProfilesAccessor — 저장한 목록과 켜진 업체 (T-2121)", () => {
  it("T-2121 C06 업체 칸이 없는 옛 파일은 만료로 보고 바로 조회해 칸을 적는다", async () => {
    writeFile({ profiles: [GPT], fetchedAt: NOW - MINUTE });
    const t = start(["anthropic"]);
    expect(await t.ids()).toEqual(["claude-new"]);
    expect(t.full()).toHaveLength(1);
    expect(readFile().providers).toEqual(["anthropic"]);
  });

  it("T-2121 C07 업체가 바뀌면 신선해도 조회하고, 옛 목록을 조회에 넘기지 않는다", async () => {
    writeFile({ profiles: [CC, GPT], fetchedAt: NOW - MINUTE, providers: ["claudecode"] });
    const t = start(["anthropic"]);
    expect(await t.ids()).toEqual(["claude-new"]);
    expect(t.full()).toHaveLength(1);
    expect(t.full()[0]?.previous).toBeUndefined();
    expect(readFile()).toMatchObject({ providers: ["anthropic"], profiles: [{ provider: "anthropic" }] });
  });

  it("T-2121 C08 첫 조회 전체가 실패해도 옛 목록이 되살아나지 않고 다음 호출이 다시 조회한다", async () => {
    writeFile({ profiles: [GPT], fetchedAt: NOW - MINUTE, providers: ["openai"], unlisted: ["openai"] });
    let fail = true;
    const t = start(["anthropic"], async () => {
      if (fail) throw new Error("boom");
      return [CLAUDE];
    });
    await expect(t.accessor.getProfiles()).rejects.toThrow("boom");
    expect(t.accessor.getCachedProfiles()).toBeUndefined();
    fail = false;
    expect(await t.ids()).toEqual(["claude-new"]);
    expect(t.full()).toHaveLength(2);
    expect(t.full()[1]?.previous).toBeUndefined();
    expect(readFile()).toEqual({ profiles: [CLAUDE], fetchedAt: NOW, providers: ["anthropic"] });
  });

  it("T-2121 C09 업체가 같으면(순서만 달라도) 24시간 전에는 조회하지 않는다", async () => {
    writeFile({ profiles: [GPT], fetchedAt: NOW - DAY + 1, providers: ["openai", "anthropic"] });
    const t = start(["anthropic", "openai"]);
    expect(await t.ids()).toEqual(["gpt-old"]);
    expect(t.requests).toHaveLength(0);
  });

  it("T-2121 C10 업체가 같으면 24시간 만료 조회는 지금처럼 앞선 목록을 넘긴다", async () => {
    writeFile({ profiles: [GPT], fetchedAt: NOW - DAY, providers: ["openai"] });
    const t = start(["openai"]);
    await t.ids();
    expect(t.requests).toEqual([{ previous: [GPT] }]);
  });

  it("T-2121 C11 로컬 서버만 다시 받아도 업체 칸이 남아 다음 기동이 조회하지 않는다", async () => {
    const providers = ["anthropic", "ollama"];
    writeFile({ profiles: [CLAUDE, LLAMA], fetchedAt: NOW - MINUTE, providers });
    const t = start(providers, undefined, true);
    await t.accessor.refreshLocalServers();
    expect(readFile()).toEqual({ profiles: [CLAUDE, LLAMA_NEW], fetchedAt: NOW - MINUTE, providers });
    const again = start(providers, undefined, true);
    expect((await again.ids()).sort()).toEqual(["claude-new", "llama-new"]);
    expect(again.full()).toHaveLength(0);
  });

  it("T-2121 C12 조회해 쓴 파일은 같은 업체의 다음 기동이 쓰고, 다른 업체의 기동은 다시 조회한다", async () => {
    await start(["anthropic"]).ids();
    const same = start(["anthropic"]);
    expect(await same.ids()).toEqual(["claude-new"]);
    expect(same.requests).toHaveLength(0);
    const other = start(["openai"], async () => [GPT]);
    expect(await other.ids()).toEqual(["gpt-old"]);
    expect(other.full()).toHaveLength(1);
  });

  it("T-2121 C13 로컬 갱신이 먼저 불려도 옛 업체의 목록이 신선한 캐시가 되지 않는다", async () => {
    writeFile({ profiles: [GPT, LLAMA], fetchedAt: NOW - MINUTE, providers: ["openai", "ollama"] });
    const t = start(["anthropic", "ollama"], async () => [CLAUDE, LLAMA_NEW], true);
    await t.accessor.refreshLocalServers();
    expect((await t.ids()).sort()).toEqual(["claude-new", "llama-new"]);
    expect(t.full()).toHaveLength(1);
    expect(JSON.stringify(t.requests)).not.toMatch(/gpt-old|llama-old/);
    expect(fs.readFileSync(cachePath, "utf-8")).not.toMatch(/gpt-old|llama-old/);
  });

  it("T-2121 C14 백그라운드 갱신이 먼저 불려도 앞선 목록 없이 한 번 조회한다", async () => {
    writeFile({ profiles: [GPT], fetchedAt: NOW - MINUTE, providers: ["openai"] });
    const t = start(["anthropic"]);
    await t.accessor.refreshIfStale();
    expect(t.full()).toHaveLength(1);
    expect(t.full()[0]?.previous).toBeUndefined();
    expect(await t.ids()).toEqual(["claude-new"]);
    expect(t.full()).toHaveLength(1);
  });
});
