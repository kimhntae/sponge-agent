/**
 * Builds and normalizes `project:<projectId>:<rest>` session keys.
 *
 * Outputs here are persisted: a normalized projectId names the project's state folder, and a store
 * key indexes the session store. A one-character change orphans existing folders and sessions, so
 * every rule is pinned by test/core/routing/session-key-characterization.test.ts.
 *
 * A canonical key is one `storeSessionKey` produces. Every function here maps a canonical key
 * to itself, which is why existing stored keys survive a change of rules for odd input.
 */
import { MAX_PROJECT_ID_LENGTH } from "../../contracts/projects/manifest.js";
import type { StoreSessionKey } from "../../contracts/routing/store-session-key.js";
import { parseProjectSessionKey, PROJECT_KEY_NAMESPACE } from "./session-key-utils.js";

/**
 * The brand is declared in contracts so contracts interfaces can require it; it is re-exported here so
 * callers keep importing it next to its producers. Only `storeSessionKey` asserts it; the other
 * producers return that value.
 */
export type { StoreSessionKey };

/** No project-less mode (D18): unspecified input belongs to the quick-created 'daily' project. */
export const DEFAULT_PROJECT_ID = "daily";
/** A project's main session's rest segment; an empty rest normalizes to it. */
export const MAIN_SESSION_REST = "main";
/** CLI main session's rest segment. If it diverges, a CLI chat splits into two sessionKeys. Defined here. */
export const CLI_MAIN_SESSION_REST = "cli:main";

/** Runs of anything but lowercase letters and digits, `_` included, so a run of `_` also becomes one `_`. */
const SEPARATOR_RUNS = /[^a-z0-9]+/g;
const EDGE_UNDERSCORES = /^_+|_+$/g;
const TRAILING_UNDERSCORES = /_+$/;
const PROJECT_KEY_PREFIX = `${PROJECT_KEY_NAMESPACE}:`;

/**
 * Lowercase a rest segment, trim each `:`-separated part, and drop empty parts; nothing left means
 * the main key. This mirrors how `parseProjectSessionKey` reads a key, so a built key parses back to
 * the same rest.
 */
function normalizeRest(value: string | undefined | null): string {
  const parts = (value ?? "")
    .toLowerCase()
    .split(":")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts.join(":") || MAIN_SESSION_REST;
}

/**
 * Normalize a projectId into its canonical (folder-safe) form, which always passes PROJECT_ID_PATTERN
 * (`contracts/projects/manifest.ts`), so a suggested name can always be registered.
 *
 * - Lowercase, then turn every run of other characters (space, `-`, `_`, symbols, non-ASCII) into one
 *   `_`, and drop edge `_`.
 * - Cut to the maximum length. A cut can land on `_`, so trailing `_` are dropped again.
 * - Anything that ends up empty belongs to DEFAULT_PROJECT_ID.
 *
 * A canonical id goes through every step unchanged, so it maps to itself.
 */
export function normalizeProjectId(value: string | undefined | null): string {
  const slug = (value ?? "")
    .toLowerCase()
    .replace(SEPARATOR_RUNS, "_")
    .replace(EDGE_UNDERSCORES, "")
    .slice(0, MAX_PROJECT_ID_LENGTH)
    .replace(TRAILING_UNDERSCORES, "");
  return slug || DEFAULT_PROJECT_ID;
}

/**
 * The one constructor of a store key: normalize both parts and join them under the `project:` namespace.
 * `describeSessionKey` (session-key-view.ts) reads the same two parts back.
 */
export function storeSessionKey(parts: { projectId: string; rest: string }): StoreSessionKey {
  // The single place the brand is asserted: both parts are normalized here, so the result is canonical.
  return `${PROJECT_KEY_PREFIX}${normalizeProjectId(parts.projectId)}:${normalizeRest(parts.rest)}` as StoreSessionKey;
}

/**
 * Turn a client-provided request key into a store key.
 *
 * Any key outside the `project:` namespace is a rest segment under `defaultProjectId`. A `project:` key names its
 * own project in the segment right after the prefix, and the segments after it are the rest. When that segment is
 * blank (`project: :a`), the key names no session: it gets the main session of the first project it names, or of
 * `defaultProjectId`. Rest normalization turns an empty rest (and `main` in any case) into the main session, so odd
 * spellings of one session share its store entry.
 *
 * Normalizing can only make a key match more of the session-kind checks (cron, subagent, acp), never fewer:
 * those checks narrow trust, so a normalized key never gains access (PM-14..17, PM-25).
 */
export function normalizeStoreSessionKey(
  requestKey: string | undefined | null,
  defaultProjectId: string = DEFAULT_PROJECT_ID,
): StoreSessionKey {
  const key = (requestKey ?? "").trim().toLowerCase();
  if (!key.startsWith(PROJECT_KEY_PREFIX)) return storeSessionKey({ projectId: defaultProjectId, rest: key });
  const segments = key
    .slice(PROJECT_KEY_PREFIX.length)
    .split(":")
    .filter((segment) => segment.length > 0);
  const [projectSegment = "", ...rest] = segments;
  if (projectSegment.trim()) return storeSessionKey({ projectId: projectSegment, rest: rest.join(":") });
  const namedProject = segments.find((segment) => segment.trim().length > 0) ?? defaultProjectId;
  return storeSessionKey({ projectId: namedProject, rest: MAIN_SESSION_REST });
}

/** Prefix (`project:<id>:`) matching every session key that belongs to a given project. */
export function projectSessionKeyPrefix(projectId: string): string {
  return `${PROJECT_KEY_PREFIX}${normalizeProjectId(projectId)}:`;
}

/**
 * The normalized projectId a session key names, or DEFAULT_PROJECT_ID for a key outside the `project:` namespace.
 * For plain strings; code that holds a `StoreSessionKey` reads it with `describeSessionKey`.
 */
export function projectIdOfSessionKey(sessionKey: string | undefined | null): string {
  const parsed = parseProjectSessionKey(sessionKey);
  return parsed ? normalizeProjectId(parsed.projectId) : DEFAULT_PROJECT_ID;
}
