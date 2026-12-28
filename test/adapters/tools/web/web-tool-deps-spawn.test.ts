/**
 * C12 (T-576) — claude-native 검색 백엔드의 프로세스 실행기는 조립(`createWebToolDeps`)이 넘긴다.
 * 주입이 없으면 운영 기본값 `node:child_process.spawn`, 주입하면 그것만 쓴다. 모듈 수준 싱글턴은 없다.
 */
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";

const nodeSpawn = vi.hoisted(() =>
  vi.fn((_command: string, ..._rest: unknown[]): never => {
    throw new Error("test: node spawn reached");
  }),
);
vi.mock("node:child_process", () => ({ spawn: nodeSpawn }));
vi.mock("node:fs/promises", () => ({
  readdir: vi.fn().mockResolvedValue([]),
}));

import { createWebToolDeps } from "../../../../src/adapters/tools/web/index.js";
import * as searchProviders from "../../../../src/adapters/tools/web/search-providers/index.js";
import * as claudeNative from "../../../../src/adapters/tools/web/search-providers/claude-native.js";
import type { SearchRunParams } from "../../../../src/adapters/tools/web/search-providers/types.js";
import { claudePlaces } from "../../../helpers/path-claude.js";
import { searchFolder } from "../../../helpers/work-folders.js";

/** 조립이 넘기는 claude-native 고정 작업 폴더 자리(T-1884). */
const WORK_DIR = "/tmp/sponge-web-deps-spawn-test";

function params(): SearchRunParams {
  return {
    cfg: { claudeNative: { timeoutSeconds: 5 } },
    query: "q",
    count: 3,
    timeoutSeconds: 5,
    extras: {},
    signal: new AbortController().signal,
  };
}

function claudeNativeOf(deps: ReturnType<typeof createWebToolDeps>) {
  const backend = deps.searchBackends.find((b) => b.id === "claude-native");
  if (!backend) throw new Error("claude-native backend missing");
  return backend;
}

describe("C12 claude-native spawn 주입", () => {
  it("주입이 없으면 node:child_process 의 spawn 으로 claude 를 띄운다", async () => {
    nodeSpawn.mockClear();
    const places = claudePlaces();
    onTestFinished(() => {
      vi.unstubAllEnvs(); // 워커 프로세스를 다른 파일과 함께 쓴다
      places.cleanup();
    });
    const claude = path.join(places.abs, "claude");
    places.put(claude, "B");
    vi.stubEnv("PATH", places.abs);
    await claudeNativeOf(createWebToolDeps({}, { searchWorkFolder: searchFolder(WORK_DIR) })).run(params()).catch(() => undefined);
    expect(nodeSpawn).toHaveBeenCalledTimes(1);
    expect(nodeSpawn.mock.calls[0]![0]).toBe(claude);
  });

  it("주입한 spawn 만 쓰고 node spawn 은 부르지 않는다", async () => {
    nodeSpawn.mockClear();
    const injected = vi.fn(() => {
      throw new Error("test: injected spawn reached");
    });
    await claudeNativeOf(createWebToolDeps({}, { spawn: injected as never, searchWorkFolder: searchFolder(WORK_DIR) })).run(params()).catch(() => undefined);
    expect(injected).toHaveBeenCalledTimes(1);
    expect(nodeSpawn).not.toHaveBeenCalled();
  });

  it("모듈 수준 싱글턴 백엔드를 export 하지 않는다", () => {
    expect(Object.keys(claudeNative)).not.toContain("claudeNativeBackend");
    expect(Object.keys(searchProviders)).not.toContain("claudeNativeBackend");
  });
});

// T-1884 — claude-native 의 고정 작업 폴더는 조립만 넘긴다. 폴더가 없어도 백엔드는 목록에 남고(세션의 도구 노출이 그대로),
// 그 백엔드의 검색은 spawn 없이 사유와 함께 unavailable 이다 — 임시 폴더를 만들지 않는다.
describe("T-1884 claude-native 작업 폴더 주입", () => {
  const ids = (backends: readonly { id: string }[]) => backends.map((b) => b.id);
  const noFetch = (async () => {
    throw new Error("test: HTTP is disabled");
  }) as never;

  it("OW-16 폴더 없이 만든 백엔드의 검색은 unavailable·사유 글, spawn 0회, 예외 없음", async () => {
    nodeSpawn.mockClear();
    const injected = vi.fn();
    const outcome = await claudeNative.createClaudeNativeBackend(injected as never, undefined).run(params());
    expect(outcome).toMatchObject({ ok: false, reason: "unavailable" });
    expect(outcome.ok === false && outcome.message.trim().length > 0).toBe(true);
    expect(injected).not.toHaveBeenCalled();
    expect(nodeSpawn).not.toHaveBeenCalled();
  });

  it("OW-26 createSearchBackends·createWebToolDeps — 폴더 유무와 무관하게 목록이 같고 claude-native 가 있다", () => {
    const without = ids(searchProviders.createSearchBackends({ httpFetch: noFetch, spawn: nodeSpawn as never }));
    const withDir = ids(searchProviders.createSearchBackends({ httpFetch: noFetch, spawn: nodeSpawn as never, claudeNativeWorkFolder: searchFolder(WORK_DIR) }));
    expect(without).toEqual(withDir);
    expect(without).toContain("claude-native");
    expect(ids(createWebToolDeps({}).searchBackends)).toEqual(ids(createWebToolDeps({}, { searchWorkFolder: searchFolder(WORK_DIR) }).searchBackends));
    expect(ids(createWebToolDeps({}).searchBackends)).toContain("claude-native");
  });
});
