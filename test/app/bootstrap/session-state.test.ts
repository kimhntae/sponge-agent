/**
 * test/app/bootstrap/session-state.test.ts
 *
 * 세션 실행기가 키마다 쥔 상태 한 객체(T-1526). 수거가 객체째 지우므로 칸을 더해도 정리에서 빠질 수 없고,
 * 칸마다 다른 정리(대화 끝·attach)는 상태 쪽 메서드가 맡는다. 합격선 design §5 SS-1~SS-10.
 */
import { describe, expect, it } from "vitest";
import { SessionState, SessionStates, type SessionToolRegistries } from "../../../src/app/bootstrap/session-state.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { emptyToolRegistry } from "../../../src/core/tools/empty-registry.js";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";

const K1 = normalizeStoreSessionKey("project:main:cli:a");
const K2 = normalizeStoreSessionKey("project:main:cli:b");
const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };

/** 모든 칸을 채운다 — 칸을 더하면 여기도 채워야 SS-4·SS-8 이 그 칸을 본다(채우지 않아도 SS-8 은 유효). */
function fillAll(state: SessionState): void {
  const registry = emptyToolRegistry();
  state.tools = { full: registry, exposed: registry, assemblyKey: "owner-only|live-owner|cli" };
  state.cwd = "/w";
  state.owner = true;
  state.runOwner = true;
  state.channelType = "telegram";
  state.trust = OWNER;
  state.runId = "run-1";
  state.conversationId = "conv-1";
  state.model = "m";
  state.contexts = [{ key: "ticket", value: "PROJ-1" }];
  state.notice = () => undefined;
}

/** 값이 있는 칸 — 빈 컬렉션은 비어 있는 것으로 센다. */
function heldFields(state: SessionState): string[] {
  return Object.entries(state)
    .filter(([, value]) => value !== undefined && !(Array.isArray(value) && value.length === 0))
    .map(([name]) => name);
}

describe("SessionStates (T-1526)", () => {
  it("SS-1 peek 은 상태를 만들지 않는다", () => {
    const states = new SessionStates();
    expect(states.peek(K1)).toBeUndefined();
    expect(states.peek(K1)).toBeUndefined();
    expect(states.drop(K1)).toBe(false);
  });

  it("SS-2 of 는 처음에 만들고 그 뒤로 같은 인스턴스를 돌려준다", () => {
    const states = new SessionStates();
    const first = states.of(K1);
    expect(states.of(K1)).toBe(first);
    expect(states.peek(K1)).toBe(first);
  });

  it("SS-3 drop 은 쥔 것이 있을 때만 true 이고, 그 뒤 of 는 빈 새 상태다", () => {
    const states = new SessionStates();
    const old = states.of(K1);
    old.trust = OWNER;
    old.cwd = "/w";
    expect(states.drop(K1)).toBe(true);
    expect(states.drop(K1)).toBe(false);
    expect(states.peek(K1)).toBeUndefined();
    const fresh = states.of(K1);
    expect(fresh).not.toBe(old);
    expect(fresh.trust).toBeUndefined();
    expect(fresh.cwd).toBeUndefined();
  });

  it("SS-4 endConversation 은 /context 와 모델만 비우고 자리의 기록은 남긴다", () => {
    const state = new SessionState();
    fillAll(state);
    const tools = state.tools;
    state.endConversation();
    expect(state.contexts).toEqual([]);
    expect(state.model).toBeUndefined();
    expect(state.tools).toBe(tools);
    expect(state.cwd).toBe("/w");
    expect(state.owner).toBe(true);
    expect(state.trust).toBe(OWNER);
    expect(state.channelType).toBe("telegram");
  });

  it("SS-5 attach 는 cwd·소유자·신뢰를 쓰고 run 이 정한 소유자 표시를 지우며, 채널이 없으면 cli 로 둔다", () => {
    const state = new SessionState();
    state.runOwner = false;
    state.attach("/cwd", true, OWNER);
    expect(state.cwd).toBe("/cwd");
    expect(state.owner).toBe(true);
    expect(state.trust).toBe(OWNER);
    expect(state.runOwner).toBeUndefined();
    expect(state.channelType).toBe("cli");
  });

  it("SS-6 attach 는 이미 기록된 채널을 덮지 않는다", () => {
    const state = new SessionState();
    state.channelType = "telegram";
    state.runOwner = true;
    state.attach("/cwd", false, THIRD);
    expect(state.channelType).toBe("telegram");
    expect(state.runOwner).toBeUndefined();
  });

  it("SS-7 tools 는 세 칸이 한 묶음이다 (타입)", () => {
    const registry = emptyToolRegistry();
    // @ts-expect-error SS-7 exposed 없는 묶음은 표현할 수 없다
    const onlyFull: SessionToolRegistries = { full: registry, assemblyKey: "x" };
    // @ts-expect-error SS-7 assemblyKey 없는 묶음은 표현할 수 없다
    const noKey: SessionToolRegistries = { full: registry, exposed: registry };
    expect([onlyFull, noKey]).toHaveLength(2);
  });

  it("SS-8 drop 은 칸을 빠짐없이 거둔다 — 새 상태에 값이 남은 칸이 없다", () => {
    const states = new SessionStates();
    fillAll(states.of(K1));
    expect(heldFields(states.of(K1)).length).toBeGreaterThan(0);
    states.drop(K1);
    expect(heldFields(states.of(K1))).toEqual([]);
  });

  it("SS-9 키끼리 섞이지 않는다", () => {
    const states = new SessionStates();
    states.of(K1).trust = OWNER;
    states.of(K2).trust = THIRD;
    states.of(K2).contexts = [{ key: "k", value: "v" }];
    states.of(K1).clearContexts();
    states.drop(K1);
    expect(states.peek(K2)?.trust).toBe(THIRD);
    expect(states.peek(K2)?.contexts).toEqual([{ key: "k", value: "v" }]);
  });

  it("SS-10 clearContexts 는 /context 만 비운다", () => {
    const state = new SessionState();
    state.contexts = [{ key: "k", value: "v" }];
    state.model = "m";
    state.clearContexts();
    expect(state.contexts).toEqual([]);
    expect(state.model).toBe("m");
  });
});

describe("SessionStates.keys (T-1749)", () => {
  it("SKP-24 쥔 키만 사본으로 낸다 — peek 은 늘리지 않고 drop 은 뺀다", () => {
    const states = new SessionStates();
    states.peek(K1);
    expect(states.keys()).toEqual([]);
    states.of(K1);
    states.of(K2);
    const early = states.keys();
    expect(early).toEqual([K1, K2]);
    states.drop(K1);
    expect(states.keys()).toEqual([K2]);
    expect(early).toEqual([K1, K2]);
    early.length = 0;
    expect(states.keys()).toEqual([K2]);
  });
});
