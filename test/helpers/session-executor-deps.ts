import { createApprovalRouter } from "../../src/app/security/approval-router.js";
import { PathGrantStore } from "../../src/app/security/path-grant-store.js";
import type { RollbackReviewService } from "../../src/app/security/rollback-review-service.js";
import type { ApprovalPort } from "../../src/contracts/security/approval.js";
import type { createSessionAwareExecutor } from "../../src/app/bootstrap/session-executor.js";
import { readableManifest } from "./sandbox-options.js";

type ExecutorOptions = Parameters<typeof createSessionAwareExecutor>[0];

/**
 * The three dependencies `createSessionAwareExecutor` requires because leaving them out skipped a verdict
 * (T-1527), for tests that are not about them.
 *
 * - `approval`: a router with **no surfaces** — what production does on a channel with no approval window
 *   (the router answers `"unavailable"`, spec PM-11) — plus an empty grant store. Pass `port` to put a test's
 *   own port behind the same grant store.
 * - `rollbackReview`: a service with no candidates.
 * - `hasUnfinishedRun`: no runtime, so only calls in flight in the executor count.
 */
export function emptyGrantStore(): PathGrantStore {
  return new PathGrantStore({
    notApplied: () => [],
    manifests: {
      loadManifest: () => readableManifest(),
      updateManifest: () => ({ ok: false, reason: "test fixture" }),
    },
  });
}

export function noSurfaceApproval(port?: ApprovalPort): ExecutorOptions["approval"] {
  return { port: port ?? createApprovalRouter({ surfaces: [] }), grants: emptyGrantStore() };
}

export const noRollbackReview: RollbackReviewService = { reviewPending: async () => undefined };

export const noUnfinishedRun = (): boolean => false;

/** All three at once, to spread into the executor options. */
export function requiredExecutorDeps(
  port?: ApprovalPort,
): Pick<ExecutorOptions, "approval" | "rollbackReview" | "hasUnfinishedRun"> {
  return { approval: noSurfaceApproval(port), rollbackReview: noRollbackReview, hasUnfinishedRun: noUnfinishedRun };
}
