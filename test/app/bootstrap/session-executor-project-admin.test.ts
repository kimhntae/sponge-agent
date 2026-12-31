/**
 * T-818 — 세션 실행기가 프로젝트 도구를 묶는 방식(design §5 위험 7).
 * 승인 창은 그 세션·채널·runId 로 승인 포트에 가고, 서비스는 호출 때 읽으며, 실행 도중 세션 키는 바뀌지 않는다.
 * 실제 조립(`createSessionAwareExecutor`)을 쓴다.
 */
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionAwareExecutor } from "../../../src/app/bootstrap/session-executor.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import type { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import type { OwnerCommandAdmin } from "../../../src/contracts/commands/owner-commands.js";
import type { InputTrust } from "../../../src/contracts/projects/context.js";
import type { ApprovalAnswer, ApprovalPort, ApprovalRequest } from "../../../src/contracts/security/approval.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { describeSessionKey } from "../../../src/core/routing/session-key-view.js";
import { readableManifest } from "../../helpers/sandbox-options.js";
import { noSurfaceApproval, requiredExecutorDeps } from "../../helpers/session-executor-deps.js";

const signal = () => new AbortController().signal;
const tick = () => new Promise((r) => setTimeout(r, 0));
const KEY_A = "project:alpha:cli:main";
const KEY_B = "project:beta:cli:main";

let base: string;
beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), "sponge-project-admin-exec-"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function fakeService() {
  return {
    listProjectsInSession: vi.fn((_caller: unknown, _key: string) => ({ ok: true as const, projects: ["alpha"], current: "alpha", summaries: [], text: "" })),
    createProjectDetached: vi.fn((_c: unknown, seed: { name: string }) => ({ ok: true as const, created: seed.name, text: "" })),
    deleteProjectInSession: vi.fn(),
  };
}

function harness(opts: { service: () => OwnerCommandAdmin | undefined; answer?: ApprovalAnswer }) {
  const logger = new InMemoryStructuredLogger();
  const pending: Array<(out: AttemptOutput) => void> = [];
  const request = vi.fn(async (_req: ApprovalRequest, _ctx: unknown) => opts.answer ?? ("once" as const));
  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps(),
    locale: "ko",
    defaultWorkspaceRoot: base,
    sandbox: {
      availability: { kind: "available", backend: "macos-seatbelt" },
      config: { denyRead: [] },
      projects: { projectDir: () => base, loadManifest: () => readableManifest() },
      homeDir: base,
      spongeDataDir: path.join(base, ".sponge"),
      gatewayPort: 39217,
      mcpPort: 39218,
      guideDir: null,
      bundledSkillsDir: null,
      developerCacheFile: null,
      tempCodeCacheNames: [],
    },
    router: { execute: () => new Promise<AttemptOutput>((resolve) => pending.push(resolve)) },
    config: {},
    logger,
    shellManager: { getOrCreate: () => undefined, consumeBoundaryRestart: () => false, consumeWithdrawnRestart: () => false, consumeEndedRestart: () => false, consumeClosedRestart: () => false, runOnce: async () => ({ stdout: "", stderr: "", exitCode: 0, cwd: base }) } as unknown as PersistentShellManager,
    permissionGate: new BashPermissionGate({ logger }),
    claimedByChannel: () => false,
    channelConversationLabel: () => "Telegram",
    channelDrawsTables: () => false,
    ownerCommands: [],
    approval: noSurfaceApproval({ request } as ApprovalPort),
    projectAdmin: { service: opts.service },
  });
  return { bundle, pending, request };
}

function runInput(sessionKey: string, trust: InputTrust, runId: string): AttemptInput {
  return {
    runId,
    sessionId: "s",
    attempt: 1,
    provider: "claudecode",
    model: "cc-x",
    history: [], turn: "m",
    sessionKey: normalizeStoreSessionKey(sessionKey),
    abortSignal: new AbortController().signal,
    sessionTrust: { reach: trust === "third-party" ? "third-party" : "owner-only", trust },
    ...(trust === "live-owner" ? { isOwner: true } : {}),
  };
}

async function callTool(h: ReturnType<typeof harness>, key: string, runId: string, tool: string, input: unknown) {
  const run = h.bundle.execute(runInput(key, "live-owner", runId));
  await tick();
  const ctx = h.bundle.getSessionToolContext(normalizeStoreSessionKey(key), signal());
  try {
    return await ctx.registry.executeTool(tool, input, signal());
  } finally {
    // The run ends whether the tool returned or threw, so a failed call leaves no run behind.
    h.pending.shift()!({ assistantText: "ok" } as AttemptOutput);
    await run;
  }
}

describe("session executor — 프로젝트 도구 묶기 (T-818)", () => {
  it("세션 A 의 project_create 승인 창은 A 의 세션 키·채널·runId 로 승인 포트에 간다 — 세션 B 는 B 로", async () => {
    const service = fakeService();
    const h = harness({ service: () => service as unknown as OwnerCommandAdmin });
    await callTool(h, KEY_A, "run-a", "project_create", { name: "stocks" });
    await callTool(h, KEY_B, "run-b", "project_create", { name: "other" });
    expect(h.request).toHaveBeenCalledTimes(2);
    expect(h.request.mock.calls[0]![0]).toMatchObject({ kind: "project", scopes: ["once"] });
    expect(h.request.mock.calls[0]![1]).toEqual({ sessionKey: KEY_A, channelType: "cli", runId: "run-a" });
    expect(h.request.mock.calls[1]![1]).toEqual({ sessionKey: KEY_B, channelType: "cli", runId: "run-b" });
    expect(service.createProjectDetached).toHaveBeenCalledTimes(2);
  });

  it("서비스 게터가 undefined 면 고정 문장으로 실패한다(T-1255 — 던진다), 승인 창은 없다", async () => {
    const h = harness({ service: () => undefined });
    await expect(callTool(h, KEY_A, "run-a", "project_create", { name: "stocks" })).rejects.toThrow(
      new Error(MODEL_COPY.results.projectAdmin.serviceMissing),
    );
    expect(h.request).not.toHaveBeenCalled();
  });

  it("서비스는 호출 때 읽는다 — 조립 뒤에 채워진 서비스가 쓰인다", async () => {
    let current: OwnerCommandAdmin | undefined;
    const h = harness({ service: () => current });
    const service = fakeService();
    current = service as unknown as OwnerCommandAdmin;
    await callTool(h, KEY_A, "run-a", "project_list", {});
    expect(service.listProjectsInSession).toHaveBeenCalledOnce();
  });

  it("만들기 뒤에도 실행의 세션 키는 그대로다 — 다음 도구 문맥도 같은 프로젝트", async () => {
    const service = fakeService();
    const h = harness({ service: () => service as unknown as OwnerCommandAdmin });
    const key = normalizeStoreSessionKey(KEY_A);
    const before = describeSessionKey(key).projectId;
    await callTool(h, KEY_A, "run-a", "project_create", { name: "stocks" });
    expect(service.listProjectsInSession).not.toHaveBeenCalled();
    await callTool(h, KEY_A, "run-a2", "project_list", {});
    expect(service.listProjectsInSession.mock.calls[0]![1]).toBe(key);
    expect(describeSessionKey(key).projectId).toBe(before);
  });
});
