import { describe, it, expect } from "vitest";
import { claudecode } from "../../../../helpers/web-tool-deps.js";
import { resolveChain, resolveSelector } from "../../../../../src/adapters/tools/web/search-providers/chain.js";
import type { SearchBackend, SearchBackendId, WebSearchConfig } from "../../../../../src/adapters/tools/web/search-providers/types.js";

function backend(id: SearchBackendId, available: boolean): SearchBackend {
  return {
    id,
    extraArgs: new Map(),
    nativeDomainFilter: false,
    isAvailable: () => available,
    run: async () => ({ ok: true, results: [] }),
  };
}

const ALL_AVAILABLE = [backend("claude-native", true), backend("brave", true)];
const NONE_AVAILABLE = [backend("claude-native", false), backend("brave", false)];

describe("resolveChain — 명시 모드", () => {
  it("Q5 cfg.provider가 특정 backend면 가용성과 무관하게 그 backend 하나만 반환한다", () => {
    const cfg: WebSearchConfig = { provider: "brave" };
    expect(resolveChain(cfg, { enabledProviders: claudecode(false) }, NONE_AVAILABLE)).toEqual(["brave"]);
  });

  it("Q5 명시 모드는 폴백하지 않는다 (체인 길이 1)", () => {
    expect(resolveChain({ provider: "brave" }, { enabledProviders: claudecode(true) }, ALL_AVAILABLE)).toEqual(["brave"]);
    expect(resolveChain({ provider: "claude-native" }, { enabledProviders: claudecode(true) }, ALL_AVAILABLE)).toEqual(["claude-native"]);
  });

  it("대소문자·공백이 섞인 provider 도 같은 backend", () => {
    expect(resolveChain({ provider: "  Brave " }, { enabledProviders: claudecode(true) }, ALL_AVAILABLE)).toEqual(["brave"]);
  });
});

describe("resolveChain — auto 모드", () => {
  it("Q1 설정이 없으면 auto — 가용한 순서대로 claude-native > brave", () => {
    expect(resolveChain({}, { enabledProviders: claudecode(true) }, ALL_AVAILABLE)).toEqual(["claude-native", "brave"]);
  });

  it("Q1 provider: auto도 동일하게 처리된다", () => {
    expect(resolveChain({ provider: "auto" }, { enabledProviders: claudecode(true) }, ALL_AVAILABLE)).toEqual(["claude-native", "brave"]);
  });

  it("Q1 순서는 backends 목록 순서를 따른다", () => {
    const reversed = [backend("brave", true), backend("claude-native", true)];
    expect(resolveChain({}, { enabledProviders: claudecode(true) }, reversed)).toEqual(["brave", "claude-native"]);
  });

  it("가용하지 않은 backend는 체인에서 빠진다", () => {
    const backends = [backend("claude-native", false), backend("brave", true)];
    expect(resolveChain({}, { enabledProviders: claudecode(false) }, backends)).toEqual(["brave"]);
  });

  it("후보가 0개면 빈 배열", () => {
    expect(resolveChain({}, { enabledProviders: claudecode(false) }, NONE_AVAILABLE)).toEqual([]);
  });

  it.each(["duckduckgo", "perplexity", "grok"])("C5 지운 provider: %s 는 모르는 값처럼 auto로 처리된다", (provider) => {
    expect(resolveChain({ provider }, { enabledProviders: claudecode(true) }, ALL_AVAILABLE)).toEqual(["claude-native", "brave"]);
  });

  it("C6 알 수 없는 provider 값은 auto로 처리된다", () => {
    expect(resolveChain({ provider: "not-a-real-backend" }, { enabledProviders: claudecode(true) }, ALL_AVAILABLE)).toEqual(["claude-native", "brave"]);
  });
});

describe("resolveSelector — 알 수 없는 값만 경고 대상으로 돌려준다", () => {
  it("C6 모르는 값은 unknownProvider 로 돌려준다 — 조용히 넘기지 않는다", () => {
    expect(resolveSelector({ provider: "Bing" }, ALL_AVAILABLE)).toEqual({ selector: "auto", unknownProvider: "bing" });
  });

  it.each(["duckduckgo", "perplexity", "grok"])("C5 지운 provider %s 는 모르는 값으로 unknownProvider 에 실린다 (T-1731)", (provider) => {
    expect(resolveSelector({ provider }, ALL_AVAILABLE)).toEqual({ selector: "auto", unknownProvider: provider });
  });

  it("미설정·auto 는 auto", () => {
    expect(resolveSelector({}, ALL_AVAILABLE)).toEqual({ selector: "auto" });
    expect(resolveSelector({ provider: "auto" }, ALL_AVAILABLE)).toEqual({ selector: "auto" });
  });
});

describe("Q7 SearchBackendId", () => {
  it("Q7 claude-native 와 brave 만 허용한다", () => {
    const ids: SearchBackendId[] = ["claude-native", "brave"];
    // @ts-expect-error — 지운 backend 는 타입에서도 빠졌다
    const removed: SearchBackendId = "grok";
    // @ts-expect-error — 지운 backend 는 타입에서도 빠졌다
    const removedToo: SearchBackendId = "perplexity";
    expect([...ids, removed, removedToo]).toHaveLength(4);
  });
});
