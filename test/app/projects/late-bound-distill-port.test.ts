/**
 * 늦은 연결 증류 포트 — run 20260930_distill-tool-cleanup-request §5 (PD-80~PD-82).
 * 2026-10-25 시스템 작업 큐(T-172): 포트 뒤는 큐 요청 함수다. 도구가 중단되면 기다림만 멈춘다.
 */
import { describe, it, expect, vi } from "vitest";
import { createLateBoundDistillPort } from "../../../src/app/projects/late-bound-distill-port.js";
import type { DistillOutcome } from "../../../src/contracts/projects/distill.js";

describe("createLateBoundDistillPort", () => {
  it("PD-80 증류가 연결되기 전엔 unavailable — 예외 없음", async () => {
    const port = createLateBoundDistillPort(() => undefined);
    await expect(port.distill("stocks")).resolves.toEqual({ status: "unavailable" });
  });

  it("PD-81 연결된 증류에 위임하고 결과를 그대로 돌려준다", async () => {
    const outcome: DistillOutcome = { status: "advanced", distilledUntil: "2026-09-28" };
    const distill = vi.fn(async () => outcome);
    const port = createLateBoundDistillPort(() => distill);
    const signal = new AbortController().signal;
    await expect(port.distill("stocks", { signal })).resolves.toBe(outcome);
    expect(distill).toHaveBeenCalledWith("stocks");
  });

  it("PD-82 포트를 만든 뒤에 증류를 연결해도 그것을 쓴다 (생성 시점 값을 붙잡지 않는다)", async () => {
    const holder: { distill?: () => Promise<DistillOutcome> } = {};
    const port = createLateBoundDistillPort(() => holder.distill);
    await expect(port.distill("stocks")).resolves.toEqual({ status: "unavailable" });
    holder.distill = async () => ({ status: "nothing" });
    await expect(port.distill("stocks")).resolves.toEqual({ status: "nothing" });
  });

  it("PD-83 도구 호출이 중단되면 기다림을 멈추고 failed(aborted) — 이미 중단된 신호는 증류를 부르지 않는다", async () => {
    const distill = vi.fn(() => new Promise<DistillOutcome>(() => undefined));
    const port = createLateBoundDistillPort(() => distill);
    const controller = new AbortController();
    const pending = port.distill("stocks", { signal: controller.signal });
    controller.abort();
    await expect(pending).resolves.toEqual({ status: "failed", reason: "aborted" });

    distill.mockClear();
    await expect(port.distill("stocks", { signal: controller.signal })).resolves.toEqual({
      status: "failed",
      reason: "aborted",
    });
    expect(distill).not.toHaveBeenCalled();
  });
});
