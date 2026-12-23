/**
 * 실제 cron 도구와 실제 스케줄러를 등록기로 이어, 등록 점검이 끝난 뒤에 일회 예약이 발동하는지 본다 — T-2180, spec PM-30, design §5 I1~I5.
 * 가짜는 점검·승인 창·모델 자리(`submit`)뿐이다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompositeToolRegistry } from "../../../src/adapters/tools/composite.js";
import { createCronTools } from "../../../src/adapters/tools/cron/index.js";
import { createCronRegistrar } from "../../../src/app/bootstrap/cron.js";
import type { ApprovalRequest, ApprovalResult } from "../../../src/contracts/security/approval.js";
import { cronRetryRig, dailyJob, ORIGIN } from "../../helpers/cron-network-retry.js";
import { noRobots, okDryRunReport } from "../../helpers/passing-dry-run.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const SEC = 1_000;
const MIN = 60 * SEC;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let dataDir: string;
const rigs: Array<ReturnType<typeof cronRetryRig>> = [];
function boot() {
  const r = cronRetryRig(dataDir);
  rigs.push(r);
  r.scheduler.start([]);
  r.attach();
  return r;
}

type Over = { checkMs?: number; answerMs?: number; answer?: ApprovalResult; asks?: boolean };
function wire({ checkMs = 40 * SEC, answerMs = 0, answer = "deny", asks = true }: Over) {
  const r = boot();
  /** 일어난 순서 — 영구 승인 저장과 발동. */
  const order: string[] = [];
  r.submit.mockImplementation((params) => {
    order.push("fire");
    params.onAccepted?.();
  });
  const run = new AbortController();
  const tools = new CompositeToolRegistry(
    createCronTools({
      locale: "ko",
      registrar: createCronRegistrar(r.scheduler),
      getSessionKey: () => ORIGIN.sessionKey,
      getOrigin: () => ORIGIN,
      getTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      dryRun: {
        inspect: async () => {
          await sleep(checkMs);
          return asks
            ? okDryRunReport({
                blockedTools: [{ tool: "browser_open", reasons: ["browser-site"] }],
                approvableSites: [{ site: "www.example.com", urls: ["https://www.example.com/"] }],
              })
            : okDryRunReport();
        },
        checkRobots: noRobots,
      },
      requestApproval: async (request: ApprovalRequest): Promise<ApprovalResult> => {
        if (request.kind !== "browser") return "deny";
        await sleep(answerMs);
        return answer;
      },
      approveSiteAlways: () => {
        order.push("approve");
        return { ok: true };
      },
    }),
  );
  let settled = false;
  const call = (tool: string, input: object) => {
    void tools.executeTool(tool, input, run.signal).then(
      () => (settled = true),
      () => (settled = true),
    );
  };
  return { ...r, order, run, call, settled: () => settled };
}
const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 23, 9, 0, 0));
  dataDir = makeTempDir("sponge-cron-hold-wire-");
});
afterEach(() => {
  for (const r of rigs.splice(0)) r.scheduler.stop();
  vi.useRealTimers();
  cleanupDir(dataDir);
});

describe("등록 점검이 끝난 뒤 발동하는 일회 예약 (T-2180)", () => {
  it("PM-30 I1 시각이 지난 뒤 영구 허용하면 승인이 저장된 다음에 한 번 돈다", async () => {
    const h = wire({ answerMs: 50 * SEC, answer: "persistent" });
    h.call("cron_create", { when: inMs(MIN), prompt: "제목을 알려 줘" });
    await pass(90 * SEC - 1);
    expect(h.order).toEqual([]);
    await pass(SEC);
    expect(h.order).toEqual(["approve", "fire"]);
    await h.complete();
    await pass(60 * MIN);
    expect(h.order).toEqual(["approve", "fire"]);
  });

  it.each<[string, ApprovalResult, number]>([
    ["아니요", "deny", 50 * SEC],
    ["무응답", "unanswered", 120 * SEC],
  ])("PM-30 I2 %s 이면 승인 없이, 창이 닫힌 뒤 한 번 돈다", async (_label, answer, answerMs) => {
    const h = wire({ answerMs, answer });
    h.call("cron_create", { when: inMs(MIN), prompt: "제목을 알려 줘" });
    await pass(40 * SEC + answerMs - 1);
    expect(h.order).toEqual([]);
    await pass(SEC);
    expect(h.order).toEqual(["fire"]);
  });

  it("I3 곧 돌 예약의 지시를 고치면 점검이 끝난 뒤 새 지시로 돈다", async () => {
    const h = wire({ checkMs: MIN, asks: false });
    h.scheduler.addJob(dailyJob({ id: "cron:once", schedule: { kind: "at", at: inMs(SEC) }, message: "옛 지시" }));
    h.call("cron_update", { id: "cron:once", prompt: "새 지시" });
    await pass(MIN - 1);
    expect(h.order).toEqual([]);
    await pass(SEC);
    expect(h.order).toEqual(["fire"]);
    expect(h.submit.mock.calls[0]![0].message).toBe("새 지시");
  });

  it("I4 반복 예약은 점검 중에도 제시각마다 돈다", async () => {
    const h = wire({ checkMs: 2 * MIN, asks: false });
    // 도구는 5분보다 잦은 반복을 받지 않으므로 지금부터 1분 뒤가 첫 회차인 5분 간격을 쓴다.
    vi.setSystemTime(new Date(2026, 11, 23, 9, 4, 0));
    h.call("cron_create", { when: "*/5 * * * *", prompt: "제목을 알려 줘" });
    await pass(MIN + SEC);
    expect(h.order).toEqual(["fire"]);
    expect(h.settled()).toBe(false);
  });

  it("I5 점검이 끝나지 않은 채 종료돼도 다시 켜면 한 번 돈다", async () => {
    const h = wire({ checkMs: 60 * MIN });
    h.call("cron_create", { when: inMs(MIN), prompt: "제목을 알려 줘" });
    await pass(2 * MIN);
    h.scheduler.stop();
    h.run.abort();
    await pass(MIN);
    expect(h.order).toEqual([]);
    const again = boot();
    await pass(SEC);
    expect(again.submit).toHaveBeenCalledTimes(1);
    await again.complete();
    await pass(30 * MIN);
    expect(again.submit).toHaveBeenCalledTimes(1);
    expect(again.ownerNotices).toEqual([]);
  });
});
