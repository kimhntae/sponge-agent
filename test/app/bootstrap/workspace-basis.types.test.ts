/**
 * test/app/bootstrap/workspace-basis.types.test.ts
 *
 * **기준을 빠뜨리면 컴파일이 안 된다**는 것을 타입 수준에서 고정한다 (D1·D4, 2026-09-20).
 *
 * 이 파일은 `@ts-expect-error`로 **양방향 게이트**를 만든다:
 * - 필수화가 유지되면 → 주석이 오류를 삼켜 `pnpm typecheck:test`가 통과한다
 * - 누군가 다시 옵셔널로 되돌리면 → 삼킬 오류가 없어져 "unused '@ts-expect-error'"로
 *   **typecheck가 실패한다**
 *
 * `pnpm typecheck`만으로는 "이 필드가 필수인가"를 증명할 수 없다 — 값을 채운 코드는 필드가
 * 옵셔널이어도 통과하기 때문이다. 빠뜨린 코드가 실제로 거부되는지는 이렇게만 확인된다.
 *
 * 아래 함수들은 **호출되지 않는다.** 타입만 보면 되고, 실행하면 런타임에서 실패한다.
 */
import { describe, it, expect } from "vitest";
import { createToolRegistry } from "../../../src/app/bootstrap/tools.js";
import { fakeToolSession, toolEnv } from "../../helpers/tool-session.js";
import { declarePathsFor } from "../../../src/adapters/tools/path-declarations.js";

/** 도구 레지스트리는 세션 기준 없이 조립될 수 없다. */
function _registryWithoutBasis(): void {
  // T-1526: the basis comes from the session handle now — a handle without it does not compile.
  const { workingDir: _basis, ...withoutBasis } = fakeToolSession();
  // @ts-expect-error workingDir 은 필수다 — 빠뜨리면 조립이 컴파일되지 않아야 한다
  createToolRegistry(toolEnv(), withoutBasis);
}

/** 경로 선언은 기준 없이 계산될 수 없다. */
function _declareWithoutBasis(): void {
  // @ts-expect-error DeclareOptions.workingDir 은 필수다 — 기본값으로 떨어지면 안 된다
  declarePathsFor("read_file", { path: "a.txt" }, {});
}

/** 인자 자체를 생략하는 옛 호출 모양도 막힌다. */
function _declareWithoutOptions(): void {
  // @ts-expect-error opts 인자는 필수다 (예전에는 기본값 `{}` 였다)
  declarePathsFor("read_file", { path: "a.txt" });
}

describe("T3-a — 기준 누락은 컴파일 오류다", () => {
  it("이 파일이 typecheck를 통과한다는 사실 자체가 단언이다", () => {
    // 위 세 함수의 `@ts-expect-error`가 전부 실제 오류를 삼켰을 때만
    // `pnpm typecheck:test`가 통과한다. 필수화가 풀리면 거기서 실패한다.
    expect([_registryWithoutBasis, _declareWithoutBasis, _declareWithoutOptions]).toHaveLength(3);
  });
});
