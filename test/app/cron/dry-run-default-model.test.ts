/** T-2167 — 예약 사전 점검은 점검할 때의 기본 모델로 돈다. */
import { describe, expect, it, vi } from "vitest";
import { createCronDryRun } from "../../../src/app/cron/dry-run.js";

const inspect = (execute: ReturnType<typeof vi.fn>, target: { provider: string; model: string } | undefined) =>
  createCronDryRun({ robots: async () => "allowed", executor: () => execute as never, resolveModel: async () => target })
    .inspect({ prompt: "x", sessionKey: "project:stocks:cron:job-1" });

describe("createCronDryRun — 기본 모델 (T-2167)", () => {
  it("P1 Promise 로 온 업체·모델로 점검한다", async () => {
    const execute = vi.fn(async () => ({ assistantText: "done" }));
    expect((await inspect(execute, { provider: "google", model: "gemini-3.8-flash" })).ok).toBe(true);
    expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ provider: "google", model: "gemini-3.8-flash" }));
  });

  it("P1 풀지 못하면 부르지 않고 준비되지 않았다고 답한다", async () => {
    const execute = vi.fn();
    expect(await inspect(execute, undefined)).toEqual({ ok: false, reason: "The executor or the model for the check is not ready." });
    expect(execute).not.toHaveBeenCalled();
  });
});
