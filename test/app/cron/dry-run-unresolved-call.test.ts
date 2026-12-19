/**
 * 사전 점검은 결과가 오지 않은 호출도 거부되지 않았다면 실제로 돌 호출로 센다 (T-1283).
 * 신호는 점검이 끝날 때 한 곳에서 켜고, 거부는 `onToolDenied` 로만 안다.
 */
import { describe, expect, it } from "vitest";
import { createCronDryRun } from "../../../src/app/cron/dry-run.js";
import type { AttemptExecutor } from "../../../src/contracts/execution.js";
import type { CronDryRunReport } from "../../../src/contracts/cron/dry-run.js";

const DENIED_AS = { layer: "global" } as const;

async function inspect(executor: AttemptExecutor): Promise<Extract<CronDryRunReport, { ok: true }>> {
  const report = await createCronDryRun({
    robots: async () => "allowed",
    executor: () => executor,
    resolveModel: () => ({ provider: "anthropic", model: "claude-sonnet-5" }),
  }).inspect({ prompt: "p", sessionKey: "project:daily:cron:job-1" });
  if (!report.ok) throw new Error(`expected ok report, got ${report.reason}`);
  return report;
}

describe("createCronDryRun — 결과 없이 끊긴 호출 (T-1283)", () => {
  it("결과가 오지 않은 web_fetch 도 readsExternalContent 를 켠다", async () => {
    const report = await inspect(async (input) => {
      input.onToolCall?.("t-0", "web_fetch", { url: "https://x" });
      return { assistantText: "done" } as never;
    });
    expect(report.readsExternalContent).toBe(true);
  });

  it("거부됐지만 결과가 오지 않은 호출은 신호를 켜지 않는다", async () => {
    const report = await inspect(async (input) => {
      input.onToolCall?.("t-0", "bash", { command: "curl https://x" });
      input.onToolDenied?.({ id: "t-0", name: "bash", input: { command: "curl https://x" } }, DENIED_AS);
      input.onToolCall?.("t-1", "web_fetch", { url: "https://x" });
      input.onToolDenied?.({ id: "t-1", name: "web_fetch", input: { url: "https://x" } }, DENIED_AS);
      return { assistantText: "done" } as never;
    });
    expect(report.readsExternalContent).toBe(false);
  });
});
