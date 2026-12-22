/**
 * 사전 점검이 알리는 "영구 승인만 없는 사이트"와 승인한 주소의 robots 확인 — T-2162, design §5 B1~B9.
 * 점검은 알리기만 한다: 묻지도, 그 사이트에 요청을 보내지도 않는다.
 */
import { describe, expect, it } from "vitest";
import { createCronDryRun, MAX_ROBOTS_CHECKS } from "../../../src/app/cron/dry-run.js";
import type { AttemptExecutor } from "../../../src/contracts/execution.js";
import type { CronDryRunReport, RobotsCheck, RobotsVerdict } from "../../../src/contracts/cron/dry-run.js";
import type { ToolDenial } from "../../../src/contracts/tools/registry.js";
import { checkBrowserUrl } from "../../../src/core/security/browser-url.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const NOT_PERSISTENT: ToolDenial = { layer: "browser-access", rule: "scheduled-not-persistent" };
const LOGGED_IN: ToolDenial = { layer: "browser-access", rule: "scheduled-logged-in" };
const INNER: ToolDenial = { layer: "browser-access" };

type Call = { readonly url: string; readonly denied?: ToolDenial };

function scripted(calls: readonly Call[]): AttemptExecutor {
  return async (input) => {
    calls.forEach(({ url, denied }, i) => {
      const id = `t${String(i)}`;
      input.onToolCall?.(id, "browser_open", { url });
      if (denied) input.onToolDenied?.({ id, name: "browser_open", input: { url } }, denied);
      input.onToolResult?.(id, "x" as never, false);
    });
    return { assistantText: "done" } as never;
  };
}

function make(calls: readonly Call[], verdict: (url: string) => RobotsVerdict = () => "allowed") {
  const asked: string[] = [];
  const robots: RobotsCheck = async (url) => {
    asked.push(url);
    return verdict(url);
  };
  const logger = new InMemoryStructuredLogger();
  const port = createCronDryRun({
    robots,
    executor: () => scripted(calls),
    resolveModel: () => ({ provider: "anthropic", model: "claude-sonnet-5" }),
    logger,
  });
  const inspect = async (): Promise<Extract<CronDryRunReport, { ok: true }>> => {
    const report = await port.inspect({ prompt: "매물 확인", sessionKey: "project:daily:cli" });
    if (!report.ok) throw new Error(`expected ok report, got ${report.reason}`);
    return report;
  };
  return { port, inspect, asked, logger };
}

describe("사전 점검 — 영구 승인하면 열릴 사이트 (PM-30, T-2162)", () => {
  it("PM-30 B1 사이트마다 한 줄, 나온 순서대로, 주소는 중복 없이", async () => {
    const report = await make([
      { url: "https://b.example/1", denied: NOT_PERSISTENT },
      { url: "https://a.example/1", denied: NOT_PERSISTENT },
      { url: "https://b.example/2", denied: NOT_PERSISTENT },
      { url: "https://b.example/1", denied: NOT_PERSISTENT },
    ]).inspect();
    expect(report.approvableSites).toEqual([
      { site: "b.example", urls: ["https://b.example/1", "https://b.example/2"] },
      { site: "a.example", urls: ["https://a.example/1"] },
    ]);
    expect(report.otherSiteBlocked).toBe(false);
  });

  it("PM-30 B2 막힌 것이 없으면 빈 배열과 false — 칸이 빠지지 않는다", async () => {
    const report = await make([{ url: "https://a.example/" }]).inspect();
    expect(report.approvableSites).toEqual([]);
    expect(report.otherSiteBlocked).toBe(false);
  });

  it("PM-30 PM-28 B3 안쪽 주소는 승인할 사이트가 아니고 '다른 막힘'으로 남는다", async () => {
    const only = await make([{ url: "http://127.0.0.1/", denied: INNER }]).inspect();
    expect(only.approvableSites).toEqual([]);
    expect(only.otherSiteBlocked).toBe(true);
    const both = await make([
      { url: "http://127.0.0.1/", denied: INNER },
      { url: "https://a.example/", denied: NOT_PERSISTENT },
    ]).inspect();
    expect(both.approvableSites.map((s) => s.site)).toEqual(["a.example"]);
    expect(both.otherSiteBlocked).toBe(true);
  });

  it("PM-30 B4 로그인한 창만 막히면 승인할 사이트가 없고 사유는 browser-logged-in", async () => {
    const report = await make([{ url: "https://a.example/", denied: LOGGED_IN }]).inspect();
    expect(report.approvableSites).toEqual([]);
    expect(report.otherSiteBlocked).toBe(false);
    expect(report.blockedTools).toEqual([{ tool: "browser_open", reasons: ["browser-logged-in"] }]);
  });

  it("PM-30 B5 대문자·포트·http 와 https — 판정이 쓰는 호스트로 한 줄이 된다", async () => {
    const urls = ["https://A.Example/x", "https://a.example:8443/x", "http://a.example/x"];
    const report = await make(urls.map((url) => ({ url, denied: NOT_PERSISTENT }))).inspect();
    const address = checkBrowserUrl(urls[0]!);
    expect(address.ok && address.host).toBe("a.example");
    expect(report.approvableSites).toEqual([{ site: "a.example", urls }]);
  });

  it("PM-30 B6 막힌 사이트에는 점검 중 robots 요청이 나가지 않는다", async () => {
    const { inspect, asked } = make([{ url: "https://a.example/", denied: NOT_PERSISTENT }, { url: "https://ok.example/" }]);
    await inspect();
    expect(asked).toEqual(["https://ok.example/"]);
  });
});

describe("checkRobots — 승인한 주소 (PM-30, T-2162)", () => {
  const verdict = (url: string): RobotsVerdict => (url.includes("no.") ? "disallowed" : url.includes("down.") ? "unchecked" : "allowed");
  const urls = ["https://no.example/", "https://fine.example/", "https://down.example/"];

  it("PM-30 B7 점검의 robots 결과와 같은 분류로 돌려준다", async () => {
    const { port, inspect } = make(urls.map((url) => ({ url })), verdict);
    const { robotsDisallowed, robotsUnchecked } = await inspect();
    expect(await port.checkRobots(urls)).toEqual({ robotsDisallowed, robotsUnchecked });
    expect({ robotsDisallowed, robotsUnchecked }).toEqual({
      robotsDisallowed: ["https://no.example/"],
      robotsUnchecked: ["https://down.example/"],
    });
  });

  it("PM-30 B8 한 번에 최대 10개 — 넘친 주소는 점검의 한도 초과와 같게, 빈 배열이면 요청 0번", async () => {
    const many = Array.from({ length: 11 }, (_, i) => `https://no.example/${String(i)}`);
    const { port, inspect, asked } = make(many.map((url) => ({ url })), verdict);
    const direct = await port.checkRobots(many);
    expect(asked).toHaveLength(MAX_ROBOTS_CHECKS);
    const { robotsDisallowed, robotsUnchecked } = await inspect();
    expect(direct).toEqual({ robotsDisallowed, robotsUnchecked });
    asked.length = 0;
    expect(await port.checkRobots([])).toEqual({ robotsDisallowed: [], robotsUnchecked: [] });
    expect(asked).toEqual([]);
  });

  it("PM-30 B9 확인이 던져도 던지지 않고 '확인 못 함' — 로그 이벤트도 점검과 같다", async () => {
    const boom = (): RobotsVerdict => {
      throw new Error("boom");
    };
    const direct = make([], boom);
    expect(await direct.port.checkRobots(["https://a.example/"])).toEqual({ robotsDisallowed: [], robotsUnchecked: ["https://a.example/"] });
    const inspected = make([{ url: "https://a.example/" }], boom);
    await inspected.inspect();
    const robotsEvents = (logger: InMemoryStructuredLogger) =>
      logger.snapshot().map((e) => e.event).filter((event) => event.startsWith("cron.dry_run.robots"));
    expect(robotsEvents(direct.logger)).toEqual(robotsEvents(inspected.logger));
    expect(robotsEvents(direct.logger)).toEqual(["cron.dry_run.robots_threw", "cron.dry_run.robots"]);
  });
});
