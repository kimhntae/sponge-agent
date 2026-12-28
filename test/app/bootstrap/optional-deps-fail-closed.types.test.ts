/**
 * test/app/bootstrap/optional-deps-fail-closed.types.test.ts
 *
 * **빠지면 판정이 생략되는 의존은 빠뜨리면 컴파일되지 않는다**를 타입 수준에서 고정한다
 * (T-119, run 20261019_optional-deps-fail-closed D1~D6·D8). 규칙 자체는 `app/bootstrap/tools.ts` 머리 주석.
 *
 * 선례 `workspace-basis.types.test.ts` 와 같은 양방향 게이트다:
 * - 필수가 유지되면 → `@ts-expect-error` 가 오류를 삼켜 `pnpm typecheck:test` 가 통과한다
 * - 누가 다시 옵셔널로 되돌리면 → 삼킬 오류가 없어져 "Unused '@ts-expect-error'" 로 **typecheck 가 실패한다**
 * - 양성 케이스(`@ts-expect-error` 없음)는 "남기기로 한 선택"이 선택으로 남아 있음을 고정한다 —
 *   누가 그것까지 필수로 올리면 이번엔 그 줄이 오류가 된다
 *
 * 아래 값들은 **실행되지 않는다.** 타입만 보면 되고, 그래서 런타임 값은 `as never` 로 비운다.
 */
import { describe, it, expect } from "vitest";
import type { ExecutorDeps } from "../../../src/adapters/providers/_common/tool-executor.js";
import type { AnthropicAttemptExecutor } from "../../../src/adapters/providers/anthropic/executor.js";
import type { OpenAIAttemptExecutor } from "../../../src/adapters/providers/openai/executor.js";
import type { GeminiAttemptExecutor } from "../../../src/adapters/providers/gemini/executor.js";
import type { ClaudeCodeExecutorOptions } from "../../../src/adapters/providers/claudecode/executor.js";
import type { McpSecurityDeps } from "../../../src/adapters/mcp/server/index.js";
import type { SkillToolsOptions } from "../../../src/adapters/tools/skills/index.js";
import type { BashToolOptions } from "../../../src/adapters/tools/bash/persistent-registry.js";
import type { CronToolDeps } from "../../../src/adapters/tools/cron/cron-tool-deps.js";
import type { ToolEnvironment } from "../../../src/app/bootstrap/tools.js";
import type { createSessionAwareExecutor } from "../../../src/app/bootstrap/session-executor.js";
import type { CronSchedulerDeps } from "../../../src/app/cron/scheduler.js";
import type { KernelSandbox } from "../../../src/contracts/security/sandbox.js";
import type { assembleMcpAndRouter } from "../../../src/entrypoints/gateway/assembly/mcp-router.js";

type Never = never;
const stub = (): Never => undefined as never;

type SessionExecutorOptions = Parameters<typeof createSessionAwareExecutor>[0];

// ── ① toolPolicy — 정책 없는 도구 실행은 조립되지 않는다 (PM-05) ─────────────────────────

function _ty1a_executorDepsWithoutPolicy(): ExecutorDeps {
  // @ts-expect-error TY-1a ExecutorDeps.toolPolicy 는 필수다 — 없으면 모든 도구 호출이 판정 없이 실행된다
  return { model: "m" };
}

function _ty1b_anthropicWithoutPolicy(): ConstructorParameters<typeof AnthropicAttemptExecutor>[0] {
  // @ts-expect-error TY-1b anthropic executor 옵션의 toolPolicy 는 필수다
  return { apiKey: "k", model: "m" };
}

function _ty1c_openaiWithoutPolicy(): ConstructorParameters<typeof OpenAIAttemptExecutor>[0] {
  // @ts-expect-error TY-1c openai executor 옵션의 toolPolicy 는 필수다
  return { apiKey: "k", model: "m" };
}

function _ty1d_geminiWithoutPolicy(): ConstructorParameters<typeof GeminiAttemptExecutor>[0] {
  // @ts-expect-error TY-1d gemini executor 옵션의 toolPolicy 는 필수다
  return { apiKey: "k", model: "m" };
}

function _ty1e_mcpDepsWithoutPolicy(): McpSecurityDeps {
  // @ts-expect-error TY-1e MCP 깔때기 의존의 toolPolicy 는 필수다 — 깔때기가 깔때기인 이유다
  return { model: "m" };
}

/** TY-1f 양성 — claudecode 는 정책을 직접 받지 않는다. 도구 호출은 MCP 깔때기(`executeToolCall`)가 정책을 적용한다. */
function _ty1f_claudecodeWithoutPolicy(): ClaudeCodeExecutorOptions {
  return { locale: "ko", childFilesDir: "/x", mcp: { port: 1, issueToken: () => "t", revokeToken: () => undefined } };
}

/** TY-1g 음성 — claudecode 의 mcp 는 필수다. 빠지면 네이티브 도구 차단 없이 뜨는 길이 생긴다(T-1245). */
function _ty1g_claudecodeWithoutMcp(): ClaudeCodeExecutorOptions {
  // @ts-expect-error TY-1g mcp 가 없으면 컴파일되지 않는다
  return { locale: "ko", childFilesDir: "/x" };
}

/** TY-1h 음성 — claude 가 읽을 파일의 자리는 필수다. 빠지면 에이전트가 쓰는 자리로 돌아갈 길이 생긴다(PM-35, T-2366). */
function _ty1h_claudecodeWithoutChildFilesDir(): ClaudeCodeExecutorOptions {
  // @ts-expect-error TY-1h childFilesDir 가 없으면 컴파일되지 않는다
  return { locale: "ko", mcp: { port: 1, issueToken: () => "t", revokeToken: () => undefined } };
}
void _ty1h_claudecodeWithoutChildFilesDir;

/** TY-1i 음성 — 리눅스 셸 격리가 읽을 파일의 자리도 필수다. 빠지면 임시 구역으로 돌아갈 길이 생긴다(PM-35, T-2367). */
function _ty1i_linuxKernelWithoutLaunchFilesDir(): KernelSandbox {
  // @ts-expect-error TY-1i launchFilesDir 가 없으면 컴파일되지 않는다
  return { backend: "linux-bwrap", tools: { bwrap: "/b", slirp4netns: "/s" }, spec: stub() };
}
void _ty1i_linuxKernelWithoutLaunchFilesDir;

/** TY-1j 음성 — 그 자리를 준비하는 조립은 어떤 격리를 쓰는지 받아야 한다. */
type RouterDeps = Parameters<typeof assembleMcpAndRouter>[0];
function _ty1j_routerWithoutAvailability(deps: Omit<RouterDeps, "sandboxAvailability">): RouterDeps {
  // @ts-expect-error TY-1j sandboxAvailability 가 없으면 컴파일되지 않는다
  return deps;
}
void _ty1j_routerWithoutAvailability;

// ── ② skills — TY-2a~c(skill_run 실행 위임·가드)는 T-1179 에서 도구와 함께 삭제 ─────────────

/** TY-2d 양성 — 스킬 도구는 로더 하나로 조립된다. */
function _ty2d_skillToolsWithoutExecution(): SkillToolsOptions {
  return { skillLoader: stub() };
}

// ── ④′ bash 조립 — 게이트는 bash 와 한 묶음이다 (PM-05; TY-3a 가드 축은 T-1179 에서 삭제) ──
// T-1526: 도구 조립의 `bash` 묶음은 환경(`ToolEnvironment` — 매니저·게이트)과 세션 핸들의 `shell`(커널)로 나뉘었다.
// 게이트가 없는 환경에서는 셸이 등록되지 않고(닫힌 기본값), 운영 조립(세션 실행기)은 게이트·매니저를 필수로 받는다.

type ExecutorShell = Pick<SessionExecutorOptions, "shellManager" | "permissionGate">;

function _ty3b_bashWithoutGate(): ExecutorShell {
  // @ts-expect-error TY-3b BashOptions.permissionGate 는 필수다 — 세션 실행기 옵션에서 게이트를 빼면 컴파일되지 않는다
  return { shellManager: stub() };
}

/** TY-3c 양성 — bash 가 없는 조립은 그대로 가능하다. */
function _ty3c_registryWithoutBash(): ToolEnvironment {
  return { locale: "ko", config: {}, webAddresses: "not-asked" };
}

/**
 * TY-3d — 어댑터도 게이트·커널 getter 가 필수다(T-547 D1·D3). 예전에는 닫힌 기본값(경로 안전 하드 블록)이 있어
 * 선택이었지만, 그 기본값은 운영에서 돌지 않는 사본이라 지워졌다. 세부 게이트는 `bash-boundary-required.types.test.ts`.
 */
function _ty3d_adapterWithoutGate(): BashToolOptions {
  // @ts-expect-error TY-3d BashToolOptions 의 permissionGate·getSessionKernel 은 필수다
  return { manager: stub(), workingDir: "/w" };
}

// ── ③ cron — 사전 점검은 스케줄러와 한 묶음이다 ─────────────────────────────────────

function _ty4a_toolsCronWithoutDryRun(): ToolEnvironment["cron"] {
  // @ts-expect-error TY-4a 도구 조립의 cron.dryRun 은 필수다
  return { registrar: stub() };
}

function _ty4b_executorCronWithoutDryRun(): SessionExecutorOptions["cron"] {
  // @ts-expect-error TY-4b 세션 실행기의 cron.dryRun 은 필수다
  return { registrar: stub() };
}

/** TY-4c 양성 — 예약을 모르는 조립은 `cron` 을 통째로 생략한다. */
function _ty4c_withoutCron(): [ToolEnvironment["cron"], SessionExecutorOptions["cron"]] {
  return [undefined, undefined];
}

/** TY-4d 양성 — 어댑터의 점검은 등록을 막지 않는 경고라 선택으로 남는다(D4). */
function _ty4d_adapterWithoutDryRun(): CronToolDeps {
  return { registrar: stub(), getSessionKey: () => "k", locale: "ko" };
}

// ── ⑤ atMissedPolicy — 안내는 setMissedRunNotifier 로 나가므로 deps 에 통지 경로가 없다 (T-1227) ──────

/** TY-5b 양성 — "run" 은 통지하지 않으므로 통지 경로를 요구하지 않는다. */
function _ty5b_runWithoutNotifier(): CronSchedulerDeps {
  return { pipeline: stub(), logger: stub(), locale: "ko", atMissedPolicy: "run" };
}

/** TY-5c 양성 — 정책을 생략하면 기본 "run" 이다. */
function _ty5c_defaultWithoutNotifier(): CronSchedulerDeps {
  return { pipeline: stub(), logger: stub(), locale: "ko" };
}

// ── ⑤ distill·skills (T-126) ──────────────────────────────────────────────────────────────
// T-1526: 세션 키·스킬 루트는 세션 핸들에서 오고, 환경 칸은 세션 실행기 옵션과 같은 이름·모양이다(design D5·D6).
// 그래서 "반쪽 묶음이면 도구가 조용히 빠지던" 묶음 자체가 없어졌다 — distill 묶음의 sessionKey(TY-6a), skills 묶음의
// loader(TY-6c), 옛 낱개 필드 거부(TY-6f·TY-6g — 이제 그 낱개 이름이 환경의 칸이다)는 표현할 대상이 없어 지웠다.

function _ty6b_distillWithoutPort(): ToolEnvironment["projectDistill"] {
  // @ts-expect-error TY-6b(T2) distill 포트는 필수다 — 빈 값은 포트가 아니다
  return {};
}

/** TY-6d(T4) 양성 — 읽기만 하는 조립은 loader 하나로 된다(쓰기 도구는 어댑터의 닫힌 기본값). */
function _ty6d_skillsLoaderOnly(): ToolEnvironment {
  return { locale: "ko", config: {}, webAddresses: "not-asked", skillLoader: stub() };
}

/** TY-6e(T5) 양성 — distill·skills 를 모르는 조립은 둘 다 통째로 생략한다. */
function _ty6e_withoutDistillAndSkills(): ToolEnvironment {
  return { locale: "ko", config: {}, webAddresses: "not-asked" };
}

describe("PM-05 PM-25 OD-1 판정을 생략시키는 의존은 빠뜨리면 컴파일되지 않는다 (T-119)", () => {
  it("이 파일이 typecheck 를 통과한다는 사실 자체가 단언이다", () => {
    // 위 함수들의 `@ts-expect-error` 가 전부 실제 오류를 삼켰을 때만, 그리고 양성 케이스가
    // 오류 없이 컴파일될 때만 `pnpm typecheck:test` 가 통과한다. 여기서는 참조만 남긴다.
    expect([
      _ty1a_executorDepsWithoutPolicy,
      _ty1b_anthropicWithoutPolicy,
      _ty1c_openaiWithoutPolicy,
      _ty1d_geminiWithoutPolicy,
      _ty1e_mcpDepsWithoutPolicy,
      _ty1f_claudecodeWithoutPolicy,
      _ty1g_claudecodeWithoutMcp,
      _ty2d_skillToolsWithoutExecution,
      _ty3b_bashWithoutGate,
      _ty3c_registryWithoutBash,
      _ty3d_adapterWithoutGate,
      _ty4a_toolsCronWithoutDryRun,
      _ty4b_executorCronWithoutDryRun,
      _ty4c_withoutCron,
      _ty4d_adapterWithoutDryRun,
      _ty5b_runWithoutNotifier,
      _ty5c_defaultWithoutNotifier,
      _ty6b_distillWithoutPort,
      _ty6d_skillsLoaderOnly,
      _ty6e_withoutDistillAndSkills,
    ]).toHaveLength(20);
  });
});

// ── ⑥ 메시지 도구 (T-132) ─────────────────────────────────────────────────────────────
// T-1526: 실행 맥락(`getChannelContext`)은 세션 핸들이 늘 갖고 ops 만 환경에서 온다 — "ops 만 있고 맥락이 없는
// 반쪽" 이 표현되지 않으므로 TY-6h 는 지웠다.

function _ty6i_flatMessageFieldsRejected(): ToolEnvironment {
  return {
    locale: "ko",
    config: {},
    // @ts-expect-error TY-6i 옛 낱개 필드는 더 이상 받지 않는다
    messageOps: stub(),
  };
}
void _ty6i_flatMessageFieldsRejected;

/** TY-6j 양성 — 채널별 ops 를 넘기거나, 메시지 도구를 모르는 조립은 통째로 생략한다. */
function _ty6j_messagesWholeOrAbsent(): ToolEnvironment[] {
  return [
    { locale: "ko", config: {}, webAddresses: "not-asked", messageOpsByChannel: { telegram: stub() } },
    { locale: "ko", config: {}, webAddresses: "not-asked" },
  ];
}
void _ty6j_messagesWholeOrAbsent;

// ── ⑦ 세션 실행기 — 승인 창·되돌리기 확인·진행 중 run 판정은 빠뜨리면 조립되지 않는다 (T-1527) ──────────
// 예전엔 넷 다 선택이었다: 빠지면 ask 등급이 조용히 거부로 떨어지고, 되돌리기 후보를 묻지 않고, failover 사이에
// 잊힌 키의 상태가 떨어졌다. 승인 포트와 승인 저장소는 짝이라 `approval` 한 묶음으로 다닌다.

type ExecutorRequired = Pick<SessionExecutorOptions, "approval" | "rollbackReview" | "hasUnfinishedRun">;

function _ty7a_executorWithoutApproval(): ExecutorRequired {
  // @ts-expect-error TY-7a approval 은 필수다 — 없으면 ask 등급이 창 없이 거부되고 되돌리기 확인도 빠진다
  return { rollbackReview: stub(), hasUnfinishedRun: stub() };
}

function _ty7b_approvalWithoutPort(): SessionExecutorOptions["approval"] {
  // @ts-expect-error TY-7b approval.port 는 필수다
  return { grants: stub() };
}

function _ty7c_approvalWithoutGrants(): SessionExecutorOptions["approval"] {
  // @ts-expect-error TY-7c approval.grants 는 필수다 — 반쪽이면 창이 열리지 않던 경로
  return { port: stub() };
}

function _ty7d_executorWithoutRollbackReview(): ExecutorRequired {
  // @ts-expect-error TY-7d rollbackReview 는 필수다 — 없으면 되돌리기 후보를 묻지 않는다
  return { approval: stub(), hasUnfinishedRun: stub() };
}

function _ty7e_executorWithoutUnfinishedRun(): ExecutorRequired {
  // @ts-expect-error TY-7e hasUnfinishedRun 은 필수다 — runtime 이 없는 조립은 `() => false` 를 적는다
  return { approval: stub(), rollbackReview: stub() };
}

function _ty7f_flatApprovalFieldsRejected(): ExecutorRequired {
  return {
    approval: stub(),
    rollbackReview: stub(),
    hasUnfinishedRun: stub(),
    // @ts-expect-error TY-7f 옛 낱개 필드 approvalPort 는 더 이상 받지 않는다
    approvalPort: stub(),
  };
}

/** TY-7g 양성 — 세 칸(승인은 묶음 둘)을 모두 채우면 조립된다. */
function _ty7g_executorRequiredComplete(): ExecutorRequired {
  return { approval: { port: stub(), grants: stub() }, rollbackReview: stub(), hasUnfinishedRun: () => false };
}

describe("T-1527 세션 실행기의 판정 의존은 빠뜨리면 컴파일되지 않는다", () => {
  it("이 블록이 typecheck 를 통과한다는 사실 자체가 단언이다", () => {
    expect([
      _ty7a_executorWithoutApproval,
      _ty7b_approvalWithoutPort,
      _ty7c_approvalWithoutGrants,
      _ty7d_executorWithoutRollbackReview,
      _ty7e_executorWithoutUnfinishedRun,
      _ty7f_flatApprovalFieldsRejected,
      _ty7g_executorRequiredComplete,
    ]).toHaveLength(7);
  });
});
