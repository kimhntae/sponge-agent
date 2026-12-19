/**
 * 세션 핸들(`ToolSession`)·도구 환경(`ToolEnvironment`) 대역 — `createToolRegistry(env, session)` 를 직접 부르는 테스트용(T-1526).
 *
 * 기본값은 "아무것도 기록되지 않은 CLI 세션"이다: 신뢰는 가장 좁은 값(fail-closed), 알림·runId·대화 없음, 승인 창 없음
 * (`"unavailable"`), 커널 없음(셸 등록 안 됨). 테스트는 보려는 칸만 덮어쓴다.
 */
import { tmpdir } from "node:os";
import { NARROWEST_TRUST } from "../../src/contracts/projects/context.js";
import type { ToolEnvironment, ToolSession } from "../../src/app/bootstrap/tools.js";
import type { ToolSessionShell } from "../../src/adapters/tools/session-handle.js";
import type { ChannelContext } from "../../src/contracts/channels/adapter.js";
import { normalizeStoreSessionKey } from "../../src/core/routing/session-key.js";
import { fakeKernel } from "./fake-kernel.js";
import { testPathBoundary } from "./path-boundary.js";

export const TOOL_SESSION_KEY = normalizeStoreSessionKey("project:main:cli");

export function fakeToolSession(overrides: Partial<ToolSession> = {}): ToolSession {
  const key = overrides.key ?? TOOL_SESSION_KEY;
  const context: ChannelContext = { channelId: key, channelType: "cli", sessionKey: key, isOwner: false };
  return {
    key,
    workingDir: tmpdir(),
    workspaceRoot: tmpdir(),
    getTrust: () => NARROWEST_TRUST,
    getBoundary: () => testPathBoundary(tmpdir()),
    getNotice: () => undefined,
    getRunId: () => undefined,
    getChannelType: () => "cli",
    getConversation: () => undefined,
    getChannelContext: () => context,
    requestApproval: async () => "unavailable",
    ...overrides,
  };
}

/** 커널이 있는 세션의 셸 부분 — 커널은 실제로 가지 않는 가짜(`fakeKernel`). */
export function fakeToolShell(overrides: Partial<ToolSessionShell> = {}): ToolSessionShell {
  return {
    kernel: () => fakeKernel(),
    channelContext: () => ({ channelId: "c", channelType: "cli", sessionKey: TOOL_SESSION_KEY, isOwner: false }),
    ...overrides,
  };
}

/** 언어·설정만 있는 환경 — 기능 묶음은 테스트가 더한다. */
export function toolEnv(overrides: Partial<ToolEnvironment> = {}): ToolEnvironment {
  return { locale: "ko", config: {}, webAddresses: "not-asked", ...overrides };
}
