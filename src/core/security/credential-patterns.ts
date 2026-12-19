/**
 * core/security/credential-patterns.ts
 *
 * Pure functions — no IO, no side effects.
 * Scans text for known credential patterns.
 *
 * The list is the LLM providers' key patterns (from their descriptors, in descriptor order) followed by the
 * generic ones below. A new provider adds its key pattern by declaring it in its descriptor; the generic list
 * is never trimmed for that. Pattern names appear in audit findings and logs, so they stay stable.
 */
import { providerKeyPatterns } from "../../contracts/providers/descriptor.js";

const MAX_SCAN_LENGTH = 10_000;

/** Credentials that are not an LLM provider's key. */
export const GENERIC_CREDENTIAL_PATTERNS: readonly { name: string; pattern: RegExp }[] = [
  { name: "aws_access_key",    pattern: /AKIA[0-9A-Z]{16}/ },
  { name: "bearer_token",      pattern: /Bearer\s+[A-Za-z0-9._\-/+]{20,}/ },
  // GitHub tokens (personal access / OAuth / server / refresh / fine-grained)
  { name: "github_token",      pattern: /gh[posru]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/ },
  { name: "slack_token",       pattern: /xox[baprs]-[A-Za-z0-9-]{10,}/ },
  { name: "gitlab_token",      pattern: /glpat-[A-Za-z0-9_-]{20,}/ },
  // PEM private key blocks (RSA/EC/OpenSSH, etc.)
  { name: "private_key",       pattern: /-----BEGIN(?:\s[A-Z0-9]+)*\sPRIVATE KEY-----/ },
];

export const CREDENTIAL_PATTERNS: readonly { name: string; pattern: RegExp }[] = [
  ...providerKeyPatterns(),
  ...GENERIC_CREDENTIAL_PATTERNS,
];

/**
 * Scans `text` for the first matching credential pattern.
 * Returns the pattern name if found, undefined otherwise.
 *
 * Length guard: only the first MAX_SCAN_LENGTH characters are examined
 * to bound worst-case regex cost.
 */
export function scanForCredentials(text: string): string | undefined {
  const sample = text.length > MAX_SCAN_LENGTH ? text.slice(0, MAX_SCAN_LENGTH) : text;
  for (const { name, pattern } of CREDENTIAL_PATTERNS) {
    if (pattern.test(sample)) {
      return name;
    }
  }
  return undefined;
}

/** The result of `maskCredentials`. An empty `patterns` means nothing was detected. */
export type CredentialMaskResult = {
  /** The masked text. Equal to the input if nothing was detected. */
  readonly masked: string;
  /** The names of detected patterns (deduplicated). */
  readonly patterns: readonly string[];
  /** The total number of replacements. */
  readonly count: number;
};

/**
 * Replaces credentials with `[REDACTED:<pattern name>]`.
 *
 * It is a **separate function** from `scanForCredentials` (detection), because that one returns only the
 * first match's name, and `CredentialMonitor` depends on that shape (it throws on detection). Changing
 * its signature would break it, and the intent differs: one "fails hard", the other "masks and goes on".
 * **The pattern list shares the same constant**, so the two cannot diverge.
 *
 * **Creates a new `RegExp` on every call.** Reusing `CREDENTIAL_PATTERNS` regexes with `g` keeps
 * `lastIndex` alive, so `scanForCredentials`, which calls `.test()` on the same objects, returns
 * different answers per call. Keeping no shared state is this function's premise.
 *
 * **Length**: `MAX_SCAN_LENGTH` is **not** applied here. Masking only the first 10k would leave credentials
 * after that point intact, which defeats masking. Callers are expected to pre-check cheaply
 * with `scanForCredentials` and call this only on a hit, so most calls never reach here.
 * (The pre-check only looks at the first 10k, so a credential that appears only after a clean
 * first 10k is missed. This limit is intentional, a trade-off against cost.)
 */
export function maskCredentials(text: string): CredentialMaskResult {
  let masked = text;
  const patterns: string[] = [];
  let count = 0;

  for (const { name, pattern } of CREDENTIAL_PATTERNS) {
    const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
    const globalPattern = new RegExp(pattern.source, flags);
    let hit = 0;
    masked = masked.replace(globalPattern, () => {
      hit += 1;
      return `[REDACTED:${name}]`;
    });
    if (hit > 0) {
      patterns.push(name);
      count += hit;
    }
  }

  return { masked, patterns, count };
}
