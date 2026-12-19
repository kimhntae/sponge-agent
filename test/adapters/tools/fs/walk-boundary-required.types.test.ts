/**
 * 경계 없는 걷기는 표현할 수 없다 — 타입 게이트 (T-2059 D3, T1).
 *
 * 선례 `test/adapters/tools/bash/bash-boundary-required.types.test.ts` 와 같은 양방향 게이트다: 필수가 풀리면 삼킬 오류가 없어져
 * `pnpm typecheck:test` 가 실패한다. 아래 값들은 실행되지 않는다.
 */
import { describe, it } from "vitest";
import type { WalkOptions, WalkToolOptions } from "../../../../src/adapters/tools/fs/shared.js";
import type { FsToolsOptions } from "../../../../src/adapters/tools/fs/index.js";
import type { createGlobTool } from "../../../../src/adapters/tools/fs/glob-tool.js";
import type { createGrepTool } from "../../../../src/adapters/tools/fs/grep-tool.js";
import type { ToolSession } from "../../../../src/adapters/tools/session-handle.js";
import type { PathBoundary } from "../../../../src/contracts/security/path-tier.js";

const stub = (): never => undefined as never;
const maybeBoundary = (): PathBoundary | undefined => undefined;

type GlobOptions = Parameters<typeof createGlobTool>[0];
type GrepOptions = Parameters<typeof createGrepTool>[0];

function _walkWithoutBoundary(): WalkOptions {
  // @ts-expect-error T1 walkFiles 의 boundary 는 필수다 — 없으면 무엇이 봉인인지 모른 채 걷는다
  return { root: "/w", maxEntries: 1 };
}
function _globWithoutBoundary(): GlobOptions {
  // @ts-expect-error T1 glob 의 getBoundary 는 필수다
  return { workingDir: "/w" };
}
function _grepWithoutBoundary(): GrepOptions {
  // @ts-expect-error T1 grep 의 getBoundary 는 필수다
  return { workingDir: "/w" };
}
function _fsToolsWithoutBoundary(): FsToolsOptions {
  // @ts-expect-error T1 파일 도구 묶음의 getBoundary 는 필수다
  return { workingDir: "/w" };
}
function _getterMayBeUndefined(): WalkToolOptions {
  // @ts-expect-error T1 undefined 를 돌려주는 getter 는 들어가지 않는다
  return { workingDir: "/w", getBoundary: maybeBoundary };
}
function _sessionWithoutBoundary(session: Omit<ToolSession, "getBoundary">): ToolSession {
  // @ts-expect-error T1 세션 핸들의 getBoundary 는 필수다 — 실행기가 빠뜨리면 컴파일되지 않는다
  return session;
}
/** 양성 — 다 넣은 값은 그대로 컴파일된다. */
function _withBoundary(): [WalkOptions, GlobOptions, GrepOptions, FsToolsOptions] {
  const getBoundary = (): PathBoundary => stub();
  const tool = { workingDir: "/w", getBoundary };
  return [{ root: "/w", maxEntries: 1, boundary: stub() }, tool, tool, tool];
}

void _walkWithoutBoundary;
void _globWithoutBoundary;
void _grepWithoutBoundary;
void _fsToolsWithoutBoundary;
void _getterMayBeUndefined;
void _sessionWithoutBoundary;
void _withBoundary;

describe("걷기 경계 필수 — 타입 게이트 (T-2059)", () => {
  it("PM-06 T1 은 `pnpm typecheck:test` 가 검증한다 — 이 파일이 컴파일되면 게이트가 선다", () => {});
});
