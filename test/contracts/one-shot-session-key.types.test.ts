/**
 * test/contracts/one-shot-session-key.types.test.ts
 *
 * 모델 호출이 받는 세션 키는 **정규 키(`StoreSessionKey`)만** 된다는 것을 타입 수준에서 고정한다 (T-227 D3).
 * 합성 문자열(`"compaction"`·`"user-profile-verify"`)이 다시 들어오면 비용이 어느 프로젝트에도 잡히지 않는다.
 *
 * `@ts-expect-error` 양방향 게이트 — 칸이 좁혀진 동안은 주석이 오류를 삼켜 `pnpm typecheck:test` 가 통과하고,
 * 누군가 `string` 으로 되돌리면 삼킬 오류가 없어져 "unused '@ts-expect-error'" 로 실패한다.
 *
 * 아래 함수들은 **호출되지 않는다.** 타입만 본다.
 */
import { describe, expect, it } from "vitest";
import type { AttemptExecutor, AttemptInput } from "../../src/contracts/execution.js";
import type { UserProfileVerifier } from "../../src/contracts/projects/user-profile.js";
import type { AttemptControlParams } from "../../src/app/agent/attempt-controller.js";
import { executeRunAttempt } from "../../src/app/agent/attempt-controller.js";
import { callOneShotLlm } from "../../src/app/llm/one-shot-call.js";
import type { UserProfileToolOptions } from "../../src/adapters/tools/projects/user-profile-tool.js";
import { normalizeStoreSessionKey } from "../../src/core/routing/session-key.js";

declare const executor: AttemptExecutor;
declare const signal: AbortSignal;
declare const verifier: UserProfileVerifier;
declare const toolOptions: UserProfileToolOptions;
const KEY = normalizeStoreSessionKey("project:alpha:cli");

function _attemptInputSyntheticKey(): AttemptInput {
  return {
    runId: "r",
    sessionId: "s",
    attempt: 1,
    provider: "p",
    model: "m",
    message: "x",
    // @ts-expect-error AttemptInput.sessionKey 는 정규 키만 받는다 — 합성 이름은 비용을 어느 프로젝트에도 두지 않는다
    sessionKey: "compaction",
    abortSignal: signal,
  };
}

function _runAttemptSyntheticKey(): void {
  void executeRunAttempt({
    runId: "r",
    sessionId: "s",
    attempt: 1,
    provider: "p",
    model: "m",
    message: "x",
    // @ts-expect-error executeRunAttempt 의 sessionKey 도 정규 키만 받는다
    sessionKey: "compaction",
    abortSignal: signal,
  });
}

function _controlParamsSyntheticKey(): AttemptControlParams {
  return {
    runId: "r",
    sessionId: "s",
    attempt: 1,
    provider: "p",
    model: "m",
    message: "x",
    // @ts-expect-error AttemptControlParams.sessionKey 도 정규 키만 받는다
    sessionKey: "compaction",
  };
}

function _oneShotSyntheticKey(): void {
  void callOneShotLlm({
    executor,
    provider: "p",
    model: "m",
    prompt: "x",
    // @ts-expect-error 한 번 부르는 호출의 키도 정규 키다 — storeSessionKey({ projectId, rest }) 로 짓는다
    sessionKey: "user-profile-verify",
    runIdPrefix: "x",
  });
}

function _verifyWithoutSessionKey(): void {
  // @ts-expect-error verify 는 부른 대화의 키를 받는다 — 옛 서명(slot, value, signal)은 컴파일되지 않는다
  void verifier.verify("name", "v", signal);
}

function _toolOptionsWithoutSessionKey(): UserProfileToolOptions {
  const { sessionKey: _omitted, ...rest } = toolOptions;
  // @ts-expect-error 프로필 도구는 자기 대화의 키 없이 만들어질 수 없다(조립 코드가 빠뜨리면 컴파일 오류)
  return rest;
}

describe("T-227 D3 — 모델 호출의 세션 키는 정규 키뿐이다", () => {
  it("이 파일이 typecheck 를 통과한다는 사실 자체가 단언이다", () => {
    // 위 함수들의 `@ts-expect-error` 가 전부 실제 오류를 삼켰을 때만 `pnpm typecheck:test` 가 통과한다.
    expect([
      _attemptInputSyntheticKey,
      _runAttemptSyntheticKey,
      _controlParamsSyntheticKey,
      _oneShotSyntheticKey,
      _verifyWithoutSessionKey,
      _toolOptionsWithoutSessionKey,
    ]).toHaveLength(6);
    expect(KEY).toBe("project:alpha:cli");
  });
});
