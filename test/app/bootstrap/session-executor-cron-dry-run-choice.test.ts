// 조립 경로 — 소유자 1:1 세션의 cron_create 가 "점검 없이 등록할까요?" 질문을 승인 포트로 낸다(T-079).
// 도구를 따로 만든 단위 테스트가 놓치는 "배선 누락 = 조용히 꺼짐"을 잡는다.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionAwareExecutor } from "../../../src/app/bootstrap/session-executor.js";
import { ProjectContextService } from "../../../src/app/projects/project-context-service.js";
import { ProjectStore } from "../../../src/platform/projects/store.js";
import { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { basePromptFixture } from "../../helpers/base-prompt-fixture.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import type { CronRegistrationInput } from "../../../src/contracts/cron/registrar.js";
import { realBlockPrompts } from "../../helpers/prompt-templates.js";
import { makeSandboxOptions } from "../../helpers/sandbox-options.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { noSurfaceApproval, requiredExecutorDeps } from "../../helpers/session-executor-deps.js";
import { noRobots } from "../../helpers/passing-dry-run.js";

const OWNER = { reach: "owner-only", trust: "live-owner" } as const;
const SIGNAL = new AbortController().signal;

let dataDir: string;
let store: ProjectStore;

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "sponge-exec-cron-choice-"));
  store = new ProjectStore({ dataDir });
  for (const name of ["daily", "news"]) store.createProject({ name, tone: "concise and natural." });
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

describe("조립 — cron_create 의 사전 점검 질문", () => {
  it("R-W1 live-owner 세션의 cron_create 가 승인 포트에 kind: cron 질문을 1번 내고, project 입력은 노출되지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const received: AttemptInput[] = [];
    const jobs: CronRegistrationInput[] = [];
    const request = vi.fn(async () => "deny" as const);
    const inspect = vi.fn(async () => ({ ok: true as const, blockedTools: [], unavailableTools: [], readsExternalContent: false, writesPersistentLayers: false, robotsDisallowed: [], robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false }));
    const bundle = createSessionAwareExecutor({
      webAddresses: "not-asked",
      ...requiredExecutorDeps(),
      locale: "ko",
      defaultWorkspaceRoot: tmpdir(),
      sandbox: makeSandboxOptions(tmpdir()),
      router: {
        execute: (input: AttemptInput): AttemptOutput => {
          received.push(input);
          return { assistantText: "ok" };
        },
      },
      config: {},
      logger,
      shellManager: new PersistentShellManager({ workingDir: process.cwd(), logger }),
      permissionGate: new BashPermissionGate({ logger }),
      claimedByChannel: () => false,
      channelConversationLabel: () => "Telegram",
      channelDrawsTables: () => false,
      ownerCommands: [],
      cron: {
        registrar: { addJob: (job) => (jobs.push(job), { ok: true } as const), listJobs: () => [], updateJob: () => ({ ok: false, reason: "not-found" }) as const, holdOneShot: () => () => {}, removeJob: () => ({ ok: true }) as const },
        dryRun: { checkRobots: noRobots, inspect },
      },
      approval: noSurfaceApproval({ request }),
      projectContext: new ProjectContextService({
        blockPrompts: realBlockPrompts(),
        store,
        skillsPrompt: async () => undefined,
        basePrompt: basePromptFixture(),
        logger,
      }),
      basePrompt: { template: basePromptFixture(), locale: "ko" },
    });
    await bundle.execute({
      runId: "run-9",
      sessionId: "sess-1",
      attempt: 1,
      provider: "anthropic",
      model: "claude-x",
      history: [], turn: "hi",
      sessionKey: normalizeStoreSessionKey("project:daily:cli:main"),
      abortSignal: SIGNAL,
      isOwner: true,
      sessionTrust: OWNER,
    });
    const registry = received[0]!.toolRegistry!;
    const schema = (await registry.listTools()).find((t) => t.name === "cron_create")!.inputSchema as {
      properties: Record<string, unknown>;
    };
    expect(Object.keys(schema.properties)).not.toContain("project");

    const out = String(await registry.executeTool("cron_create", { when: "0 9 * * *", prompt: "새 소식 요약" }, SIGNAL));
    expect(out).toContain("✅");
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]).toEqual([
      expect.objectContaining({
        kind: "cron",
        toolName: "cron_create",
        scopes: ["once"],
        cron: expect.objectContaining({ purpose: "skip-dry-run", project: "daily" }),
      }),
      { sessionKey: "project:daily:cli:main", channelType: "cli", runId: "run-9" },
    ]);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ sessionKey: "project:daily:cli:main" });
    expect("registeredFrom" in jobs[0]!).toBe(false);
    // Denied → the check runs (T-079).
    expect(inspect).toHaveBeenCalledTimes(1);
  });
});
