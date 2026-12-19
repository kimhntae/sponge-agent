/**
 * app/bootstrap/tools.ts — assembles the tool registry of one session.
 *
 * The tools and how each is wired live in the registration table (`adapters/tools/registrations.ts`, T-1526); this
 * collects them for one session handle into one registry.
 *
 * ## Optional dependencies: a dependency whose absence skips a judgment is never optional
 *
 * Most fields of `ToolEnvironment` are optional because environments differ (no scheduler, no skill loader, no
 * channel message ops). The rule for which ones may be optional (2026-10-19, T-119):
 *
 * - **If leaving it out would skip a check, it is required** — or it travels in one object with the
 *   feature that needs the check, so the assembly has both or neither (`cron.dryRun`), or its absence leaves the
 *   tool out entirely (the shell without its permission gate).
 * - **An adapter may keep such a dependency optional only when it has a closed default** — the walker tools fall
 *   to the narrowest trust without a trust getter. "Skip the check" is not a closed default.
 * - Dependencies that change no verdict (`logger`, notices) stay optional.
 *
 * The session executor's options (`session-executor.ts`) follow the same rule (T-1527): the approval port and
 * grant store travel as one required `approval`, and `rollbackReview`·`hasUnfinishedRun`·`shellManager`·
 * `permissionGate` are required.
 *
 * `test/app/bootstrap/optional-deps-fail-closed.types.test.ts` pins the required ones at the type level.
 */
import { CompositeToolRegistry } from "../../adapters/tools/composite.js";
import { TOOL_REGISTRATIONS, type ToolEnvironment } from "../../adapters/tools/registrations.js";
import type { ToolSession } from "../../adapters/tools/session-handle.js";
import type { ToolRegistry } from "../../contracts/tools/registry.js";

export type { ToolEnvironment } from "../../adapters/tools/registrations.js";
export type { ToolSession } from "../../adapters/tools/session-handle.js";

/**
 * Assembles the session's tools (`Tool` units) into one registry, in the table's order.
 *
 * ⚠️ **When adding a new tool,** register it in the table (`adapters/tools/registrations.ts`), list its definition
 * in the tool catalog (`adapters/tools/catalog.ts` — the security tables are derived from its facts), and add it to
 * `KNOWN_TOOL_NAMES` in `test/helpers/canonical-tool-registry.ts` (checked by
 * `test/app/security/policy-reachability.test.ts`).
 *
 * That test catches mismatches between the "declared tool list" and the "actual assembly result," but if the
 * assembly itself does not create the tool, both sides miss it. A policy aimed at the new tool is then judged a
 * "dead policy with nothing to block," or, conversely, it remains without any check at all. The owner-only gate
 * removed on 2026-08-01 was exactly the latter.
 */
export function createToolRegistry(env: ToolEnvironment, session: ToolSession): ToolRegistry {
  return new CompositeToolRegistry(TOOL_REGISTRATIONS.flatMap((registration) => registration.register(env, session)));
}
