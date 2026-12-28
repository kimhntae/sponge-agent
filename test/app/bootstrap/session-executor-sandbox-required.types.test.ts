/**
 * test/app/bootstrap/session-executor-sandbox-required.types.test.ts
 *
 * **`sandbox` 를 빠뜨린 조립은 컴파일되지 않는다**를 타입 수준에서 고정한다(T-142).
 * 선례 `optional-deps-fail-closed.types.test.ts` 와 같은 양방향 게이트다:
 * - 필수가 유지되면 → `@ts-expect-error` 가 오류를 삼켜 `pnpm typecheck:test` 가 통과한다
 * - 누가 다시 옵셔널로 되돌리면 → 삼킬 오류가 없어져 "Unused '@ts-expect-error'" 로 typecheck 가 실패한다
 * - 양성 케이스(`@ts-expect-error` 없음)는 도우미가 만든 값이 옵션 타입에 그대로 들어감을 고정한다
 *
 * 아래 값들은 **실행되지 않는다.** 타입만 보면 되고, 그래서 런타임 값은 `as never` 로 비운다.
 */
import { describe, it, expect } from "vitest";
import type { createSessionAwareExecutor } from "../../../src/app/bootstrap/session-executor.js";
import { makeSandboxOptions } from "../../helpers/sandbox-options.js";

type SessionExecutorOptions = Parameters<typeof createSessionAwareExecutor>[0];
type WithoutSandbox = Omit<SessionExecutorOptions, "sandbox">;

const stub = (): never => undefined as never;

function _ty1_withoutSandbox(): SessionExecutorOptions {
  // @ts-expect-error TY-1 sandbox 는 필수다 — 없으면 경계 없이 조립된 실행기가 컴파일을 통과한다
  return stub() as WithoutSandbox;
}

function _ty1b_withSandbox(): SessionExecutorOptions {
  return { ...(stub() as WithoutSandbox), sandbox: makeSandboxOptions("/base") };
}

function _ty1c_withoutCodeCacheNames(): SessionExecutorOptions["sandbox"] {
  const { tempCodeCacheNames: _names, ...rest } = makeSandboxOptions("/base");
  // @ts-expect-error TY-1c 코드 캐시 이름은 필수다(T-2345) — 빠지면 임시 구역의 캐시가 열린 채 조립된다
  return rest;
}

void _ty1c_withoutCodeCacheNames;
void _ty1_withoutSandbox;
void _ty1b_withSandbox;

describe("makeSandboxOptions — 기본값", () => {
  it("TY-2 커널은 available(macos-seatbelt)이라 bash 가 노출되고, 나머지는 기존 조립 리터럴과 같다", () => {
    const options = makeSandboxOptions("/base");

    expect(options.availability).toEqual({ kind: "available", backend: "macos-seatbelt" });
    expect(options.config).toEqual({ denyRead: [] });
    expect(options.homeDir).toBe("/base");
    expect(options.spongeDataDir).toBe("/base/.sponge");
    expect(options.gatewayPort).toBe(39217);
    expect(options.guideDir).toBeNull();
    expect(options.bundledSkillsDir).toBeNull();
  });

  it("TY-2b 덮어쓰기 인자가 기본값보다 앞선다", () => {
    const options = makeSandboxOptions("/base", { gatewayPort: 1, availability: { kind: "unavailable", reason: "x" } as never });

    expect(options.gatewayPort).toBe(1);
    expect(options.availability.kind).toBe("unavailable");
  });
});
