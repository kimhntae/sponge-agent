/**
 * 등록 점검이 도는 동안 일회 예약의 발동을 잡고, 어떻게 끝나든 푼다 — T-2180, design §5 T1~T9.
 * 등록기·점검·사이트 창은 가짜다. 실제 스케줄러와 이은 길은 `test/app/bootstrap/cron-one-shot-hold.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { createCronTools } from "../../../../src/adapters/tools/cron/index.js";
import type { CronDryRunPort, CronDryRunReport } from "../../../../src/contracts/cron/dry-run.js";
import type { CronAddResult, CronRegistrar, CronRegistrationEntry } from "../../../../src/contracts/cron/registrar.js";
import type { ApprovalRequest, ApprovalResult } from "../../../../src/contracts/security/approval.js";
import { noRobots, okDryRunReport } from "../../../helpers/passing-dry-run.js";

const KEY = "project:p1:cli:main";
const JOB = "cron:once";
type ToolName = "cron_create" | "cron_update";

type Over = {
  inspect?: () => Promise<CronDryRunReport>;
  onSite?: (nth: number) => Promise<ApprovalResult>;
  skipCheck?: true;
  noCheck?: true;
  add?: CronAddResult;
  updateFails?: true;
  signal?: AbortSignal;
};

function setup(over: Over = {}) {
  const entry: CronRegistrationEntry = {
    id: JOB, name: "한 번", sessionKey: KEY, prompt: "옛 지시", schedule: { kind: "at", at: "2026-12-23T01:00:00.000Z" }, nextRunAtMs: 0,
  };
  const order: string[] = [];
  let savedId: string | undefined;
  const saved = (id: string) => {
    savedId = id;
    order.push("save");
    queueMicrotask(() => order.push("microtask"));
  };
  let open = 0;
  const holdOneShot = vi.fn((_id: string) => {
    order.push("hold");
    open += 1;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      open -= 1;
      order.push("release");
    };
  });
  const registrar: CronRegistrar = {
    addJob: (job) => {
      saved(job.id);
      return over.add ?? { ok: true };
    },
    updateJob: (id) => {
      saved(id);
      return over.updateFails ? { ok: false, reason: "save-failed" } : { ok: true, entry };
    },
    holdOneShot,
    removeJob: () => ({ ok: true }),
    listJobs: () => [entry],
  };
  let sites = 0;
  const requestApproval = async (request: ApprovalRequest): Promise<ApprovalResult> => {
    if (request.kind === "cron") return over.skipCheck ? "once" : "deny";
    order.push("ask");
    sites += 1;
    return (await over.onSite?.(sites)) ?? "deny";
  };
  const inspect: CronDryRunPort["inspect"] = async () => {
    order.push("check");
    return over.inspect ? over.inspect() : okDryRunReport();
  };
  const registry = new CompositeToolRegistry(
    createCronTools({
      locale: "ko",
      registrar,
      getSessionKey: () => KEY,
      getTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      now: () => new Date("2026-12-23T00:00:00Z"),
      timeZone: "Asia/Seoul",
      requestApproval,
      approveSiteAlways: () => ({ ok: true }),
      ...(over.noCheck ? {} : { dryRun: { inspect, checkRobots: noRobots } }),
    }),
  );
  const call = (tool: ToolName, input?: object) =>
    registry.executeTool(
      tool,
      input ?? (tool === "cron_create" ? { when: "2026-12-23T00:01:00Z", prompt: "제목을 알려 줘" } : { id: JOB, prompt: "제목을 알려 줘" }),
      over.signal ?? new AbortController().signal,
    );
  return { call, order, holdOneShot, open: () => open, savedId: () => savedId };
}

const twoSites = async () =>
  okDryRunReport({
    blockedTools: [{ tool: "browser_open", reasons: ["browser-site"] }],
    approvableSites: ["a.example.com", "b.example.org"].map((site) => ({ site, urls: [`https://${site}/`] })),
  });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe.each<ToolName>(["cron_create", "cron_update"])("%s — 점검 동안 일회 예약을 잡는다 (T-2180)", (tool) => {
  it("T1 저장하자마자, 다른 일이 끼어들기 전에 저장한 예약을 잡는다", async () => {
    const h = setup();
    await h.call(tool);
    expect(h.order.filter((step) => step !== "microtask")).toEqual(["save", "hold", "check", "release"]);
    expect(h.order.indexOf("hold")).toBeLessThan(h.order.indexOf("microtask"));
    expect(h.holdOneShot.mock.calls).toEqual([[h.savedId()]]);
  });

  it("T2 점검이 끝나기 전에는 풀지 않는다", async () => {
    const check = deferred<CronDryRunReport>();
    const h = setup({ inspect: () => check.promise });
    const done = h.call(tool);
    await vi.waitFor(() => expect(h.order).toContain("check"));
    expect(h.open()).toBe(1);
    check.resolve(okDryRunReport());
    await done;
    expect(h.open()).toBe(0);
  });

  it.each<[string, ApprovalResult, number]>([
    ["허용", "persistent", 2],
    ["거절", "deny", 2],
    ["무응답", "unanswered", 1],
  ])("T3 사이트 창에 %s — 마지막 창이 닫힌 뒤에 푼다", async (_label, answer, windows) => {
    const openAtAnswer: number[] = [];
    const h = setup({
      inspect: twoSites,
      onSite: async () => {
        await Promise.resolve();
        openAtAnswer.push(h.open());
        return answer;
      },
    });
    await h.call(tool);
    expect(openAtAnswer).toEqual(Array(windows).fill(1));
    expect(h.order.at(-1)).toBe("release");
    expect(h.open()).toBe(0);
  });

  it.each<[string, Over]>([
    ["점검이", { inspect: async () => { throw new Error("check broke"); } }],
    ["사이트 창이", { inspect: twoSites, onSite: async () => { throw new Error("window broke"); } }],
  ])("T4 %s 던져도 풀리고 등록은 남는다", async (_label, over) => {
    const h = setup(over);
    expect(String(await h.call(tool))).toMatch(/^✅/);
    expect(h.holdOneShot).toHaveBeenCalledTimes(1);
    expect(h.open()).toBe(0);
  });

  it.each<[string, string, Over]>([
    ["점검이 끝나지 않는", "check", { inspect: () => new Promise<never>(() => {}) }],
    ["창이 떠 있는", "ask", { inspect: twoSites, onSite: () => new Promise<never>(() => {}) }],
  ])("T5 %s 중에 run 이 멈추면 그 자리에서 푼다", async (_label, step, over) => {
    const run = new AbortController();
    const h = setup({ ...over, signal: run.signal });
    void h.call(tool).catch(() => {});
    await vi.waitFor(() => expect(h.order).toContain(step));
    expect(h.open()).toBe(1);
    run.abort();
    expect(h.open()).toBe(0);
  });

  it("T6 이미 멈춘 run 이면 남는 잡음이 없다", async () => {
    const h = setup({ signal: AbortSignal.abort() });
    await h.call(tool).catch(() => {});
    expect(h.open()).toBe(0);
  });

  it.each<[string, Over]>([
    ["점검이 없는 조립", { noCheck: true }],
    ["점검 없이 고름", { skipCheck: true }],
  ])("T7 %s 이면 잡지 않는다", async (_label, over) => {
    const h = setup(over);
    await h.call(tool);
    expect(h.order).toContain("save");
    expect(h.holdOneShot).not.toHaveBeenCalled();
  });
});

describe("T8 잡을 것이 있을 때만 잡는다 (T-2180)", () => {
  it("cron_update 로 시각만 바꾸면 점검이 없어 잡지 않는다", async () => {
    const h = setup();
    await h.call("cron_update", { id: JOB, when: "2026-12-23T02:00:00Z" });
    expect(h.order).toContain("save");
    expect(h.holdOneShot).not.toHaveBeenCalled();
  });

  it.each<[ToolName, Over]>([
    ["cron_create", { add: { ok: false, reason: "rejected" } }],
    ["cron_update", { updateFails: true }],
  ])("%s 가 실패로 끝나면 잡지 않는다", async (tool, over) => {
    const h = setup(over);
    await expect(h.call(tool)).rejects.toThrow(/❌/);
    expect(h.holdOneShot).not.toHaveBeenCalled();
  });

  it("T9 cron_create 가 파일에 못 써도 예약은 메모리에서 도니 잡고 푼다", async () => {
    const h = setup({ add: { ok: false, reason: "save-failed" } });
    const out = String(await h.call("cron_create"));
    expect(out).toMatch(/^✅/);
    expect(out).toContain("could not be saved");
    expect(h.order.filter((step) => step !== "microtask")).toEqual(["save", "hold", "check", "release"]);
    expect(h.holdOneShot.mock.calls).toEqual([[h.savedId()]]);
    expect(h.open()).toBe(0);
  });
});
