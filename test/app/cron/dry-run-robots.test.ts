/**
 * 사전 점검의 robots.txt (T-1472 design §3 D4·D5 · §5 D-R0~D-R6) — 거부되지 않은 `browser_open` 주소만,
 * 중복 없이 최대 10개, 확인 못 함은 허용이 아니다. 브라우저 판정의 거부는 `browser-site` 사유로 막힘.
 */
import { describe, expect, it } from "vitest";
import { createCronDryRun, MAX_ROBOTS_CHECKS } from "../../../src/app/cron/dry-run.js";
import type { AttemptExecutor } from "../../../src/contracts/execution.js";
import type { CronDryRunReport, RobotsCheck, RobotsVerdict } from "../../../src/contracts/cron/dry-run.js";
import type { ToolDenial } from "../../../src/contracts/tools/registry.js";
import { PROBE_RESULT } from "../../../src/adapters/tools/probe-result.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const SESSION = "project:daily:cron:job-1";
const BROWSER_DENIED: ToolDenial = { layer: "browser-access" };

type Call = { tool: string; args: unknown; denied?: ToolDenial };

function scripted(calls: readonly Call[]): AttemptExecutor {
  return async (input) => {
    calls.forEach((c, i) => {
      const id = `t${String(i)}`;
      input.onToolCall?.(id, c.tool, c.args);
      if (c.denied) input.onToolDenied?.({ id, name: c.tool, input: c.args }, c.denied);
      input.onToolResult?.(id, (c.denied ? "refused" : PROBE_RESULT) as never, false);
    });
    return { assistantText: "done" } as never;
  };
}

async function inspect(
  calls: readonly Call[],
  robots: RobotsCheck,
  logger?: InMemoryStructuredLogger,
): Promise<Extract<CronDryRunReport, { ok: true }>> {
  const report = await createCronDryRun({
    robots,
    executor: () => scripted(calls),
    resolveModel: () => ({ provider: "anthropic", model: "claude-sonnet-5" }),
    ...(logger ? { logger } : {}),
  }).inspect({ prompt: "매일 매물 확인", sessionKey: SESSION });
  if (!report.ok) throw new Error(`expected ok report, got ${report.reason}`);
  return report;
}

function recording(verdict: (url: string) => RobotsVerdict | Promise<RobotsVerdict> = () => "allowed") {
  const asked: string[] = [];
  const robots: RobotsCheck = async (url) => {
    asked.push(url);
    return verdict(url);
  };
  return { robots, asked };
}

const open = (url: string, denied?: ToolDenial): Call => ({ tool: "browser_open", args: { url }, ...(denied ? { denied } : {}) });

describe("createCronDryRun — robots.txt", () => {
  it("D-R0 브라우저 호출이 없으면 확인 0번, 두 칸은 빈 배열로 있다", async () => {
    const { robots, asked } = recording();
    const report = await inspect([{ tool: "web_fetch", args: { url: "https://a.example/" } }], robots);
    expect(asked).toEqual([]);
    expect(report.robotsDisallowed).toEqual([]);
    expect(report.robotsUnchecked).toEqual([]);
  });

  it("D-R1 같은 주소는 한 번만 확인한다", async () => {
    const { robots, asked } = recording();
    await inspect([open("https://a.example/x"), open("https://a.example/x"), open("https://b.example/y")], robots);
    expect(asked).toEqual(["https://a.example/x", "https://b.example/y"]);
  });

  it("D-R2 거부된 browser_open 의 주소는 확인하지 않는다", async () => {
    const { robots, asked } = recording();
    await inspect([open("https://a.example/x"), open("https://no.example/z", BROWSER_DENIED)], robots);
    expect(asked).toEqual(["https://a.example/x"]);
  });

  it("D-R3 서로 다른 주소 12개 → 정확히 10번", async () => {
    const { robots, asked } = recording();
    await inspect(
      Array.from({ length: 12 }, (_, i) => open(`https://s${String(i)}.example/p`)),
      robots,
    );
    expect(MAX_ROBOTS_CHECKS).toBe(10);
    expect(asked).toHaveLength(10);
  });

  it("D-R4 확인 못 함·던짐은 robotsUnchecked 로 — 점검 자체는 ok", async () => {
    const { robots } = recording((url) => {
      if (url.includes("throws")) throw new Error("boom");
      return "unchecked";
    });
    const logger = new InMemoryStructuredLogger();
    const report = await inspect([open("https://down.example/a"), open("https://throws.example/b")], robots, logger);
    expect(report.ok).toBe(true);
    expect(report.robotsUnchecked).toEqual(["https://down.example/a", "https://throws.example/b"]);
    expect(report.robotsDisallowed).toEqual([]);
    expect(logger.snapshot().filter((e) => e.event === "cron.dry_run.robots_threw")).toHaveLength(1);
  });

  it("D-R5 막힘 → robotsDisallowed, 허용은 어느 쪽에도 없다", async () => {
    const { robots } = recording((url) => (url.includes("blocked") ? "disallowed" : "allowed"));
    const logger = new InMemoryStructuredLogger();
    const report = await inspect([open("https://blocked.example/a"), open("https://fine.example/b")], robots, logger);
    expect(report.robotsDisallowed).toEqual(["https://blocked.example/a"]);
    expect(report.robotsUnchecked).toEqual([]);
    expect(logger.snapshot().filter((e) => e.event === "cron.dry_run.robots")).toEqual([
      expect.objectContaining({ checked: 2, disallowed: 1, unchecked: 0 }),
    ]);
  });

  it("D-R6 영구 승인 없는 사이트 → browser_open 이 browser-site 로 막힘, 그 주소는 확인하지 않는다", async () => {
    const { robots, asked } = recording();
    const report = await inspect([open("https://no.example/z", BROWSER_DENIED)], robots);
    expect(report.blockedTools).toEqual([{ tool: "browser_open", reasons: ["browser-site"] }]);
    expect(asked).toEqual([]);
  });

  it("점검이 실패한 보고에는 robots 칸이 없다", async () => {
    const { robots, asked } = recording();
    const report = await createCronDryRun({
      robots,
      executor: () => async () => {
        throw new Error("provider down");
      },
      resolveModel: () => ({ provider: "anthropic", model: "claude-sonnet-5" }),
    }).inspect({ prompt: "x", sessionKey: SESSION });
    expect(report).toEqual({ ok: false, reason: "provider down" });
    expect(asked).toEqual([]);
  });
});
