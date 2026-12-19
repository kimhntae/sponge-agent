/**
 * test/adapters/tools/bash/bash-boundary-required.types.test.ts
 *
 * **커널·게이트 없는 bash 는 표현할 수 없다**를 타입 수준에서 고정한다(T-547 D1·D3·D4, TY-1~TY-4).
 * 선례 `test/app/bootstrap/session-executor-sandbox-required.types.test.ts` 와 같은 양방향 게이트다:
 * - 필수가 유지되면 → `@ts-expect-error` 가 오류를 삼켜 `pnpm typecheck:test` 가 통과한다
 * - 누가 다시 옵셔널로 되돌리면 → 삼킬 오류가 없어져 "Unused '@ts-expect-error'" 로 typecheck 가 실패한다
 * - 양성 케이스(`@ts-expect-error` 없음)는 필수 값을 넣은 조립이 그대로 컴파일됨을 고정한다
 *
 * 아래 값들은 **실행되지 않는다.** 타입만 보면 되고, 그래서 런타임 값은 `as never` 로 비운다.
 */
import { describe, it } from "vitest";
import type { PersistentShellOptions } from "../../../../src/adapters/tools/bash/persistent-shell.js";
import type { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import type { BashToolOptions } from "../../../../src/adapters/tools/bash/persistent-registry.js";
import type { ToolSessionShell } from "../../../../src/adapters/tools/session-handle.js";
import type { PermissionGate } from "../../../../src/contracts/permission/types.js";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";

const stub = (): never => undefined as never;

type GetOrCreateOptions = Parameters<PersistentShellManager["getOrCreate"]>[1];
/** T-1526: the bootstrap's bash option became the session handle's shell part (its kernel getter is `kernel`). */
type BashOptions = ToolSessionShell;

// ── TY-1 셸·매니저의 kernel 은 필수다 ─────────────────────────────────────────────

function _ty1a_shellWithoutKernel(): PersistentShellOptions {
  // @ts-expect-error TY-1a PersistentShellOptions.kernel 은 필수다 — 없으면 커널 밖에서 뜨는 셸이 컴파일된다
  return { workingDir: "/w" };
}

function _ty1b_getOrCreateWithoutKernel(): GetOrCreateOptions {
  // @ts-expect-error TY-1b getOrCreate 의 kernel 은 필수다
  return {};
}

function _ty1c_getOrCreateNoOptions(manager: PersistentShellManager): void {
  // @ts-expect-error TY-1c getOrCreate 는 옵션(kernel) 없이 부를 수 없다
  manager.getOrCreate("k");
}

/** TY-1d 양성 — 커널을 넣은 셸·매니저 옵션은 그대로 컴파일된다. */
function _ty1d_withKernel(): [PersistentShellOptions, GetOrCreateOptions] {
  return [{ workingDir: "/w", kernel: stub() }, { kernel: stub() }];
}

// ── TY-2 레지스트리의 커널 getter 는 필수이고 undefined 를 돌려주지 않는다 ─────────────

function _ty2a_registryGetterMayBeUndefined(): BashToolOptions {
  const getSessionKernel = (): KernelSandbox | undefined => undefined;
  // @ts-expect-error TY-2a getSessionKernel 은 `() => KernelSandbox` — undefined 를 돌려주는 getter 는 들어가지 않는다
  return { manager: stub(), workingDir: "/w", permissionGate: stub(), getSessionKernel };
}

function _ty2b_registryWithoutGetter(): BashToolOptions {
  // @ts-expect-error TY-2b getSessionKernel 은 필수다
  return { manager: stub(), workingDir: "/w", permissionGate: stub() };
}

function _ty2c_bootstrapWithoutGetter(): BashOptions {
  // @ts-expect-error TY-2c bootstrap bash 옵션(세션 핸들의 shell)의 커널 getter 도 필수다
  return { channelContext: stub() };
}

/** TY-2d 양성 — `() => KernelSandbox` 는 그대로 들어간다. */
function _ty2d_withGetter(): [BashToolOptions, BashOptions] {
  const getSessionKernel = (): KernelSandbox => stub();
  return [
    { manager: stub(), workingDir: "/w", permissionGate: stub(), getSessionKernel },
    { kernel: getSessionKernel, channelContext: stub() },
  ];
}

// ── TY-2b′ 정적 sessionKernel 옵션은 없어졌다 ─────────────────────────────────────

function _ty2e_registrySessionKernel(): BashToolOptions {
  return {
    manager: stub(),
    workingDir: "/w",
    permissionGate: stub(),
    getSessionKernel: stub(),
    // @ts-expect-error TY-2e 레지스트리 옵션에 sessionKernel 은 없다(excess property)
    sessionKernel: stub(),
  };
}

function _ty2f_bootstrapSessionKernel(): BashOptions {
  return {
    kernel: stub(),
    channelContext: stub(),
    // @ts-expect-error TY-2f bootstrap bash 옵션(세션 핸들의 shell)에 sessionKernel 은 없다(excess property)
    sessionKernel: stub(),
  };
}

// ── TY-3 레지스트리의 permissionGate 는 필수다 ────────────────────────────────────

function _ty3_registryWithoutGate(): BashToolOptions {
  // @ts-expect-error TY-3 permissionGate 는 필수다 — 게이트 없는 셸은 등급 판정·밖 경로 승인을 건너뛴다
  return { manager: stub(), workingDir: "/w", getSessionKernel: stub() };
}

// ── TY-4 PermissionGate 에 mode 는 없다 ─────────────────────────────────────────

function _ty4a_gateWithMode(): PermissionGate {
  return {
    // @ts-expect-error TY-4a PermissionGate.mode 는 지워졌다 — 읽는 곳 없는 필드였다
    mode: "cautious",
    checkTool: async () => ({ verdict: "allow" }),
  };
}

// @ts-expect-error TY-4b PermissionMode 는 계약에서 지워졌다
type _Ty4b = import("../../../../src/contracts/permission/types.js").PermissionMode;

void _ty1a_shellWithoutKernel;
void _ty1b_getOrCreateWithoutKernel;
void _ty1c_getOrCreateNoOptions;
void _ty1d_withKernel;
void _ty2a_registryGetterMayBeUndefined;
void _ty2b_registryWithoutGetter;
void _ty2c_bootstrapWithoutGetter;
void _ty2d_withGetter;
void _ty2e_registrySessionKernel;
void _ty2f_bootstrapSessionKernel;
void _ty3_registryWithoutGate;
void _ty4a_gateWithMode;

describe("bash 경계 필수 — 타입 게이트 (T-547)", () => {
  it("PM-04 PM-06 TY-1~TY-4 는 `pnpm typecheck:test` 가 검증한다 — 이 파일이 컴파일되면 게이트가 선다", () => {
  });
});
