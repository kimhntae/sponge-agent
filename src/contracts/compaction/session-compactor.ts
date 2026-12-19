/**
 * The component that performs session context compaction.
 *
 * There is a construction-time cycle between `SessionStore` (persistence) and
 * `SpongeAgentRuntime` (compaction execution): the runtime needs the store, and the store's
 * `compactSession` needs the runtime. Going through this narrow contract lets the store stay
 * unaware of runtime types; the assembly breaks the value cycle with a lazy factory (`() => runtime`).
 *
 * Previously, the entrypoint worked around this by assigning the interface method at runtime
 * (`sessionStore.compactSession = ...`), which implicitly depended on assembly order, and any
 * path that skipped that assignment (test factories, other entrypoints) passed the type check and
 * failed silently.
 */
import type { StoreSessionKey } from "../routing/store-session-key.js";
/**
 * The result of a compaction request keeps its three states distinct.
 *
 * `ok` means **"the request was handled normally"**, not "compaction happened". If the context
 * is already small enough that there is nothing to cut (`compacted:false`), that is a normal result
 * and not a failure; collapsing it into a failure would send users a false
 * "compaction failed" report.
 *
 * `CompactionResult` in `core/compaction/types.ts` already distinguishes these three states, so
 * this upper contract no longer loses information by being less expressive, resolving that inversion.
 *
 * `notice`, on any of the three, is one line for the user when the request waited behind a run of the same
 * conversation (manual compaction runs in that conversation's lane, after the run): the answer took as long
 * as that run, and the caller shows why. Absent when nothing was waited for.
 */
export type SessionCompactionOutcome =
  | { ok: true; compacted: true; summary?: string; notice?: string }
  | { ok: true; compacted: false; reason: string; notice?: string }
  | { ok: false; reason: string; notice?: string };

export interface SessionCompactor {
  compactSession(sessionKey: StoreSessionKey): Promise<SessionCompactionOutcome>;
}
