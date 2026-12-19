/**
 * project_distill 입력 계약 — run 20260930_distill-tool-cleanup-request §5 (PD-13).
 */
import { describe, it, expect } from "vitest";
import { Value } from "@sinclair/typebox/value";
import { ProjectDistillInputSchema } from "../../../src/contracts/projects/distill.js";

describe("ProjectDistillInputSchema", () => {
  it("PD-13 빈 객체만 통과한다 — 프로젝트를 모델이 지정할 수 없다", () => {
    expect(Value.Check(ProjectDistillInputSchema, {})).toBe(true);
    expect(Value.Check(ProjectDistillInputSchema, { projectId: "B" })).toBe(false);
    expect(Value.Check(ProjectDistillInputSchema, { x: 1 })).toBe(false);
    expect(Value.Check(ProjectDistillInputSchema, null)).toBe(false);
  });
});
