/**
 * sessionKey namespace contract (project context system, Phase 1):
 *
 *   project:<projectId>:<rest>   — project-boundary session (default)
 *
 * The top-level namespace is extended only through this union, not by scattering strings into the
 * parser. Unknown namespaces are rejected as malformed.
 *
 * What kind a key is (cron, subagent, acp) is read through `session-key-view.ts`; its results feed
 * security decisions (session trust, bypass eligibility, owner command targets) and are pinned by
 * test/core/routing/session-key-characterization.test.ts.
 */
export const KNOWN_SESSION_KEY_NAMESPACES = ["project", "acp"] as const;
export type SessionKeyNamespace = (typeof KNOWN_SESSION_KEY_NAMESPACES)[number];

export const PROJECT_KEY_NAMESPACE: SessionKeyNamespace = "project";

/**
 * Prefix of a cron session's rest (`project:<id>:cron:<slug>`) and of the job ids the cron tool
 * creates (`cron:<uuid>`). The two share one value on purpose: the run key is built by stripping it
 * from the job id once and adding it back (`app/cron/session-key.ts`).
 */
export const CRON_REST_PREFIX = "cron:";

export type ParsedProjectSessionKey = {
  projectId: string;
  rest: string;
};

/**
 * Parse a canonical project session key of the form `project:<projectId>:<rest>`.
 * Returns null for any malformed input (including unknown namespaces).
 *
 * Parsing rules, which callers rely on:
 * - The whole key is trimmed, then split on `:`; empty segments are dropped, so
 *   `project:daily::main` parses the same as `project:daily:main`.
 * - The namespace must be exactly `project` (case-sensitive).
 * - The projectId segment is trimmed but not lowercased or normalized.
 * - The rest is every remaining segment joined back with `:`, case preserved.
 */
export function parseProjectSessionKey(
  sessionKey: string | undefined | null,
): ParsedProjectSessionKey | null {
  const segments = (sessionKey ?? "")
    .trim()
    .split(":")
    .filter((segment) => segment.length > 0);
  const [namespace, rawProjectId, ...restSegments] = segments;
  if (namespace !== PROJECT_KEY_NAMESPACE || restSegments.length === 0) return null;

  const projectId = (rawProjectId ?? "").trim();
  if (!projectId) return null;
  return { projectId, rest: restSegments.join(":") };
}
