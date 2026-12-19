/**
 * The owner-claim half of a fake `SetupGatewayPort` (T-1847) for tests that do not look at it: no Gateway is
 * running, so the pause stops nothing, the resume starts nothing, and there are no notices.
 */
import type { SetupGatewayPort } from "../../src/core/setup/run-mode.js";

export const IDLE_CLAIM_PAUSE: Pick<SetupGatewayPort, "pauseForOwnerClaim" | "resumeAfterOwnerClaim" | "takeNotices"> = {
  pauseForOwnerClaim: async () => ({ status: "not-running" }),
  resumeAfterOwnerClaim: async () => undefined,
  takeNotices: () => [],
};
