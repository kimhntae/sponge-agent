/**
 * core/tools/robots-txt.ts
 *
 * Reads a site's `robots.txt` and says whether a path may be fetched (RFC 9309). Used once, when a scheduled job is
 * registered (T-1472): the pre-check tells the user when the job's browser would open a path the site asks crawlers to
 * stay out of, and the user decides whether to keep the job. Nothing here runs while a job runs.
 *
 * - **Which group applies**: only the `*` group(s). The project browser sends Chrome's own headers and never names
 *   sponge, so no product-token group is addressed to it. Several `*` groups are merged (RFC 9309 §2.2.1).
 *   Without a `*` group everything is allowed.
 * - **Which rule wins**: the longest matching pattern; on a tie, `Allow` (RFC 9309 §2.2.2). `*` matches any run of
 *   characters and a trailing `$` anchors the end. The pattern is matched against the path with its query.
 *   An empty `Disallow:` is no rule.
 * - **Anything unreadable is ignored** — a line that is not `field: value` adds nothing, so a garbage file allows
 *   everything rather than throwing.
 *
 * Pure: the file's text comes from the caller (`adapters/tools/web/robots-check.ts`).
 */

type RobotsRule = { readonly allow: boolean; readonly pattern: string };

/** The rules of the `*` group(s), ready to match. */
export type RobotsRules = { readonly rules: readonly RobotsRule[] };

export function parseRobotsTxt(text: string): RobotsRules {
  const rules: RobotsRule[] = [];
  let agents: string[] = [];
  /** Whether the current group already had a rule line — a user-agent line after one starts a new group. */
  let inRules = false;
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === "user-agent") {
      if (inRules) {
        agents = [];
        inRules = false;
      }
      agents.push(value.toLowerCase());
      continue;
    }
    if (field !== "allow" && field !== "disallow") continue;
    inRules = true;
    if (!agents.includes("*") || value.length === 0) continue;
    rules.push({ allow: field === "allow", pattern: value });
  }
  return { rules };
}

/** Whether `pathWithQuery` (starting with `/`) may be fetched under `robots`. */
export function isPathAllowed(robots: RobotsRules, pathWithQuery: string): boolean {
  if (pathWithQuery === "/robots.txt") return true;
  let best: RobotsRule | undefined;
  for (const rule of robots.rules) {
    if (!patternMatches(rule.pattern, pathWithQuery)) continue;
    if (
      best === undefined ||
      rule.pattern.length > best.pattern.length ||
      (rule.pattern.length === best.pattern.length && rule.allow && !best.allow)
    ) {
      best = rule;
    }
  }
  return best === undefined || best.allow;
}

function patternMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const source = body
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}${anchored ? "$" : ""}`).test(path);
}
