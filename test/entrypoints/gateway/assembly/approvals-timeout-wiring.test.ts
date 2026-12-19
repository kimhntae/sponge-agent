/**
 * T-298 — 조립된 승인 라우터의 마감이 두 창구(Gateway·Telegram)에 같은 signal 로 닿는다.
 * 창구가 signal 을 받지 못하면 시간 초과 뒤에도 CLI 창·텔레그램 버튼이 남는다.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { assembleApprovals } from "../../../../src/entrypoints/gateway/assembly/approvals.js";
import { createLateBound } from "../../../../src/entrypoints/gateway/assembly/late-bound.js";
import { APPROVAL_TIMEOUT_MS, type ApprovalRequest } from "../../../../src/contracts/security/approval.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { makeSharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";

const request: ApprovalRequest = {
  kind: "bash",
  toolName: "bash",
  mode: "write",
  accesses: [],
  command: "rm -rf /outside/x",
  scopes: ["once"],
};

function assemble(options: { gateway?: unknown; telegram?: unknown }) {
  const gatewayCell = createLateBound<unknown>();
  if (options.gateway) gatewayCell.set(options.gateway);
  const approvals = assembleApprovals(
    {
      logger: new InMemoryStructuredLogger(),
      gatewayWorkingDir: "/tmp",
      projectStore: {} as never,
      webGrantStore: {} as never,
      channels: { get: (name: string) => (name === "telegram" ? options.telegram : undefined) } as never,
    },
    { gateway: gatewayCell as never, sessionExecutor: createLateBound() as never },
  );
  return approvals.approvalRouter;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("assembleApprovals — 마감 signal 배선 (T-298)", () => {
  it("A1 T-298 조립된 라우터의 마감이 Gateway 창구(pushApprovalToRun 5번째 인자)를 끊는다", async () => {
    vi.useFakeTimers();
    const pushApprovalToRun = vi.fn((..._args: unknown[]) => new Promise(() => {}));
    const router = assemble({ gateway: { pushApprovalToRun } });

    const answer = router.request(request, { sessionKey: "project:p1:cli:main", channelType: "cli", runId: "r1" });
    expect(pushApprovalToRun).toHaveBeenCalledTimes(1);
    const signal = pushApprovalToRun.mock.calls[0]?.[4];
    expect(signal).toBeInstanceOf(AbortSignal);
    expect((signal as AbortSignal).aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS);
    await expect(answer).resolves.toBe("unanswered");
    expect((signal as AbortSignal).aborted).toBe(true);
  });

  it("A2 T-298 텔레그램 창구(requestApprovalForSession 셋째 인자)에도 같은 마감 signal", async () => {
    vi.useFakeTimers();
    const requestApprovalForSession = vi.fn((..._args: unknown[]) => new Promise(() => {}));
    const router = assemble({ telegram: { requestApprovalForSession } });

    const answer = router.request(request, { sessionKey: "telegram:558", channelType: "telegram", runId: "r1" });
    expect(requestApprovalForSession).toHaveBeenCalledTimes(1);
    const signal = requestApprovalForSession.mock.calls[0]?.[2];
    expect(signal).toBeInstanceOf(AbortSignal);

    await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS);
    await expect(answer).resolves.toBe("unanswered");
    expect((signal as AbortSignal).aborted).toBe(true);
  });
});

describe.runIf(process.platform === "darwin")("assembleApprovals — bash 시간 초과 배선 (T-1278, macOS seatbelt)", () => {
  it("A3 T-1278 조립된 shellManager 가 주입된 wakeSignal 로 명령 시간 초과를 잰다", async () => {
    const timeouts: number[] = [];
    const wakeSignal = {
      awakeTimeout: (ms: number) => {
        timeouts.push(ms);
        return () => undefined;
      },
    };
    const f = makeSharedZoneFixture();
    try {
      const { shellManager } = assembleApprovals(
        {
          logger: new InMemoryStructuredLogger(),
          gatewayWorkingDir: "/tmp",
          projectStore: {} as never,
      webGrantStore: {} as never,
          channels: { get: () => undefined } as never,
          wakeSignal: wakeSignal as never,
        },
        { gateway: createLateBound() as never, sessionExecutor: createLateBound() as never },
      );
      const kernel = { backend: "macos-seatbelt" as const, spec: f.boundary({ trust: "live-owner" }).spec };
      await shellManager.runOnce(kernel, "true", { cwd: f.projectDir, timeoutMs: 4_321, signal: new AbortController().signal });
      expect(timeouts).toEqual([4_321]);
      await shellManager.disposeAll();
    } finally {
      f.cleanup();
    }
  });
});
