/**
 * PM-33 예약을 저장하는 순간에도 같은 판정 (T-2040 §5 C1~C5, 사용자 2026-12-14). 거부되면 점검 창도, 사전 점검도, 저장도 없다.
 */
import { describe, expect, it, vi } from "vitest";
import type { CronDryRunPort } from "../../../../src/contracts/cron/dry-run.js";
import type { CronJobPatch, CronRegistrar, CronRegistrationEntry } from "../../../../src/contracts/cron/registrar.js";
import type { AuthorizeWebAddresses, WebAddressOutcome, WebAddressRefusal } from "../../../../src/contracts/security/web-grants.js";
import type { ApprovalRequest, ApprovalResult } from "../../../../src/contracts/security/approval.js";
import { createCronTools } from "../../../../src/adapters/tools/cron/index.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { noRobots } from "../../../helpers/passing-dry-run.js";

const KEY = "project:p1:cli:main";
const REFUSALS: WebAddressRefusal[] = ["denied", "denied-before", "unanswered", "unavailable"];

function setup(outcome: WebAddressOutcome) {
  const job: CronRegistrationEntry = {
    id: "cron:news", name: "뉴스", sessionKey: KEY, prompt: "기사를 요약해줘",
    schedule: { kind: "cron", expr: "0 9 * * *" }, nextRunAtMs: Date.parse("2026-12-15T00:00:00Z"), origin: { channelType: "cli", sessionKey: KEY },
  };
  const addJob = vi.fn<CronRegistrar["addJob"]>(() => ({ ok: true }));
  const updateJob = vi.fn((_id: string, _patch: CronJobPatch) => ({ ok: true, entry: job }) as const);
  const registrar: CronRegistrar = { addJob, updateJob, holdOneShot: () => () => {}, removeJob: () => ({ ok: true }), listJobs: () => [job] };
  const window = vi.fn(async (_request: ApprovalRequest): Promise<ApprovalResult> => "once");
  const inspect = vi.fn<CronDryRunPort["inspect"]>(async () => ({
    ok: true, blockedTools: [], unavailableTools: [], readsExternalContent: false, writesPersistentLayers: false, robotsDisallowed: [], robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false,
  }));
  const authorize = vi.fn<AuthorizeWebAddresses>(async () => outcome);
  const registry = new CompositeToolRegistry(
    createCronTools({
      locale: "ko", registrar, getSessionKey: () => KEY, getOrigin: () => ({ channelType: "cli", sessionKey: KEY }),
      now: () => new Date("2026-12-14T12:00:00Z"), getNotice: () => vi.fn(), dryRun: { checkRobots: noRobots, inspect }, requestApproval: window, authorizeAddresses: authorize,
    }),
  );
  const call = (name: string, input: object) => registry.executeTool(name, input, new AbortController().signal);
  return { addJob, updateJob, window, inspect, authorize, call };
}
const create = (message: string) => ({ name: "뉴스", when: "0 9 * * *", prompt: message });
const ALLOW: WebAddressOutcome = { ok: true };

describe("cron_create", () => {
  it.each(REFUSALS)("PM-33 C1·C2 %s 이면 실패하고 점검 창·사전 점검·저장이 모두 0번이다", async (reason) => {
    const t = setup({ ok: false, reason, site: "b.test" });
    await expect(t.call("cron_create", create("http://b.test/news?v=1 을 요약해줘"))).rejects.toThrow(/b\.test/);
    expect([t.addJob, t.window, t.inspect].map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0]);
  });

  it("PM-33 C3 스킴 없는 주소도 예약용으로 묻는다", async () => {
    const t = setup(ALLOW);
    await t.call("cron_create", create("evil.test/x 를 열어 요약해줘"));
    expect(t.authorize).toHaveBeenCalledWith({ toolName: "cron_create", uses: [expect.objectContaining({ site: "evil.test" })], forSchedule: true });
    expect(t.addJob).toHaveBeenCalledOnce();
  });

  it("PM-33 주소가 없으면 묻지 않는다", async () => {
    const t = setup({ ok: false, reason: "denied", site: "x" });
    await t.call("cron_create", create("memory.md 를 정리해줘"));
    expect(t.authorize).not.toHaveBeenCalled();
    expect(t.addJob).toHaveBeenCalledOnce();
  });
});

describe("cron_update", () => {
  it("PM-33 C4 지시문에 주소를 넣고 거부하면 예약은 그대로다", async () => {
    const t = setup({ ok: false, reason: "denied", site: "b.test" });
    await expect(t.call("cron_update", { id: "cron:news", prompt: "http://b.test/ 를 요약해줘" })).rejects.toThrow(/b\.test/);
    expect([t.updateJob, t.window, t.inspect].map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0]);
  });

  it("PM-33 C5 시각만 바꾸면 묻지 않는다", async () => {
    const t = setup({ ok: false, reason: "denied", site: "b.test" });
    await t.call("cron_update", { id: "cron:news", when: "0 10 * * *" });
    expect(t.authorize).not.toHaveBeenCalled();
    expect(t.updateJob).toHaveBeenCalledOnce();
  });
});
