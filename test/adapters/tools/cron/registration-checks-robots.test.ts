/**
 * 예약 등록의 robots.txt 경고 (T-1472 design §3 D5~D7 · §5 C1~C6) — 사용자 알림·도구 결과 두 갈래에 같은 주소,
 * 모델에게는 "사용자에게 물어라 — 지우려면 cron_delete", 예약은 등록된 채로 남는다.
 */
import { describe, expect, it, vi } from "vitest";
import { createCronTools } from "../../../../src/adapters/tools/cron/index.js";
import { CATALOGS } from "../../../../src/contracts/copy/catalogs.js";
import type { CronDryRunReport } from "../../../../src/contracts/cron/dry-run.js";
import type { CronRegistrar } from "../../../../src/contracts/cron/registrar.js";
import { okDryRunReport, noRobots } from "../../../helpers/passing-dry-run.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";

const createCronToolRegistry = (deps: Parameters<typeof createCronTools>[0]) =>
  new CompositeToolRegistry(createCronTools(deps));

const SIGNAL = new AbortController().signal;
const BLOCKED_URL = "https://fin.land.naver.com/private/list";
const DOWN_URL = "https://down.example/a";

async function register(
  report: CronDryRunReport,
  over: { locale?: "ko" | "en"; skip?: boolean; input?: Record<string, unknown> } = {},
) {
  const addJob = vi.fn<CronRegistrar["addJob"]>(() => ({ ok: true }));
  const removeJob = vi.fn<CronRegistrar["removeJob"]>(() => ({ ok: true }) as const);
  const registrar: CronRegistrar = { addJob, updateJob: () => ({ ok: false, reason: "not-found" }) as const, holdOneShot: () => () => {}, removeJob, listJobs: () => [] };
  const inspect = vi.fn(async () => report);
  const notice = vi.fn();
  const registry = createCronToolRegistry({
    locale: over.locale ?? "ko",
    registrar,
    getSessionKey: () => "project:p1:cron:job-1",
    now: () => new Date("2026-09-06T12:00:00Z"),
    dryRun: { checkRobots: noRobots, inspect },
    getNotice: () => notice,
    ...(over.skip ? { requestApproval: async () => "once" as const } : {}),
  });
  const out = (await registry.executeTool("cron_create", over.input ?? { when: "0 9 * * *", prompt: "매물 확인" }, SIGNAL)) as string;
  const userText = String(notice.mock.calls.find(([kind]) => kind === "cron_dry_run")?.[1] ?? "");
  return { out, userText, addJob, removeJob, inspect };
}

describe("cron_create — robots.txt 경고", () => {
  it("C1 막힌 주소는 사용자 알림과 도구 결과 둘 다에, 모델에게는 물어라·cron_delete, 예약은 등록된 채", async () => {
    const { out, userText, addJob, removeJob } = await register(okDryRunReport({ robotsDisallowed: [BLOCKED_URL] }));
    expect(userText).toContain(BLOCKED_URL);
    expect(userText).toContain("robots.txt");
    expect(out).toContain(BLOCKED_URL);
    expect(out).toContain("cron_delete");
    expect(out).toMatch(/ask whether to keep it/);
    expect(addJob).toHaveBeenCalledTimes(1);
    expect(removeJob).not.toHaveBeenCalled();
  });

  it("C2 확인 못 한 주소도 두 갈래 모두에 '확인하지 못함' 으로", async () => {
    const { out, userText } = await register(okDryRunReport({ robotsUnchecked: [DOWN_URL] }));
    expect(userText).toContain(DOWN_URL);
    expect(userText).toContain("확인하지 못했습니다");
    expect(out).toContain(DOWN_URL);
    expect(out).toContain("could not be read");
  });

  it("C3 둘 다 비면 robots 줄이 없다 — 경고 알림도 없다(회귀)", async () => {
    const { out, userText } = await register(okDryRunReport());
    expect(out).not.toContain("robots.txt");
    expect(userText).toBe("");
  });

  it("C4 D7 '점검 없이 등록' 을 고르면 사전 점검(=robots 확인)을 부르지 않는다", async () => {
    const { inspect, addJob } = await register(okDryRunReport({ robotsDisallowed: [BLOCKED_URL] }), { skip: true });
    expect(inspect).not.toHaveBeenCalled();
    expect(addJob).toHaveBeenCalledTimes(1);
  });

  it("C5 D6 한 번 예약도 사전 점검이 돌고 robots 경고가 나온다", async () => {
    const { inspect, out } = await register(okDryRunReport({ robotsDisallowed: [BLOCKED_URL] }), {
      input: { when: "2026-10-17T09:00:00Z", prompt: "한 번만", recurring: false },
    });
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(out).toContain(BLOCKED_URL);
  });

  it("C6 browser-site 막힘은 그 사유 문구로 — '예약 실행에서 못 쓰는 도구' 가 아니다", async () => {
    const report = okDryRunReport({ blockedTools: [{ tool: "browser_open", reasons: ["browser-site"] }] });
    const ko = await register(report);
    expect(ko.userText).toContain(`browser_open — ${CATALOGS.ko.cronTool.blockReasons["browser-site"]}`);
    expect(ko.userText).not.toContain(CATALOGS.ko.cronTool.blockReasons["scheduled-tool"]);
    const en = await register(report, { locale: "en" });
    expect(en.userText).toContain(`browser_open — ${CATALOGS.en.cronTool.blockReasons["browser-site"]}`);
    expect(CATALOGS.en.cronTool.blockReasons["browser-site"]).not.toBe(CATALOGS.en.cronTool.blockReasons["scheduled-tool"]);
  });
});
