/**
 * core/security/credential-patterns.ts
 *
 * Pure functions — no IO, no side effects.
 * Scans text for known credential patterns.
 *
 * The list is the LLM providers' key patterns (from their descriptors, in descriptor order) followed by the
 * generic ones below. A new provider adds its key pattern by declaring it in its descriptor; the generic list
 * is never trimmed for that. Pattern names appear in audit findings and logs, so they stay stable.
 *
 * ## What the scan covers
 *
 * The scan is an aid (user decision 2026-12-26, T-2359): it catches a key only when the text holds, as it is, a shape
 * from the pattern list. It does not promise that no key gets through. What keeps keys away from the model is
 * structural and does not depend on this file: reads of the sealed files are refused, and child processes start
 * without the keys in their environment.
 *
 * A shape it misses is therefore not a defect of its own. It is closed as an accepted limit: one line in the list
 * below and one pinned case in `test/adapters/providers/_common/credential-scan-limits.test.ts`. Rejected: deciding
 * each missed shape on its own, which has no end (T-2285, T-2301).
 *
 * ## Where it runs, and what a hit does
 *
 * Every file in `src/` that imports this module, held to the code by
 * `test/tooling/core/security/credential-scan-limits.test.ts`:
 *   - `src/app/security/credential-monitor.ts` — answer chunks: logs the pattern name and throws, which stops the run.
 *   - `src/adapters/providers/_common/chunk-wrapper.ts` — answer chunks: hands the monitor each chunk, and the chunk
 *     joined to the end of the text before it, before the chunk is delivered.
 *   - `src/adapters/providers/_common/tool-executor.ts` — tool results: masks, logs the pattern names, and goes on.
 *   - `src/platform/observability/structured-logger.ts` — log records: masks every string value.
 *   - `src/core/security/config-audit.ts` — the security audit of the config: reports a finding and changes nothing.
 *   - `src/platform/security/secret-audit.ts` — the security audit of stored keys: leaves out a config key the line above
 *     already reports.
 *   - `src/core/tools/tool-display-label.ts` — the tool label shown to the user: masks before the label is cut.
 *   - `src/adapters/providers/_common/picture-refusal.ts` — the log record of a refused picture: masks before the text
 *     is cut.
 *
 * ## Accepted limits
 *
 *   - **K1** A key whose shape is not in the pattern list.
 *   - **K2** A key written another way than it is issued: encoded, or with characters put between its own.
 *   - **K3** In a streamed answer, the chunks before the one that completes the key are already out when the run stops.
 *     Delivery is not held back for the scan (user decision, T-2285).
 *   - **K4** In a streamed answer, a gap without a bound inside a pattern (the spaces after `Bearer`) that is longer
 *     than `CREDENTIAL_CARRY_LENGTH`: the start of the match is cut off before its end arrives.
 *
 * ## The Telegram bot token shape
 *
 * `<bot id>:<secret>`, held to what Telegram issues, because a hit stops an answer. "Digits, a colon and a long word"
 * also describes AWS ARNs and cache keys, and those stopped answers (T-2385).
 *   - The bot id is a Telegram user id: 8 or 9 digits when the bot API opened in 2015, 10 now. 11 is allowed so that
 *     growth does not silently end the detection. 12 is not: that is an AWS account number, whatever name follows it.
 *   - The secret is 35 random characters of `A-Z a-z 0-9 _ -`. A random one without a capital, or without a lowercase
 *     letter, comes up about once in 80 million, so both are required within the first 35. That leaves out lowercase
 *     names and uppercase constants of any length. A digit is not required: one real token in 400 has none. The usual
 *     `AA` start is not required either: Telegram does not promise it.
 *   - No boundary on either side except digits: a request or file address puts the token right after `bot`, and text
 *     may follow it directly. Longer runs are taken whole, so no tail of a secret is left.
 * A mixed-case word of 35 or more characters after 8 to 11 digits and a colon still counts as a token: the characters
 * alone do not tell the two apart.
 */
import { providerKeyPatterns } from "../../contracts/providers/descriptor.js";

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
  // Telegram bot token: see `## The Telegram bot token shape`. The digit boundary keeps the tail of a longer number from
  // passing for a bot id, and keeps a long run of digits from being scanned again from every position.
  {
    name: "telegram_bot_token",
    pattern: /(?<![0-9])[0-9]{8,11}:(?=[a-z0-9_-]{0,34}[A-Z])(?=[A-Z0-9_-]{0,34}[a-z])[A-Za-z0-9_-]{35,}/,
  },
];

export const CREDENTIAL_PATTERNS: readonly { name: string; pattern: RegExp }[] = [
  ...providerKeyPatterns(),
  ...GENERIC_CREDENTIAL_PATTERNS,
];

/**
 * Scans `text` for the first matching credential pattern.
 * Returns the pattern name if found, undefined otherwise.
 *
 * The whole text is examined. A limit here would let a key past it through unnoticed, and callers mask or stop only on
 * a hit. The cost grows with the length (145 ms for a million characters of the slowest text measured, T-2301), so a
 * new pattern must not rescan the same characters from every position; the tests hold it to that.
 */
export function scanForCredentials(text: string): string | undefined {
  for (const { name, pattern } of CREDENTIAL_PATTERNS) {
    if (pattern.test(text)) {
      return name;
    }
  }
  return undefined;
}

/**
 * How much already streamed text a chunk-by-chunk scan keeps, so a credential split across chunks is seen whole.
 * It has to cover the longest text a pattern may need before it first matches, minus one. That is more than the shortest
 * match: an openai key counts only once a capital and a digit have come, up to 200 characters after its prefix, and a
 * control code may stand before it (234 in all). An open end (`{20,}`) needs nothing extra. A gap in the middle
 * without a bound (spaces after `Bearer`) can still outgrow it. A new pattern has to add its sample to
 * `test/adapters/providers/_common/chunk-wrapper-credential.test.ts`, which streams every one of them.
 */
export const CREDENTIAL_CARRY_LENGTH = 256;

/** Stands for the text cut off before the carry. A letter, so the cut does not pass for a pattern's left boundary. */
const CUT_MARK = "x";

/**
 * The end of the text streamed so far, to be put in front of the next chunk.
 *
 * Without the mark, `task-<hash>` would be cut to `sk-<hash>` at some point and stop a harmless answer. The mark hides
 * no credential: one that starts right at the cut has been in view for the whole carry and was caught before.
 *
 * When the cut falls inside a number, the digits left of it are dropped, for the same reason and as safely: a 12-digit
 * account number cut to 11 would pass for a Telegram bot id. A carry of digits only is kept, or the rest of that run
 * would look like a short number.
 */
export function credentialScanCarry(streamed: string): string {
  if (streamed.length <= CREDENTIAL_CARRY_LENGTH) return streamed;
  const cut = streamed.length - CREDENTIAL_CARRY_LENGTH;
  const kept = streamed.slice(cut);
  const cutInsideNumber = /[0-9]/.test(streamed.charAt(cut - 1));
  return CUT_MARK + (cutInsideNumber ? kept.replace(/^[0-9]+(?=[^0-9])/, "") : kept);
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
 * Callers with a lot of text pre-check with `scanForCredentials` and call this only on a hit: compiling the patterns
 * costs more than testing them. Both look at the whole text, so the pre-check misses nothing this would mask.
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
