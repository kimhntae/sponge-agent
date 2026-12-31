/**
 * 실제 조립(세션 실행기 → 정책 엔진 → 승인 창 → 도구)을 가짜 홈에서 부르는 도우미.
 *
 * 홈 배치: `<home>/.sponge` 가 데이터 폴더, `<home>/.sponge/projects/<이름>` 이 프로젝트, `<home>/blocked` 가 설정으로 막은 폴더.
 */
import path from "node:path";
import { vi } from "vitest";
import { createSessionAwareExecutor } from "../../src/app/bootstrap/session-executor.js";
import { assembleToolPolicy } from "../../src/app/bootstrap/security.js";
import { SessionBypassStore } from "../../src/app/security/session-bypass-store.js";
import { BashPermissionGate } from "../../src/adapters/tools/bash/permission-gate.js";
import { PersistentShellManager } from "../../src/adapters/tools/bash/persistent-shell-manager.js";
import { executeToolCall, type ToolOutcome } from "../../src/adapters/providers/_common/tool-executor.js";
import { delegateToolCall } from "../../src/adapters/mcp/server/index.js";
import { InMemoryStructuredLogger } from "../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey } from "../../src/core/routing/session-key.js";
import type { AttemptInput } from "../../src/contracts/execution.js";
import type { SessionTrust } from "../../src/contracts/projects/context.js";
import type { ApprovalPort } from "../../src/contracts/security/approval.js";
import { makeSandboxOptions } from "./sandbox-options.js";
import { requiredExecutorDeps } from "./session-executor-deps.js";

const KEY = normalizeStoreSessionKey("project:main:cli");
export const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };

type Answer = Awaited<ReturnType<ApprovalPort["request"]>>;
/**
 * 실행기 하나 — 같은 세션에서 여러 번 부를 수 있다. `call` 은 실행기가 조립한 run 입력으로 공급자가 부르는 그 함수
 * (`executeToolCall`)를, `callByMcp` 는 claudecode 의 길(실행기가 MCP 서버에 내주는 레지스트리)을 지난다.
 */
export function makeAssembledSession(home: string, options: {
    answer?: Answer; bypass?: boolean; guideDir?: string; bundledSkillsDir?: string; tempZoneRoots?: readonly string[];
    /** 소유자가 보낸 파일과 그 대화의 기록 — 있으면 `received_file` 이 등록된다(T-2409). */
    received?: Pick<Parameters<typeof createSessionAwareExecutor>[0], "conversationRecords" | "receivedFiles">;
  } = {}) {
  const logger = new InMemoryStructuredLogger();
  const request = vi.fn<ApprovalPort["request"]>(async () => options.answer ?? "once");
  const bypassStore = new SessionBypassStore();
  if (options.bypass) bypassStore.set(KEY, true);
  const toolPolicy = assembleToolPolicy({ rules: [], userHome: home, heldNames: () => undefined, logger });
  let during: (attempt: AttemptInput) => Promise<unknown> = async () => undefined;
  const base = makeSandboxOptions(home);
  const shellManager = new PersistentShellManager({ workingDir: home, logger });
  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps({ request }),
    bypassStore,
    locale: "ko",
    defaultWorkspaceRoot: path.join(home, ".sponge", "projects", "main"),
    sandbox: {
      ...base,
      config: { denyRead: [path.join(home, "blocked")] },
      projects: { ...base.projects, projectDir: (project) => path.join(home, ".sponge", "projects", project) },
      tempZoneRoots: options.tempZoneRoots ?? [],
      guideDir: options.guideDir ?? null,
      bundledSkillsDir: options.bundledSkillsDir ?? null,
    },
    router: {
      execute: async (attempt: AttemptInput) => {
        await during(attempt);
        return { assistantText: "ok" };
      },
    },
    config: {},
    logger,
    shellManager,
    permissionGate: new BashPermissionGate({ logger }),
    claimedByChannel: () => false,
    channelConversationLabel: () => "Telegram",
    channelDrawsTables: () => false,
    ownerCommands: [],
    ...options.received,
  });
  const deps = { model: "m", toolPolicy, logger };

  const inRun = async (trust: SessionTrust, use: (attempt: AttemptInput) => Promise<Pick<ToolOutcome, "text">>, given: Partial<AttemptInput> = {}): Promise<string> => {
    let text = "";
    during = async (attempt) => {
      // 모델이 읽는 글만 본다 — `value` 는 같은 글의 원본이라 함께 세면 두 번이 된다.
      text = (await use(attempt)).text;
    };
    await bundle.execute({
      runId: "run-1",
      sessionId: "sess-1",
      attempt: 1,
      provider: "anthropic",
      model: "m",
      history: [],
      turn: "hi",
      sessionKey: KEY,
      abortSignal: new AbortController().signal,
      isOwner: trust.trust === "live-owner",
      sessionTrust: trust,
      ...given,
    });
    return text;
  };

  return {
    asked: () => request.mock.calls.length,
    requests: () => request.mock.calls.map(([asked]) => asked),
    shellManager,
    /** 실행기가 조립해 라우터에 넘기는 입력을 그대로 받아 쓴다. `given` 은 런타임이 채우는 칸이다. */
    withAttempt: (given: Partial<AttemptInput>, use: (attempt: AttemptInput) => Promise<string>, trust: SessionTrust = OWNER) =>
      inRun(trust, async (attempt) => ({ text: await use(attempt) }), given),
    callIn: (attempt: AttemptInput, name: string, input: Record<string, unknown>) =>
      executeToolCall({ id: "t1", name, input }, attempt, attempt.abortSignal, deps),
    call: (name: string, input: Record<string, unknown>, trust: SessionTrust = OWNER) =>
      inRun(trust, (attempt) => executeToolCall({ id: "t1", name, input }, attempt, attempt.abortSignal, deps)),
    callByMcp: (name: string, input: Record<string, unknown>) =>
      inRun(OWNER, async (attempt) => {
        const ctx = bundle.getSessionToolContext(KEY, attempt.abortSignal);
        if (ctx.degraded) throw new Error("session registry missing");
        return delegateToolCall(
          { registry: ctx.registry, attemptInput: ctx.attemptInput },
          deps,
          `mcp__sponge__${name}`,
          input,
          attempt.abortSignal,
        );
      }),
  };
}
