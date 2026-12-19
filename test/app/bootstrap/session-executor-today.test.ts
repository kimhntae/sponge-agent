// T-2019 — 실행 경로가 시도마다 시각을 한 번 읽어 프로젝트 문맥 조립과 날짜 줄에 함께 건넨다
// (run 20261214_turn-local-date §5 TD-06~09). 예약 실행은 제출한 쪽이 시각을 정한다 (T-2027, run 20261214_cron-local-date §5 CD-02~04).
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { createSessionAwareExecutor } from "../../../src/app/bootstrap/session-executor.js";
import { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import { localDayKey } from "../../../src/core/projects/daily-log.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { basePromptFixture } from "../../helpers/base-prompt-fixture.js";
import { makeSandboxOptions } from "../../helpers/sandbox-options.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { noSurfaceApproval, requiredExecutorDeps } from "../../helpers/session-executor-deps.js";
import type { ApprovalPort } from "../../../src/contracts/security/approval.js";

const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const DEFERRED: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };
const KEY = normalizeStoreSessionKey("project:daily:cli:main");
const DAY_MS = 24 * 60 * 60 * 1000;

/** `timeZone` 을 넘기지 않는다 — 프로세스의 시간대를 쓰는 실제 조립과 같다. */
function setup(nowMs: () => number) {
  const assembledAt: Array<Date | undefined> = [];
  const variables: string[] = [];
  const logger = new InMemoryStructuredLogger();
  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps(),
    locale: "ko",
    defaultWorkspaceRoot: tmpdir(),
    sandbox: makeSandboxOptions(tmpdir()),
    router: {
      execute: (input: AttemptInput): AttemptOutput => {
        variables.push(input.systemContext?.variable ?? "");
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
    approval: noSurfaceApproval({ request: vi.fn() } as unknown as ApprovalPort),
    projectContext: {
      assembleWithParts: async (params: { now?: Date }) => {
        assembledAt.push(params.now);
        return { context: { stable: "s" } };
      },
      guideOffered: () => false,
    },
    basePrompt: { template: basePromptFixture(), locale: "ko" },
    nowMs,
  });
  const run = (over: Partial<AttemptInput> = {}) =>
    bundle.execute({
      runId: "run-1",
      sessionId: "sess-1",
      sessionKey: KEY,
      attempt: 1,
      provider: "anthropic",
      model: "claude-x",
      history: [],
      turn: "hi",
      abortSignal: new AbortController().signal,
      isOwner: true,
      sessionTrust: OWNER,
      ...over,
    });
  const days = () => variables.map((text) => [...text.matchAll(/FIXTURE_TODAY (\S+)/g)].map((m) => m[1]));
  return { run, assembledAt, days };
}

describe("session executor — 오늘 날짜 줄 (T-2019)", () => {
  it("TD-06 시계가 읽을 때마다 하루씩 뛰어도 조립의 오늘과 날짜 줄의 오늘이 같다", async () => {
    let at = new Date(2026, 11, 13, 12).getTime() - DAY_MS;
    const t = setup(() => (at += DAY_MS));
    await t.run();
    const now = t.assembledAt[0];
    expect(now).toBeInstanceOf(Date);
    expect(t.days()).toEqual([[localDayKey(now!)]]);
  });

  it.each([
    ["자정 직후", new Date(2026, 11, 14, 0, 0, 1), "2026-12-14"],
    ["자정 직전", new Date(2026, 11, 13, 23, 59, 59), "2026-12-13"],
  ])("TD-07 시간대를 생략하면 기계의 현지 날짜다 — %s", async (_label, at, day) => {
    const t = setup(() => at.getTime());
    await t.run();
    expect(t.days()).toEqual([[day]]);
  });

  it("TD-08·CD-04 제출한 쪽이 시각을 정하지 않으면 소유자·제3자·예약 신뢰 모두 시도 시각의 날짜가 한 번 실린다 (T-2019, 예약은 T-2027)", async () => {
    const t = setup(() => new Date(2026, 11, 14, 12).getTime());
    await t.run();
    await t.run({ isOwner: false, sessionTrust: THIRD, runId: "run-2" });
    await t.run({ isOwner: false, sessionTrust: DEFERRED, runId: "run-3" });
    expect(t.days()).toEqual([["2026-12-14"], ["2026-12-14"], ["2026-12-14"]]);
  });

  it("TD-09 자정을 넘긴 다음 시도와 사흘 뒤의 대화는 새 날짜만 싣는다", async () => {
    let at = new Date(2026, 11, 13, 23, 59, 59);
    const t = setup(() => at.getTime());
    await t.run();
    at = new Date(2026, 11, 14, 0, 0, 1);
    await t.run({ attempt: 2, model: "claude-y" });
    at = new Date(2026, 11, 17, 9);
    await t.run({ runId: "run-2" });
    expect(t.days()).toEqual([["2026-12-13"], ["2026-12-14"], ["2026-12-17"]]);
  });

  it("CD-02 예약이 자정 직전에 시작했으면 자정을 넘긴 두 시도 모두 시작한 날을 쓰고, 조립의 시각도 같다 (T-2027)", async () => {
    const startedAt = new Date(2026, 11, 13, 23, 59, 59).getTime();
    const t = setup(() => new Date(2026, 11, 14, 0, 0, 1).getTime());
    const cron = { isOwner: false, sessionTrust: DEFERRED, runDate: { atMs: startedAt } };
    await t.run(cron);
    await t.run({ ...cron, attempt: 2, model: "claude-y" });
    expect(t.days()).toEqual([["2026-12-13"], ["2026-12-13"]]);
    expect(t.assembledAt.map((at) => at?.getTime())).toEqual([startedAt, startedAt]);
  });

  it("CD-03 날짜가 이미 메시지에 있으면 줄을 싣지 않고, 조립은 시도 시각을 받는다 (T-2027)", async () => {
    const now = new Date(2026, 11, 14, 12).getTime();
    const t = setup(() => now);
    await t.run({ isOwner: false, sessionTrust: DEFERRED, runDate: "in-message" });
    expect(t.days()).toEqual([[]]);
    expect(t.assembledAt.map((at) => at?.getTime())).toEqual([now]);
  });
});
