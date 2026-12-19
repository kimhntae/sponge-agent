/**
 * test/contracts/routing/store-session-key.types.test.ts
 *
 * contracts 인터페이스가 정규 세션 키(`StoreSessionKey`)를 요구한다는 것을 고정한다 (T-220).
 *
 * - brand 는 하나다 — contracts 경로와 core 재수출 경로의 타입이 서로 대입된다(T-B1).
 * - `RuntimeLike`·`SessionCompactor`·`SessionBypassAdmin`·`GrantAdmin`·`onSessionEnded` 는 평범한 `string` 을
 *   받지 않는다 — `@ts-expect-error` 양방향 게이트(`pnpm typecheck:test`). 누가 매개변수를 `string` 으로
 *   되돌리면 삼킬 오류가 없어져 typecheck 가 실패한다(T-B2~T-B6).
 * - 정규화 함수의 결과는 그대로 받는다(T-B7).
 * - contracts 파일은 값을 내보내지 않는다 — brand 를 만드는 길은 core 에만 있다(T-B8).
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import * as contractsModule from "../../../src/contracts/routing/store-session-key.js";
import type { StoreSessionKey as ContractsKey } from "../../../src/contracts/routing/store-session-key.js";
import { normalizeStoreSessionKey, type StoreSessionKey as CoreKey } from "../../../src/core/routing/session-key.js";
import type { RuntimeLike } from "../../../src/contracts/runtime.js";
import type { SessionCompactor } from "../../../src/contracts/compaction/session-compactor.js";
import type { SessionBypassAdmin } from "../../../src/contracts/security/session-bypass.js";
import type { GrantAdmin } from "../../../src/contracts/security/path-grants.js";
import type { buildSessionMgmtHandlers } from "../../../src/adapters/gateway/handlers/session-mgmt-handlers.js";

type OnSessionEnded = NonNullable<Parameters<typeof buildSessionMgmtHandlers>[0]["onSessionEnded"]>;

/** T-B2 — 평범한 문자열로는 런타임 세션 메서드를 부를 수 없다. 호출되지 않는다. */
function _runtimeRejectsString(rt: RuntimeLike, raw: string): void {
  // @ts-expect-error string 은 StoreSessionKey 가 아니다
  rt.getSession(raw);
  // @ts-expect-error string 은 StoreSessionKey 가 아니다
  rt.getSessionTranscript(raw);
  // @ts-expect-error string 은 StoreSessionKey 가 아니다
  rt.appendAssistantMessage?.(raw, "답");
  // @ts-expect-error string 은 StoreSessionKey 가 아니다
  rt.appendUserMessage?.(raw, "질문");
  // @ts-expect-error string 은 StoreSessionKey 가 아니다
  rt.clearSessionTranscript(raw);
  // @ts-expect-error string 은 StoreSessionKey 가 아니다
  rt.abortSession?.(raw);
}

/** T-B3 */
function _compactorRejectsString(c: SessionCompactor, raw: string): void {
  // @ts-expect-error string 은 StoreSessionKey 가 아니다
  void c.compactSession(raw);
}

/** T-B4 */
function _bypassRejectsString(b: SessionBypassAdmin, raw: string): void {
  // @ts-expect-error string 은 StoreSessionKey 가 아니다
  b.isOn(raw);
  // @ts-expect-error string 은 StoreSessionKey 가 아니다
  b.set(raw, true);
  // @ts-expect-error string 은 StoreSessionKey 가 아니다
  b.clearSession(raw);
}

/** T-B5 */
function _grantsRejectString(g: GrantAdmin, raw: string): void {
  // @ts-expect-error string 은 StoreSessionKey 가 아니다
  g.list(raw);
  // @ts-expect-error string 은 StoreSessionKey 가 아니다
  g.revoke(raw, 1);
  // @ts-expect-error string 은 StoreSessionKey 가 아니다
  g.clearSession(raw);
}

/** T-B6 */
function _onSessionEndedRejectsString(cb: OnSessionEnded, raw: string): void {
  // @ts-expect-error string 은 StoreSessionKey 가 아니다
  cb(raw);
}

/** T-B7 — 정규화를 거친 키는 모두 받는다. */
function _normalizedKeyIsAccepted(
  rt: RuntimeLike,
  c: SessionCompactor,
  b: SessionBypassAdmin,
  g: GrantAdmin,
  cb: OnSessionEnded,
  raw: string,
): void {
  const key = normalizeStoreSessionKey(raw);
  rt.getSession(key);
  rt.getSessionTranscript(key);
  rt.appendAssistantMessage(key, "답");
  rt.appendUserMessage(key, "질문");
  rt.clearSessionTranscript(key);
  void c.compactSession(key);
  b.isOn(key);
  b.set(key, true);
  b.clearSession(key);
  g.list(key);
  g.revoke(key, 1);
  g.clearSession(key);
  void cb(key, "reset");
}

describe("contracts StoreSessionKey (T-220)", () => {
  it("T-B1 contracts 경로와 core 경로의 StoreSessionKey 는 같은 타입이다", () => {
    expectTypeOf<ContractsKey>().toEqualTypeOf<CoreKey>();
    const fromCore: CoreKey = normalizeStoreSessionKey("project:daily:cli:main");
    const asContracts: ContractsKey = fromCore;
    const back: CoreKey = asContracts;
    expect(back).toBe("project:daily:cli:main");
  });

  it("T-B2~T-B7 게이트 함수는 타입 검사용 — 런타임에 부르지 않는다", () => {
    expect(typeof _runtimeRejectsString).toBe("function");
    expect(typeof _compactorRejectsString).toBe("function");
    expect(typeof _bypassRejectsString).toBe("function");
    expect(typeof _grantsRejectString).toBe("function");
    expect(typeof _onSessionEndedRejectsString).toBe("function");
    expect(typeof _normalizedKeyIsAccepted).toBe("function");
  });

  it("T-B8 contracts 파일은 값을 내보내지 않는다 — brand 를 만드는 함수는 core 에만 있다", () => {
    expect(Object.keys(contractsModule)).toEqual([]);
  });
});
