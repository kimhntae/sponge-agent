/**
 * A missing managed-names wiring is a type error, not a quieter engine (T-1718, run 20261127_bundle-g1 §5 TY).
 * `pnpm typecheck` checks the `@ts-expect-error` lines; the runtime part only keeps vitest from reporting no test.
 */
import { describe, expect, it } from "vitest";
import type { ToolPolicyAssembly } from "../../../src/app/bootstrap/security.js";
import type { LayeredToolPolicyEngineOptions } from "../../../src/app/security/tool-policy-engine.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

describe("managed-names 배선은 빠지면 타입 오류다 (T-1718)", () => {
  it("TY-1 ToolPolicyAssembly 에서 heldNames 를 빼면 타입 오류", () => {
    // @ts-expect-error — heldNames is required.
    const assembly: ToolPolicyAssembly = { rules: [], userHome: "/h", logger: new InMemoryStructuredLogger() };
    expect(assembly.userHome).toBe("/h");
  });

  it("TY-2 엔진 옵션에서 managedNamesPolicy 를 빼면 타입 오류", () => {
    type WithoutManagedNames = Omit<LayeredToolPolicyEngineOptions, "managedNamesPolicy">;
    // @ts-expect-error — managedNamesPolicy is required.
    const options: LayeredToolPolicyEngineOptions = {} as WithoutManagedNames;
    expect(options).toEqual({});
  });
});
