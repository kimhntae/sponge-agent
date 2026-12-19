/**
 * E2E #6 — Model / Profile Fallback (P8)
 *
 * Completion criteria:
 *   - Single profile failure → automatically tries next profile/model
 *   (profile cooldown / backoff is unit-tested in test/platform/models/profile-store.test.ts)
 *   (plain fallback, single-candidate error and all-fail are unit-tested in test/app/agent/runtime.test.ts;
 *    this file keeps the timeout-AbortError case through createSpongeApp)
 */

import { describe, it, expect } from "vitest";
import { createSpongeApp } from "../helpers/create-app.js";

describe("E2E: 모델 / 프로파일 폴백", () => {
  // ── runtime-level fallback via model array ────────────────────────────────

  it("런타임: timeout AbortError는 fallback 허용 (사용자 abort와 구분)", async () => {
    const modelsUsed: string[] = [];

    const app = createSpongeApp({
      attemptExecutor: async ({ model }) => {
        modelsUsed.push(model);
        if (model === "model-a") {
          // Simulate a timeout AbortError (not user abort)
          const err = Object.assign(new Error("request timeout"), { name: "AbortError" });
          throw err;
        }
        return { assistantText: "ok from model-b" };
      },
    });

    const { runId } = app.runtime.run({
      sessionKey: "timeout-fallback",
      message: "run",
      models: ["model-a", "model-b"],
      maxAttempts: 2,
    });

    const result = await app.runtime.wait(runId, { timeoutMs: 5_000 });
    expect(result.status).toBe("complete");
    expect(modelsUsed).toContain("model-b");
  });
});
