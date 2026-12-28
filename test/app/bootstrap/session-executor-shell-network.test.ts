/**
 * 조립이 셸 백엔드를 경계에 건네는가 (T-1162 단계 B, T-1178).
 *
 * 예약 실행 셸의 네트워크는 "좁힌 읽기를 잰 백엔드에서만" 열린다(`shellHasNetwork`) — macOS Seatbelt 과 Linux bubblewrap 둘 다
 * 쟀다. 그 백엔드는 조립(`session-executor`)이 커널 감지 결과에서 해석기로 넘긴다. "네트워크 없음" 안내(cron 도구의 고정 줄,
 * 예약 대화 줄의 문장)는 T-1178 에서 거뒀다. 도구를 직접 부르지 않고 조립을 거쳐 보아야 배선 누락이 잡힌다.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createSessionAwareExecutor } from "../../../src/app/bootstrap/session-executor.js";
import { ProjectContextService } from "../../../src/app/projects/project-context-service.js";
import { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import { ALL_CHANNEL_DESCRIPTORS } from "../../../src/adapters/channels/descriptors.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import type { SandboxAvailability } from "../../../src/contracts/security/sandbox.js";
import { claimedByAnyChannel } from "../../../src/core/routing/channel-ownership.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { ProjectStore } from "../../../src/platform/projects/store.js";
import { basePromptFixture } from "../../helpers/base-prompt-fixture.js";
import { passingDryRun } from "../../helpers/passing-dry-run.js";
import { realBlockPrompts } from "../../helpers/prompt-templates.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { passThroughSpawner } from "../../helpers/fake-kernel.js";
import { makeSandboxOptions } from "../../helpers/sandbox-options.js";
import { requiredExecutorDeps } from "../../helpers/session-executor-deps.js";

type ExecutorOpts = Parameters<typeof createSessionAwareExecutor>[0];

const MACOS: SandboxAvailability = { kind: "available", backend: "macos-seatbelt" };
const LINUX: SandboxAvailability = {
  kind: "available",
  backend: "linux-bwrap",
  tools: { bwrap: "/usr/bin/bwrap", slirp4netns: "/usr/bin/slirp4netns" },
};
const UNAVAILABLE: SandboxAvailability = { kind: "unavailable", reason: 'no sandbox backend for platform "test"' };
const OWNER = { reach: "owner-only", trust: "live-owner" } as const;
const SCHEDULED = { reach: "owner-only", trust: "deferred-owner" } as const;

function makeBundle(availability: SandboxAvailability, extra: Partial<ExecutorOpts> = {}) {
  const logger = new InMemoryStructuredLogger();
  const received: AttemptInput[] = [];
  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps(),
    locale: "ko",
    defaultWorkspaceRoot: tmpdir(),
    sandbox: makeSandboxOptions(tmpdir(), { availability }),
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
    ...extra,
    claimedByChannel: (sessionKey: string) => claimedByAnyChannel(ALL_CHANNEL_DESCRIPTORS, sessionKey),
    channelConversationLabel: () => "Telegram",
    channelDrawsTables: () => false,
    ownerCommands: [],
  });
  return { bundle, received };
}

function input(overrides: Partial<AttemptInput>): AttemptInput {
  return {
    runId: "run-1",
    sessionId: "sess-1",
    attempt: 1,
    provider: "anthropic",
    model: "claude-x",
    history: [], turn: "hi",
    sessionKey: normalizeStoreSessionKey("project:main:cli"),
    abortSignal: new AbortController().signal,
    ...overrides,
  };
}

const cronInput = (): AttemptInput =>
  input({ sessionKey: normalizeStoreSessionKey("project:main:cron:job-1"), isOwner: true, sessionTrust: SCHEDULED });
const ownerInput = (): AttemptInput =>
  input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: OWNER });

describe("조립 — 리눅스 셸 격리의 보조 폴더 (T-2367)", () => {
  it.each([["소유자", ownerInput], ["예약 실행", cronInput]] as const)("PM-35 X1 %s 셸은 봉인하는 데이터 폴더의 자리를 받는다", async (_label, makeInput) => {
    const spawner = passThroughSpawner();
    const base = mkdtempSync(path.join(tmpdir(), "sponge-launch-files-"));
    const logger = new InMemoryStructuredLogger();
    const shellManager = new PersistentShellManager({ workingDir: base, logger, spawnSandboxed: spawner });
    try {
      const { bundle, received } = makeBundle(LINUX, { shellManager, defaultWorkspaceRoot: base, sandbox: makeSandboxOptions(base, { availability: LINUX }) });
      await bundle.execute(makeInput());
      await received[0]!.toolRegistry!.executeTool("bash", { command: "echo hi" }, new AbortController().signal);
      const expected = dataLayout(path.join(base, ".sponge")).sandboxFilesDir;
      expect(spawner.calls.map((call) => (call.kernel.backend === "linux-bwrap" ? call.kernel.launchFilesDir : "seatbelt"))).toEqual([expected]);
      expect(received[0]!.kernel).toMatchObject({ backend: "linux-bwrap", launchFilesDir: expected });
    } finally {
      await shellManager.disposeAll();
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("조립 — 셸 백엔드가 예약 실행 셸의 네트워크를 정한다 (T-1162)", () => {
  it("PM-25 S1 macOS 백엔드의 예약 실행 세션은 셸 스펙의 네트워크가 열려 있다", async () => {
    const { bundle, received } = makeBundle(MACOS);
    await bundle.execute(cronInput());
    expect(received[0]!.sandbox!.denyOutboundNetwork).toBe(false);
  });

  it("PM-25 S2 Linux 백엔드의 예약 실행 세션도 셸 스펙의 네트워크가 열려 있다 (T-1178)", async () => {
    const { bundle, received } = makeBundle(LINUX);
    await bundle.execute(cronInput());
    expect(received[0]!.sandbox!.denyOutboundNetwork).toBe(false);
  });

  it("S3 커널이 없으면 예약 실행 세션에 셸이 없다 (회귀) — 네트워크 판정이 셸을 만들어 내지 않는다", async () => {
    const { bundle, received } = makeBundle(UNAVAILABLE);
    await bundle.execute(cronInput());
    const names = (await received[0]!.toolRegistry!.listTools()).map((tool) => tool.name);
    expect(names).not.toContain("bash");
    expect(received[0]!.sandbox!.denyOutboundNetwork).toBe(true);
  });

  it("S4 소유자 세션은 두 백엔드 모두 열려 있다 (회귀)", async () => {
    for (const availability of [MACOS, LINUX]) {
      const { bundle, received } = makeBundle(availability);
      await bundle.execute(ownerInput());
      expect(received[0]!.sandbox!.denyOutboundNetwork, availability.kind === "available" ? availability.backend : "").toBe(false);
    }
  });

  it("S5 조립된 cron_create 의 결과 — 두 백엔드 모두 등록 줄 하나뿐이다 (T-1178: 고정 안내 없음)", async () => {
    const registrar = {
      addJob: () => ({ ok: true }) as const,
      listJobs: () => [],
      updateJob: () => ({ ok: false, reason: "not-found" }) as const,
      holdOneShot: () => () => {},
      removeJob: () => ({ ok: true }) as const,
    };
    const create = async (availability: SandboxAvailability): Promise<string> => {
      const { bundle, received } = makeBundle(availability, { cron: { registrar, dryRun: passingDryRun() } });
      await bundle.execute(ownerInput());
      return String(
        await received[0]!.toolRegistry!.executeTool(
          "cron_create",
          { when: "0 9 * * *", prompt: "brief" },
          new AbortController().signal,
        ),
      );
    };
    for (const availability of [MACOS, LINUX]) {
      const out = await create(availability);
      expect(out).toMatch(/^✅ Scheduled/);
      expect(out.split("\n"), availability.kind === "available" ? availability.backend : "").toHaveLength(1);
    }
  });

  it("S6 예약 실행 대화 줄 — 두 백엔드 모두 예약 줄 그대로다 (T-1178: 네트워크 없음 문장 없음)", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "sponge-shell-network-line-"));
    try {
      const store = new ProjectStore({ dataDir });
      store.createProject({ name: "stocks", tone: "concise and natural." });
      const basePrompt = basePromptFixture();
      const lineOn = async (availability: SandboxAvailability): Promise<string> => {
        const projectContext = new ProjectContextService({
          blockPrompts: realBlockPrompts(),
          store,
          skillsPrompt: async () => undefined,
          basePrompt,
          logger: new InMemoryStructuredLogger(),
        });
        const { bundle, received } = makeBundle(availability, { projectContext, basePrompt: { template: basePrompt, locale: "ko" } });
        await bundle.execute(
          input({ sessionKey: normalizeStoreSessionKey("project:stocks:cron:abc"), isOwner: true, sessionTrust: SCHEDULED }),
        );
        const variable = received[0]!.systemContext?.variable ?? "";
        return variable.split("\n").find((line) => line.startsWith("대화: ")) ?? "";
      };
      const mac = await lineOn(MACOS);
      expect(mac).toBe(basePrompt.conversation.scheduled);
      const linux = await lineOn(LINUX);
      expect(linux).toBe(basePrompt.conversation.scheduled);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
