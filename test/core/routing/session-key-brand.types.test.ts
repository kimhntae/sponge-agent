/**
 * test/core/routing/session-key-brand.types.test.ts
 *
 * 정규화를 거친 세션 키(`StoreSessionKey`)를 타입으로 구분한다는 것을 고정한다 (T-207).
 *
 * - 키를 만드는 함수들의 반환 타입이 brand 다 — `expectTypeOf` 가 본다.
 * - brand 는 `string` 에 대입된다 — 맵·로그·wire·영속은 문자열 그대로 둔다.
 * - 평범한 `string` 은 brand 에 대입되지 않는다 — `@ts-expect-error` 양방향 게이트(`pnpm typecheck:test`).
 *   누가 brand 를 `string` 별칭으로 되돌리면 삼킬 오류가 없어져 typecheck 가 실패한다.
 */
import { describe, expectTypeOf, it } from "vitest";
import {
  storeSessionKey,
  normalizeStoreSessionKey,
  type StoreSessionKey,
} from "../../../src/core/routing/session-key.js";
import { describeSessionKey, type SessionKeyView } from "../../../src/core/routing/session-key-view.js";
import { chatIdToSessionKey } from "../../../src/adapters/channels/telegram/session-key.js";
import { resolveJobOriginSessionKey } from "../../../src/core/cron/job-origin.js";
import type { SessionAwareExecutorBundle } from "../../../src/app/bootstrap/session-executor.js";
import type { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import type { SessionBypassStore } from "../../../src/app/security/session-bypass-store.js";
import type { PathGrantStore } from "../../../src/app/security/path-grant-store.js";
import type { ReselectOrigin } from "../../../src/adapters/channels/telegram/default-model-gate.js";

/** 평범한 문자열은 정규화를 거쳤다고 말할 수 없다. 호출되지 않는다. */
function _plainStringIsNotStoreKey(raw: string): StoreSessionKey {
  // @ts-expect-error string 은 StoreSessionKey 가 아니다 — 정규화·조립 함수를 거쳐야 한다
  const key: StoreSessionKey = raw;
  return key;
}
void _plainStringIsNotStoreKey;

describe("StoreSessionKey brand (T-207)", () => {
  it("키를 만드는 함수는 모두 StoreSessionKey 를 돌려준다", () => {
    expectTypeOf(storeSessionKey).returns.toEqualTypeOf<StoreSessionKey>();
    expectTypeOf(normalizeStoreSessionKey).returns.toEqualTypeOf<StoreSessionKey>();
    expectTypeOf(chatIdToSessionKey).returns.toEqualTypeOf<StoreSessionKey>();
    expectTypeOf(resolveJobOriginSessionKey).returns.toEqualTypeOf<StoreSessionKey>();
  });

  it("StoreSessionKey 는 string 에 대입된다 — 호출부 타입은 그대로 둔다", () => {
    expectTypeOf<StoreSessionKey>().toMatchTypeOf<string>();
    expectTypeOf<string>().not.toMatchTypeOf<StoreSessionKey>();
    const asString: string = normalizeStoreSessionKey("main");
    expectTypeOf(asString).toBeString();
  });
});

// ── T-211 받는 쪽 서명 ─────────────────────────────────────────────────────────
// 아래 함수들은 호출되지 않는다. 받는 쪽마다 평범한 문자열은 컴파일 오류(`@ts-expect-error` 가 삼킨다)이고,
// 같은 자리에 normalizeStoreSessionKey(raw) 를 넘기면 오류가 없다. 누가 서명을 string 으로 되돌리면
// 삼킬 오류가 없어져 typecheck 가 실패한다.

function _executorTakesStoreKey(executor: SessionAwareExecutorBundle, raw: string): void {
  const key = normalizeStoreSessionKey(raw);
  // @ts-expect-error 실행기 attach 는 정규 키만 받는다
  executor.attachSession(raw, { ownerVerified: true, cwd: "/w" });
  executor.attachSession(key, { ownerVerified: true, cwd: "/w" });
  // @ts-expect-error
  executor.getSessionTrust(raw);
  executor.getSessionTrust(key);
  // @ts-expect-error
  executor.getSessionChannelType(raw);
  executor.getSessionChannelType(key);
  // @ts-expect-error
  executor.setSessionContext(raw, "k", "v");
  executor.setSessionContext(key, "k", "v");
  // @ts-expect-error
  executor.listSessionContext(raw);
  executor.listSessionContext(key);
  // @ts-expect-error
  executor.clearSessionContext(raw);
  executor.clearSessionContext(key);
}
void _executorTakesStoreKey;

function _runtimeTakesStoreKey(runtime: SpongeAgentRuntime, raw: string): void {
  const key = normalizeStoreSessionKey(raw);
  // @ts-expect-error runtime 세션 메서드는 정규 키만 받는다
  runtime.getSession(raw);
  runtime.getSession(key);
  // @ts-expect-error
  runtime.getSessionTranscript(raw);
  runtime.getSessionTranscript(key);
  // @ts-expect-error
  runtime.clearSessionTranscript(raw);
  runtime.clearSessionTranscript(key);
  // @ts-expect-error
  void runtime.compactSession(raw);
  void runtime.compactSession(key);
  // @ts-expect-error
  runtime.appendAssistantMessage(raw, "t");
  runtime.appendAssistantMessage(key, "t");
  // @ts-expect-error
  runtime.appendUserMessage(raw, "t");
  runtime.appendUserMessage(key, "t");
}
void _runtimeTakesStoreKey;

function _storesTakeStoreKey(bypass: SessionBypassStore, grants: PathGrantStore, raw: string): void {
  const key = normalizeStoreSessionKey(raw);
  // @ts-expect-error bypass 저장소는 정규 키만 받는다
  bypass.isOn(raw);
  bypass.isOn(key);
  // @ts-expect-error
  bypass.set(raw, true);
  bypass.set(key, true);
  // @ts-expect-error
  bypass.clearSession(raw);
  bypass.clearSession(key);
  // @ts-expect-error 승인 저장소도 정규 키만 받는다
  grants.sessionGrants(raw);
  grants.sessionGrants(key);
  // @ts-expect-error
  grants.list(raw);
  grants.list(key);
  // @ts-expect-error
  grants.revoke(raw, 1);
  grants.revoke(key, 1);
  // @ts-expect-error
  grants.clearSession(raw);
  grants.clearSession(key);
}
void _storesTakeStoreKey;

function _telegramOriginTakesStoreKey(raw: string): ReselectOrigin["sessionKey"] {
  // @ts-expect-error Telegram 게이트의 origin 키는 chatIdToSessionKey 가 만든 정규 키다
  const plain: ReselectOrigin["sessionKey"] = raw;
  return plain;
}
void _telegramOriginTakesStoreKey;

describe("T-211 받는 쪽 서명은 StoreSessionKey 를 요구한다", () => {
  it("S1 실행기·runtime·저장소·Telegram origin 의 세션 키 자리는 brand 다", () => {
    expectTypeOf<Parameters<SessionAwareExecutorBundle["attachSession"]>[0]>().toEqualTypeOf<StoreSessionKey>();
    expectTypeOf<Parameters<SpongeAgentRuntime["getSession"]>[0]>().toEqualTypeOf<StoreSessionKey>();
    expectTypeOf<Parameters<SpongeAgentRuntime["compactSession"]>[0]>().toEqualTypeOf<StoreSessionKey>();
    expectTypeOf<Parameters<SessionBypassStore["set"]>[0]>().toEqualTypeOf<StoreSessionKey>();
    expectTypeOf<Parameters<PathGrantStore["list"]>[0]>().toEqualTypeOf<StoreSessionKey>();
    expectTypeOf<ReselectOrigin["sessionKey"]>().toEqualTypeOf<StoreSessionKey>();
  });
});

// ── T-212 view ────────────────────────────────────────────────────────────────

function _describeTakesStoreKey(raw: string): void {
  // @ts-expect-error describeSessionKey 는 정규 키만 받는다
  describeSessionKey(raw);
  describeSessionKey(normalizeStoreSessionKey(raw));
}
void _describeTakesStoreKey;

describe("SessionKeyView (T-212)", () => {
  it("V10 view 의 kind·key 타입을 고정한다", () => {
    expectTypeOf<SessionKeyView["kind"]>().toEqualTypeOf<"main" | "cron" | "subagent" | "acp" | "other">();
    expectTypeOf<SessionKeyView["key"]>().toEqualTypeOf<StoreSessionKey>();
  });
});
