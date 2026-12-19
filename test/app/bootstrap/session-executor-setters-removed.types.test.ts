/**
 * test/app/bootstrap/session-executor-setters-removed.types.test.ts
 *
 * **세션 실행기 번들에는 신뢰·소유자·cwd 를 직접 박는 입구가 없다**를 타입 수준에서 고정한다(T-547 D5, TY-5).
 * 신뢰는 `attachSession` 이 `resolveSessionTrust` 로 한 곳에서 판정한다 — setter 는 그 판정을 건너뛰는 두 번째 입구였다.
 *
 * 선례 `session-executor-sandbox-required.types.test.ts` 와 같은 양방향 게이트다:
 * - setter 가 없으면 → `@ts-expect-error` 가 "property does not exist" 를 삼켜 `pnpm typecheck:test` 가 통과한다
 * - 누가 setter 를 다시 번들에 올리면 → 삼킬 오류가 없어져 "Unused '@ts-expect-error'" 로 typecheck 가 실패한다
 * - 양성 케이스(`@ts-expect-error` 없음)는 남은 입구 `attachSession` 의 모양을 고정한다
 *
 * 아래 함수들은 **실행되지 않는다.** 타입만 보면 된다.
 */
import { describe, it } from "vitest";
import type { SessionAwareExecutorBundle } from "../../../src/app/bootstrap/session-executor.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";

function _ty5_settersAreGone(bundle: SessionAwareExecutorBundle): void {
  const key = normalizeStoreSessionKey("project:main:cli");
  // @ts-expect-error TY-5 setSessionCwd 는 없다 — cwd 는 attachSession 으로만 기록된다
  bundle.setSessionCwd(key, "/w");
  // @ts-expect-error TY-5 setSessionOwner 는 없다 — 소유자 여부는 attachSession 의 ownerVerified 로만 기록된다
  bundle.setSessionOwner(key, true);
  // @ts-expect-error TY-5 setSessionTrust 는 없다 — 신뢰는 attachSession 이 판정해 기록한다
  bundle.setSessionTrust(key, { reach: "owner-only", trust: "live-owner" });
}

function _ty5b_attachIsTheEntrance(bundle: SessionAwareExecutorBundle): void {
  bundle.attachSession(normalizeStoreSessionKey("project:main:cli"), { ownerVerified: true, cwd: "/w" });
}

void _ty5_settersAreGone;
void _ty5b_attachIsTheEntrance;

describe("세션 실행기 번들 — setter 3종 삭제 (TY-5)", () => {
  it("TY-5 타입 게이트는 이 파일의 @ts-expect-error 가 맡는다 (pnpm typecheck:test)", () => {
  });
});
