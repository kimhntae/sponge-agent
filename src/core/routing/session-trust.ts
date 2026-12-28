/**
 * core/routing/session-trust.ts
 *
 * Decides session trust coordinates — a pure function with no IO.
 *
 * **Two questions are asked separately.** Merging them into one value means each new session
 * kind leaves one answer right and the other wrong, which opens a bypass. Cron did exactly
 * that: its output was owner-only, but the input axis put it in the same cell as group chats,
 * and the distillation service and the personal-layer read axis then escaped the boundary in turn.
 *
 * | Session | OutputReach | InputTrust |
 * |---|---|---|
 * | owner DM·CLI | owner-only | live-owner |
 * | group chat·third-party DM | third-party | third-party |
 * | cron (registered job) | owner-only | deferred-owner |
 * | subagent·acp | third-party | third-party (provisional, see below) |
 *
 * Decision inputs (`ownerVerified`·`isDirect`·`isRegisteredCron`) **must be filled server-side**.
 * Client claims are not trusted as-is.
 */
import {
  NARROWEST_TRUST,
  type InputTrust,
  type SessionTrust,
} from "../../contracts/projects/context.js";
import { sessionKindOf } from "./session-key-view.js";
import { trustCapabilities } from "../security/trust-capabilities.js";

export interface SessionTrustInput {
  /** Whether the owner is verified server-side (Telegram: ownerId match; CLI/WS: gateway decision). */
  readonly ownerVerified: boolean;
  /**
   * Whether this is a 1:1 chat (Telegram: chat.type === "private"). On the WS and CLI paths it is
   * true only when no other channel owns that session key. The client picks the key, so the caller
   * fills this in from a server-side fact.
   */
  readonly isDirect: boolean;
  readonly sessionKey: string;
  /**
   * Whether a cron job is **actually registered** for this key.
   *
   * It is required **together with** the key shape (kind `cron`). Trusting only one side
   * is unsafe: ① checking only the shape lets the client invent a key and open it; ② trusting only
   * the decider lets an over-permissive bug open group chats too. Lookups are IO, so the decision
   * function does not do them itself; it receives them as an argument.
   */
  readonly isRegisteredCron: boolean;
}

/**
 * Trust coordinates of a registered cron job. Exported so the scheduling check
 * (`app/cron/dry-run.ts`) judges under the very same value instead of a copy that could drift.
 */
export const CRON_SESSION_TRUST: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };

/**
 * Decides session trust coordinates. If information is missing, both axes fall to the narrowest value.
 */
export function resolveSessionTrust(input: SessionTrustInput): SessionTrust {
  const key = input.sessionKey.trim();
  if (!key) return NARROWEST_TRUST;
  const kind = sessionKindOf(key);

  // ① Cron — output goes only to the owner (the registrant); input is re-injected at a separate time.
  //    Owner authentication is not asked here: a cron run has no human attached, so
  //    `ownerVerified` is never filled. Ownership rests on "the owner registered a job," and that
  //    check is `isRegisteredCron`.
  //
  //    ⚠️ **If the shape is cron, it ends here regardless of registration.** If an unregistered key
  //    flowed into the `live-owner` branch below, anyone on an owner-attached 1:1 connection could
  //    gain the trust root and full tool permissions just by inventing a `cron:`-shaped key. This was
  //    the only hole that **widened** access versus today (all `cron:` keys were always shared).
  if (kind === "cron") {
    return input.isRegisteredCron ? CRON_SESSION_TRUST : NARROWEST_TRUST;
  }

  // ② Unimplemented session kinds — **provisional** fail-closed.
  //    subagent·acp have a decision function only; no implementation exists (`src/app/agents/`).
  //    Once they arrive, output reverts to the parent session, so they will likely share cron's cell.
  //    **Re-decide this branch when implementing that kind.** Current value: conservative placeholder.
  //    (A dedicated test pins this fact: test/core/routing/session-trust.test.ts)
  if (kind === "subagent" || kind === "acp") return NARROWEST_TRUST;

  // ③ Input the owner supplies directly right now — the only trust root.
  if (input.ownerVerified && input.isDirect) {
    return { reach: "owner-only", trust: "live-owner" };
  }

  return NARROWEST_TRUST;
}

/**
 * Whether this input is a **trust root** — the only sessions whose input may skip the injection scan. A message the
 * owner forwarded is still scanned (`InboundScreenInput.forwarded`): the session is the owner's, the words are not.
 *
 * If each channel rewrote an expression such as `ownerVerified && audience === "main"`, a newly
 * added channel that missed just one spot would silently widen the trust root.
 * The decision lives only here.
 *
 * `deferred-owner` is excluded because cron instructions were owner input that passed the scan at
 * creation time, but they are **re-injected at a separate time**, so an injection that bypassed the
 * scan in between may have been mixed in.
 */
export function isTrustRoot(trust: InputTrust): boolean {
  return trustCapabilities(trust).trustRoot;
}
