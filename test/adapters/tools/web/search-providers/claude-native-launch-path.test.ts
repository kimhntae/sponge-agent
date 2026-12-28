/**
 * T-2316 — claude-native 검색은 `claude` 를 `PATH` 의 절대 경로 항목에서만 찾아 띄운다. 실제 `spawn` 을 넘긴다 — 무엇이 도는지는
 * OS 가 정하기 때문이다. 실제 `claude` 는 `PATH` 에 없어 뜰 수 없다.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TtlCache } from "../../../../../src/adapters/tools/web/cache.js";
import { createBraveBackend } from "../../../../../src/adapters/tools/web/search-providers/brave.js";
import { createClaudeNativeBackend } from "../../../../../src/adapters/tools/web/search-providers/claude-native.js";
import type { WebSearchPayload } from "../../../../../src/adapters/tools/web/search-providers/index.js";
import type { SearchRunParams } from "../../../../../src/adapters/tools/web/search-providers/types.js";
import { webSearchTool } from "../../../../../src/adapters/tools/web/search-tool.js";
import { makeLogger } from "../../../../helpers/logger.js";
import { claudePlaces, type ClaudePlaces } from "../../../../helpers/path-claude.js";
import { listedToolForTest } from "../../../../helpers/test-tool-registry.js";
import { claudecode } from "../../../../helpers/web-tool-deps.js";
import { searchFolder } from "../../../../helpers/work-folders.js";

let places: ClaudePlaces;
beforeEach(() => {
  places = claudePlaces();
  vi.stubEnv("HOME", places.root);
});
afterEach(() => {
  vi.unstubAllEnvs(); // 워커 프로세스를 다른 파일과 함께 쓴다
  places.cleanup();
});

const backend = () => createClaudeNativeBackend(spawn, searchFolder(places.workDir));
const params = (): SearchRunParams => ({
  cfg: { claudeNative: { timeoutSeconds: 30 } },
  query: "q",
  count: 3,
  timeoutSeconds: 30,
  extras: {},
  signal: new AbortController().signal,
});

describe("claude-native 가 claude 를 찾는 자리 (T-2316)", () => {
  it.each([
    ["상대 항목", "rel:"],
    ["빈 항목", ":"],
  ])("PM-35 N-1 고정 폴더의 파일을 띄우지 않는다 — %s이 앞에 있다", async (_name, before) => {
    places.plantInWorkDir();
    places.put(path.join(places.abs, "claude"), "B");
    vi.stubEnv("PATH", `${before}${places.abs}`);
    await backend().run(params());
    expect(places.ran()).toEqual(["B"]);
  });

  it("N-2 절대 항목에 없으면 고정 폴더에 있어도 unavailable 이다", async () => {
    places.plantInWorkDir();
    vi.stubEnv("PATH", `rel::${places.none}`);
    const outcome = await backend().run(params());
    expect(outcome).toMatchObject({ ok: false, reason: "unavailable", message: expect.stringMatching(/\S/) as string });
    expect(places.ran()).toEqual([]);
  });

  it("N-3 없으면 다음 백엔드로 넘어간다", async () => {
    places.plantInWorkDir();
    vi.stubEnv("PATH", `rel::${places.none}`);
    const logger = makeLogger();
    const httpFetch = async () =>
      new Response(JSON.stringify({ web: { results: [{ title: "R", url: "https://example.com/1", description: "d" }] } }), {
        headers: { "content-type": "application/json" },
      });
    const { tool } = webSearchTool({ tools: { web: { search: { brave: { apiKey: "k" } } } } }, logger, claudecode(true), {
      backends: [backend(), createBraveBackend(httpFetch)],
      cache: new TtlCache<WebSearchPayload>({ maxEntries: 100 }),
    });
    const result = await listedToolForTest([tool], tool).executeTool("web_search", { query: "n3" }, new AbortController().signal);
    expect(result).toMatchObject({ backend: "brave", fallbackFrom: ["claude-native"] });
    expect(logger.warn).toHaveBeenCalledWith("web_search.fallback", expect.objectContaining({ from: "claude-native", reason: "unavailable" }));
    expect(places.ran()).toEqual([]);
  });

  it("PM-35 S-2 T-2349 자식이 받는 PATH 에는 절대 경로 항목만 있다", async () => {
    places.put(path.join(places.abs, "claude"), "claude");
    vi.stubEnv("PATH", `rel::${places.abs}:.`);
    await backend().run(params());
    expect(places.searchPaths()).toEqual([places.abs]);
  });

  it("PM-35 S-3 T-2349 claude 가 이름으로 부르는 것도 고정 폴더에서 찾지 않는다", async () => {
    places.put(path.join(places.workDir, "helper"), "A");
    places.put(path.join(places.workDir, "rel", "helper"), "A");
    places.put(path.join(places.abs, "helper"), "B");
    places.put(path.join(places.abs, "claude"), "claude", [], "helper");
    vi.stubEnv("PATH", `:rel:${places.abs}`);
    await backend().run(params());
    expect(places.ran()).toEqual(["claude", "B"]);
  });
});
