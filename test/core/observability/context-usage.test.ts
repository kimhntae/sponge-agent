import { describe, it, expect } from "vitest";
import {
  computeContextWarning,
  CONTEXT_THRESHOLDS,
} from "../../../src/core/observability/context-usage.js";

describe("computeContextWarning", () => {
  // AC-1: boundary transitions (window 200k)
  it("AC-1a: below 60% → none", () => {
    const w = computeContextWarning(119_000, 200_000); // 59.5% → rounds to 60? check ratio
    // ratio 0.595 < 0.6 → none
    expect(w.level).toBe("none");
  });

  it("AC-1b: exactly 60% → warn", () => {
    const w = computeContextWarning(120_000, 200_000);
    expect(w.level).toBe("warn");
    expect(w.percentUsed).toBe(60);
    expect(w.percentRemaining).toBe(40);
  });

  it("AC-1c: between 60% and 80% → warn", () => {
    const w = computeContextWarning(158_000, 200_000); // 79%
    expect(w.level).toBe("warn");
  });

  it("AC-1d: exactly 80% → danger", () => {
    const w = computeContextWarning(160_000, 200_000);
    expect(w.level).toBe("danger");
    expect(w.percentRemaining).toBe(20);
  });

  it("AC-1e: above 80% → danger", () => {
    const w = computeContextWarning(199_000, 200_000);
    expect(w.level).toBe("danger");
  });

  // AC-2: suppress when window unknown / non-positive / occupancy non-positive
  it("AC-2a: undefined window → none (suppress)", () => {
    expect(computeContextWarning(150_000, undefined).level).toBe("none");
  });

  it("AC-2b: zero window → none", () => {
    expect(computeContextWarning(150_000, 0).level).toBe("none");
  });

  it("AC-2c: zero occupancy → none", () => {
    expect(computeContextWarning(0, 200_000).level).toBe("none");
  });

  // AC-3: percent math
  it("AC-3: percentRemaining = 100 - percentUsed, clamped", () => {
    const w = computeContextWarning(250_000, 200_000); // >100%
    expect(w.percentUsed).toBe(100);
    expect(w.percentRemaining).toBe(0);
  });

  it("thresholds are fixed at 0.6 / 0.8", () => {
    expect(CONTEXT_THRESHOLDS).toEqual({ warn: 0.6, danger: 0.8 });
  });
});
