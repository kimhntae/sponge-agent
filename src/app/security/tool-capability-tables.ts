/**
 * app/security/tool-capability-tables.ts
 *
 * Which tools each axis denies by name — the global rules and the trust clamp — and the two layers that judge
 * by those tables. Each table is read twice through one function: by its layer (the
 * verdict) and by the session executor's exposure filter (the tool list a session sees), so the two cannot
 * disagree. The tables are derived from the tools' security facts (`adapters/tools/catalog.ts`, T-1516). Pure
 * in-memory; no IO.
 */
import { TOOL_CATALOG } from "../../adapters/tools/catalog.js";
import type { ToolFacts, ToolSecurity } from "../../contracts/tools/registry.js";
import type { InputTrust } from "../../contracts/projects/context.js";
import type {
  PolicyContext,
  PolicyRule,
  PolicyVerdict,
  ToolPolicy,
} from "../../contracts/security/tool-policy.js";
import { trustOf } from "./policies/session-trust.js";
import { matchesToolName } from "../../core/security/tool-name-pattern.js";
import { trustCapabilities } from "../../core/security/trust-capabilities.js";

// ── GlobToolPolicy ────────────────────────────────────────────────────────────

/**
 * Whether the global rules (`tool-policy.yaml` `rules`) deny `toolName` — the one evaluation of those
 * rules. `GlobToolPolicy.check` (the verdict) and the session executor's exposure filter (the tool list)
 * both call this, so a tool the rules deny is also absent from the list (T-567), as with
 * `isDeniedByTrustClamp`. First matching rule wins; no match is allow (fail-open).
 *
 * These rules are also where a narrower setup is configured: the tool profile (`readonly`) that used to deny a
 * fixed set of names was retired on 2026-11-25 (T-1506) — a `deny` rule over those names does the same.
 */
export function isDeniedByGlobalRules(rules: readonly PolicyRule[], toolName: string): boolean {
  const matched = rules.find((rule) => rule.tools.some((pattern) => matchesToolName(toolName, pattern)));
  return matched?.effect === "deny";
}

/** The global layer: the user's ordered glob rules, judged by `isDeniedByGlobalRules`. */
export class GlobToolPolicy implements ToolPolicy {
  private readonly rules: readonly PolicyRule[];

  constructor(rules: readonly PolicyRule[]) {
    this.rules = rules;
  }

  check(context: PolicyContext): PolicyVerdict {
    return isDeniedByGlobalRules(this.rules, context.toolName) ? "deny" : "allow";
  }
}

// ── TrustClampPolicy ─────────────────────────────────────────────────────────

/**
 * The deny tables of the trust clamp, derived from the tools' own security facts (T-1516). Until 2026-11-25 these
 * were hand-written name lists, and a tool missing from one was allowed (T-1505 — the browser tools that leave
 * something behind stayed open). Now a tool states its facts on its definition (`ToolSecurity`, required), and
 * this function is the one place that turns facts into axes — a new axis reads the facts, it does not edit every
 * tool. Takes the catalog as an argument so the derivation itself is testable; the exported tables below use
 * `TOOL_CATALOG`.
 *
 * Why each axis denies what it does:
 * - **third party** (spec PM-16 — it may change nothing): every tool that `mutates`, plus scheduling, the owner's
 *   records, the owner's projects, the browser (PM-26 — refused without asking; its output reaches others), and
 *   sending the project's files into the conversation (`sendsFiles`, T-1863): everyone in a third-party conversation
 *   would receive them. Which trusts lose `sendsFiles` tools is not listed here but read from the trust table's
 *   `sendFiles` column (`core/security/trust-capabilities.ts`), the column the tool itself refuses by.
 * - **scheduled run** (`deferred-owner`, spec PM-25 — it works in its home like the owner and is held back only from
 *   what later conversations learn): tools whose writes later sessions load as instructions or memory
 *   (`shapesLaterSessions`: skills, distillation, the user profile), scheduling (it must not schedule again), the
 *   owner's records and projects. File tools and `bash` are not here: where they write is the path boundary's
 *   (`SandboxSpec`), and listing them answered the same question a second, coarser way (scheduled runs could do
 *   nothing in their own home, 2026-10-16). The browser is not here either (T-1472): the site verdict decides what
 *   a scheduled run opens (PM-30). Sending files is not here either (T-1863): a scheduled run's files go with its
 *   result to the owner's conversation, and which files it may send is the tool's (the personal layer stays closed).
 */
export function deriveTrustClampTables(catalog: readonly ToolFacts[]) {
  const where = (predicate: (facts: ToolSecurity) => boolean): readonly PolicyRule[] => [
    { effect: "deny", tools: catalog.filter((entry) => predicate(entry.security)).map((entry) => entry.name) },
  ];
  const change = where((facts) => facts.mutates);
  const scheduling = where((facts) => facts.schedules);
  const ownerRecords = where((facts) => facts.readsOwnerRecords);
  const projectAdmin = where((facts) => facts.administersProjects);
  const browser = where((facts) => facts.opensSites);
  const files = where((facts) => facts.sendsFiles);
  // Who may send files is the trust table's `sendFiles` column; the tool refuses by the same column.
  const filesFor = (trust: InputTrust): readonly PolicyRule[] => (trustCapabilities(trust).sendFiles ? [] : files);
  const deferredOwner: readonly PolicyRule[] = [
    ...where((facts) => facts.shapesLaterSessions),
    ...scheduling,
    ...ownerRecords,
    ...projectAdmin,
  ];
  const clamp: Record<InputTrust, readonly PolicyRule[]> = {
    // Input the owner is entering directly right now: nothing is clamped (the global rules still apply; `filesFor`
    // is empty here while the table gives the live owner `sendFiles`).
    "live-owner": [...filesFor("live-owner")],
    "deferred-owner": [...deferredOwner, ...filesFor("deferred-owner")],
    "third-party": [...change, ...scheduling, ...ownerRecords, ...projectAdmin, ...browser, ...filesFor("third-party")],
  };
  return { change, scheduling, ownerRecords, projectAdmin, browser, files, deferredOwner, clamp };
}

const DERIVED = deriveTrustClampTables(TOOL_CATALOG);

/**
 * The tools that leave a change behind (`mutates`), denied to a third-party input session (spec PM-16). The first
 * entry of `TRUST_CLAMP_RULES["third-party"]`. Skill writes are here because an approved third-party skill also
 * loads into the owner's main session.
 *
 * Some names are in a second table of that axis too: the browser tools that act on a site or save a file
 * (`BROWSER_DENY_RULES`), and the schedule and project writes (`SCHEDULING_DENY_RULES`,
 * `PROJECT_ADMIN_DENY_RULES`). The overlap is on purpose — each table holds every tool with its one fact and the
 * axis denies their union, so a repeated name changes no verdict, while removing one by hand would make a table
 * say something other than its fact.
 */
export const THIRD_PARTY_CHANGE_DENY_RULES: readonly PolicyRule[] = DERIVED.change;

/** The scheduling tools (`schedules`), denied on every trust axis except the live owner. */
export const SCHEDULING_DENY_RULES: readonly PolicyRule[] = DERIVED.scheduling;

/**
 * Tools that read the owner's own records (`readsOwnerRecords`) — denied on every trust axis except the live owner
 * (T-174 D7): a third party has no business with them, and a scheduled run has no need for them.
 */
export const OWNER_RECORDS_DENY_RULES: readonly PolicyRule[] = DERIVED.ownerRecords;

/**
 * The agent's project tools (`administersProjects`, T-818) — denied on every trust axis except the live owner.
 * Creating and deleting a project changes what every later conversation can reach, and even the list shows the
 * owner's project names. The approval window behind create and delete is a second line, not the reason.
 */
export const PROJECT_ADMIN_DENY_RULES: readonly PolicyRule[] = DERIVED.projectAdmin;

/**
 * The project browser tools (`opensSites`, T-046) — denied to a third-party input session (spec PM-26). A scheduled
 * run does get them (T-1472): which site it may open is the verdict's (`core/security/browser-access.ts`, PM-30).
 */
export const BROWSER_DENY_RULES: readonly PolicyRule[] = DERIVED.browser;

/**
 * The tool that sends the project's files into the conversation (`sendsFiles`, T-1863) — denied to a third-party
 * input session only: the owner's direct conversation and a scheduled run's result conversation reach the owner alone.
 */
export const SEND_FILES_DENY_RULES: readonly PolicyRule[] = DERIVED.files;

/**
 * Downgrade rules for `deferred-owner` (cron) sessions — see `deriveTrustClampTables` for why they differ from the
 * third-party rules. Every tool the third-party axis denies but this one allows is listed in the reachability test's
 * "intended difference" list, which tells drift from design.
 */
export const DEFERRED_OWNER_DENY_RULES: readonly PolicyRule[] = DERIVED.deferredOwner;

/**
 * Downgrade rules per input-trust axis.
 *
 * **Why `Record<InputTrust, …>`**: adding a value to the axis makes a missing registration a compile error,
 * and the reachability test (`policy-reachability.test.ts`) iterates over every entry with `Object.entries`.
 * Do not copy the list into the test.
 *
 * **This table also decides exposure.** The session executor wraps each session's registry so that the
 * model never sees a tool this table denies (`isDeniedByTrustClamp` below). One table, two consumers: the
 * verdict and the tool list.
 */
export const TRUST_CLAMP_RULES: Record<InputTrust, readonly PolicyRule[]> = DERIVED.clamp;

/**
 * The tools whose results carry content written by someone else (`ingestsExternal`, text or a picture of a page) — the `cron_create` pre-check uses
 * this to tell whether a scheduled instruction reads outside text, which a scheduled run reads unattended
 * (`contracts/cron/dry-run.ts`). Derived from the same facts as the tables (T-1516; it was a hand list in
 * `core/cron/` until then, T-087).
 */
export const EXTERNAL_TEXT_READ_TOOLS: readonly string[] = TOOL_CATALOG.filter((entry) => entry.security.ingestsExternal).map(
  (entry) => entry.name,
);

const EXTERNAL_TEXT_READ_TOOL_SET: ReadonlySet<string> = new Set(EXTERNAL_TEXT_READ_TOOLS);

/** Whether the named tool returns text written by someone else. */
export function isExternalTextReadTool(name: string): boolean {
  return EXTERNAL_TEXT_READ_TOOL_SET.has(name);
}

const KNOWN_TOOL_NAMES: ReadonlySet<string> = new Set(TOOL_CATALOG.map((entry) => entry.name));

/**
 * `isExternalTextReadTool` for a name read back from an old conversation record (spec PM-33): a tool this build does
 * not have counts as one that returned someone else's text, since nothing says it did not.
 */
export function mayReturnExternalText(name: string): boolean {
  return isExternalTextReadTool(name) || !KNOWN_TOOL_NAMES.has(name);
}

/**
 * Whether the trust clamp denies `toolName` for a session with input trust `trust` — the one evaluation
 * of `TRUST_CLAMP_RULES`. `TrustClampPolicy.check` (the verdict) and the session executor's exposure
 * filter (the tool list) both call this, so the two cannot disagree. Same semantics as `GlobToolPolicy`:
 * first matching rule wins, no match is allow.
 */
export function isDeniedByTrustClamp(trust: InputTrust, toolName: string): boolean {
  const matched = TRUST_CLAMP_RULES[trust].find((rule) =>
    rule.tools.some((pattern) => matchesToolName(toolName, pattern)),
  );
  return matched?.effect === "deny";
}

/**
 * Downgrades tool capabilities for sessions with low input trust (`InputTrust`) (D16, resolves ISSUE-01).
 *
 * The path regex in `PersonalReadPolicy` is a blocklist that only catches personal-layer paths appearing
 * literally in the command string, so path splitting (relative path after cd), variables, and indirect
 * find references bypass it. Instead of pattern detection, this policy **removes the capability itself**:
 * execute and write tools are denied whatever the global rules allow.
 * No per-project opt-out (privacy over personalization).
 * The regex policy stays as the second line of defense in depth.
 */
export class TrustClampPolicy implements ToolPolicy {
  check(context: PolicyContext): PolicyVerdict {
    return isDeniedByTrustClamp(trustOf(context).trust, context.toolName) ? "deny" : "allow";
  }
}
