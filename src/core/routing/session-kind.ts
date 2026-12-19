/**
 * core/routing/session-kind.ts
 *
 * The one rule for which session kind a project key's rest names. `describeSessionKey` and the
 * plain-string reader `sessionKindOf` (both in `session-key-view.ts`) read it, so two kind checks can
 * never disagree about a key.
 * Those kinds narrow trust (session trust, bypass eligibility, owner-command targets), which is why the
 * rule must not exist twice.
 *
 * A leaf module: it imports nothing from the session-key modules, so they can depend on it without a cycle.
 */

/** Session kinds recognized by a `<kind>:` prefix. Matching ignores case and surrounding whitespace. */
export type PrefixedSessionKind = "cron" | "subagent" | "acp";

const PREFIXED_SESSION_KINDS: readonly PrefixedSessionKind[] = ["cron", "subagent", "acp"];

/**
 * The kind a project key's rest names by its first non-blank part, or undefined when it names none.
 * The rest is read part by part, the same way `storeSessionKey` normalizes it (trim each part,
 * skip blank ones), so rebuilding a key into canonical form never changes its kind.
 */
export function restKind(rest: string): PrefixedSessionKind | undefined {
  const firstPart = rest
    .split(":")
    .map((part) => part.trim())
    .find((part) => part.length > 0)
    ?.toLowerCase();
  return PREFIXED_SESSION_KINDS.find((kind) => kind === firstPart);
}
