/**
 * app/security/tool-policy-engine.ts
 *
 * Layered tool-policy engine: ten pre-checks (elevated-exec, injection-write, trust clamp,
 * personal-layer read/write, protected config, path boundary, delete guard, workspace rules, managed names)
 * followed by the global layer.
 * The pre-checks are declared once as `PRE_CHECKS` (array order is judgment order); each policy lives in
 * `./policies/` and the name tables in `./tool-capability-tables.ts`. The engine itself does no IO; the one
 * check that reads a record (managed names) does it through the lookup it was given.
 */
import type { InputTrust } from "../../contracts/projects/context.js";
import type {
  PolicyContext,
  PolicyDecision,
  PolicyLayer,
  PolicyVerdict,
  ToolPolicy,
} from "../../contracts/security/tool-policy.js";
import type { PathTierRule } from "../../contracts/security/path-tier.js";
import type { PreCheckLedgerLink } from "../../core/security/protection-ledger.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import { fillTemplate } from "../../core/text/template.js";
import { DELETE_GUARD_DENY_REASON } from "./delete-guard-reasons.js";
import { WORKSPACE_RULE_DENY_REASON, WorkspaceRulesPolicy } from "./workspace-rules-policy.js";
import { TrustClampPolicy } from "./tool-capability-tables.js";
import type { ElevatedExecPolicy } from "./policies/elevated-exec-policy.js";
import { PersonalReadPolicy, PersonalWritePolicy } from "./policies/personal-layer-policies.js";
import {
  ProtectedConfigHooksPolicy,
  protectedTargetDenyReason,
} from "./policies/protected-config-hooks-policy.js";
import type { PathBoundaryPolicy } from "./policies/path-boundary-policy.js";
import type { DeleteGuardPolicy } from "./policies/delete-guard-policy.js";
import { trustFields, trustOf } from "./policies/session-trust.js";
import { deny } from "./policies/policy-decision.js";

/**
 * Denial sentences of the engine live in `contracts/model-copy/deny.json`; the bindings below give them
 * their types.
 */
const ENGINE_COPY = MODEL_COPY.deny.engine;

/**
 * Trust-clamp denial reason per axis. A scheduled run writes files, so telling it "read-only" would be a
 * false reason — and the model repeats the reason to the user (2026-10-16). `live-owner` has no rules,
 * so its entry is never shown; it exists because the record must cover every axis.
 */
const TRUST_CLAMP_DENY_REASON: Record<InputTrust, string> = ENGINE_COPY.trustClamp;

const ELEVATED_DENY_REASON: string = ENGINE_COPY.elevated;
/** Names the alternative when rm -f/-r is denied, since a bare denial makes the model give up. */
const RM_DENY_REASON: string = ENGINE_COPY.rm;

// ── LayeredToolPolicyEngine ───────────────────────────────────────────────────

/**
 * Composes multiple policy layers with pre-checks.
 *
 * Evaluation order (the order of `PRE_CHECKS` below):
 *   1. Pre-check: ElevatedExecPolicy (cannot be overridden by layers)
 *   2. Pre-check: InjectionWritePolicy (blocks injection into managed-file writes, WS-2 D3)
 *   3. Pre-check: TrustClampPolicy (downgrades capability on the input-trust axis, D16·ISSUE-01)
 *   4. Pre-check: PersonalReadPolicy (blocks personal-layer reads unless the owner is the live input; 2nd line)
 *   5. Pre-check: PersonalWritePolicy (blocks personal-layer changes on the input-trust axis)
 *   6. Pre-check: ProtectedConfigHooksPolicy (self-modification defense for config, hooks, the manifest,
 *      and tool policy; independent of axes, G1)
 *   7. Pre-check: PathBoundaryPolicy (path boundary for file tools; missing declarations fail-closed)
 *   8. Pre-check: DeleteGuardPolicy (delete protection for targets inside the boundary)
 *   9. Pre-check: WorkspaceRulesPolicy (home skeleton; independent of axes, spec WM-03)
 *  10. Pre-check: ManagedNamesPolicy (a managed-file call whose project's held skeleton names cannot be read,
 *      T-1718)
 *  11. Global layer: `tool-policy.yaml` `rules` (the profile layer after it was retired, T-1506)
 *  12. Default: "allow" (fail-open)
 *
 * The skill approval record needs no pre-check of its own: it is in the state folder since T-1559, which the path
 * boundary and the kernel seal by location (spec WM-02, PM-03).
 *
 * Path judgment (7·8) is the **last pre-check** because the earlier axis judgments answer
 * "may this tool be used?" (capability), while path judgment answers
 * "which paths does this tool touch?" (target). Without capability, target judgment is moot.
 * This is the same order as the two security layers in CLAUDE.md.
 *
 * Why 9 follows 8: outside the boundary, deny with the boundary reason; inside it, deny with the
 * protection reason, so the model can tell what failed.
 * 10 is last: downgrade (3) and personal writes (5) must deny first, so scheduled runs and
 * third-party sessions never get "make a folder and write it to STRUCTURE.md" guidance.
 * 7 sits after 6 and before 8 because it has the same nature as the approval record (always deny,
 * regardless of axis). It sits beside the axis judgments, but since it does not look at
 * `context.sandbox`, it should finish deterministically before 8 and 9, which rely on isolation settings.
 * The managed-names check (10) is the last pre-check because it is the only one that reads a record — and the
 * lookup can write `project.json` when it decides names — so a call another check refuses never reaches it.
 *
 * **Every pre-check is always on. There is no assembly that skips one.** The options object splits the
 * policies by one rule:
 *
 * - A policy with **no dependencies** (pure judgment) is optional and defaults to its own instance —
 *   leaving such a gate to injection would let a single assembly path that forgets it open that defense
 *   (grant itself execution permission, remove the skeleton rules, …).
 * - A policy that **carries dependencies** (a logger, the user home, the scan configuration) is
 *   **required**. A default instance would not skip the check, but it would silently drop what the
 *   dependency provides — the `targets` field of a denied log, the critical-path basis — so a missing
 *   wiring must be a type error, not a quieter engine. Until 2026-10-19 these three were optional and
 *   an assembly that omitted them skipped the check without a trace; tests even pinned that skip as
 *   the expected old behavior.
 *
 * Named options, not positional arguments: several policies are structurally identical
 * `{ check(ctx): PolicyVerdict }`, and positional slots let them shift into each other without a type
 * error. `test/app/security/policy-decision-matrix.test.ts` still snapshots the verdicts of the full
 * matrix as a second line.
 */
export interface LayeredToolPolicyEngineOptions {
  readonly globalLayer: ToolPolicy;
  readonly elevatedExecPolicy: ElevatedExecPolicy;
  readonly logger?: StructuredLogger;
  /** Required — carries the scan configuration and the logger (WS-2). */
  readonly injectionWritePolicy: ToolPolicy;
  /** Required — carries the logger and the user home that the denied-log `targets` are collapsed against. */
  readonly pathBoundaryPolicy: PathBoundaryPolicy;
  /** Required — carries the realpath user home that critical-path decisions compare against (spec PM-14). */
  readonly deleteGuardPolicy: DeleteGuardPolicy;
  /** Required — carries the held skeleton-name lookup (T-1718). */
  readonly managedNamesPolicy: ToolPolicy;
  readonly personalReadPolicy?: PersonalReadPolicy;
  readonly trustClampPolicy?: TrustClampPolicy;
  /** Blocks changes to the personal layer (`InputTrust` axis). */
  readonly personalWritePolicy?: PersonalWritePolicy;
  /** Protected set (config and hooks) — the self-modification defense (G1). */
  readonly protectedConfigHooksPolicy?: ProtectedConfigHooksPolicy;
  /** Home skeleton protection (spec WM-03). */
  readonly workspaceRulesPolicy?: WorkspaceRulesPolicy;
}

/** The policy instances the pre-checks read — the ones the engine was assembled with. */
interface PreCheckPolicies {
  readonly elevatedExec: ElevatedExecPolicy;
  readonly injectionWrite: ToolPolicy;
  readonly trustClamp: TrustClampPolicy;
  readonly personalRead: PersonalReadPolicy;
  readonly personalWrite: PersonalWritePolicy;
  readonly protectedConfigHooks: ProtectedConfigHooksPolicy;
  readonly pathBoundary: PathBoundaryPolicy;
  readonly deleteGuard: DeleteGuardPolicy;
  readonly workspaceRules: WorkspaceRulesPolicy;
  readonly managedNames: ToolPolicy;
}

/**
 * What one pre-check found: a refusal (its reason, the path rule that decided it, and the fields its
 * `tool_policy.denied` log adds), an `ask` to **hold** until the whole chain has passed, or `null` (pass).
 *
 * Only the path boundary holds: an approval window for a call that a later check denies would be a lie
 * (Phase B D-B3, spec PM-07), so the ask is returned only after every later judgment passed.
 */
type PreCheckOutcome =
  | {
      readonly reason: string;
      readonly rule?: PathTierRule;
      readonly logFields?: Readonly<Record<string, unknown>>;
    }
  | { readonly hold: PolicyDecision }
  | null;

type PreCheck = {
  readonly layer: PolicyLayer;
  /**
   * What this check keeps, as rows of the protection ledger, or why it is not a protection (T-1770). Required, so a
   * new check cannot be added without saying which layer backs it. It only describes: no verdict reads it.
   */
  readonly ledger: PreCheckLedgerLink;
  run(context: PolicyContext, policies: PreCheckPolicies): PreCheckOutcome;
};

/**
 * The pre-check chain. **Array order is judgment order** — the first refusal wins, and the engine writes the
 * one `tool_policy.denied` log and the deny decision for it. The order and why it is this order: the
 * comment above `LayeredToolPolicyEngineOptions`.
 */
const PRE_CHECKS: readonly PreCheck[] = [
  {
    // Cannot be overridden by any layer.
    layer: "elevated-exec",
    ledger: {
      protections: [
        "privilege-raise",
        "disk-device-write",
        "disk-device-write-opened",
        "writable-area-command",
        "download-and-run",
        "fork-bomb",
        "format-or-shutdown",
        "outside-write",
      ],
    },
    run(context, p) {
      const execClass = p.elevatedExec.classify(context);
      if (!execClass) return null;
      return {
        reason: execClass === "file-delete" ? RM_DENY_REASON : ELEVATED_DENY_REASON,
        logFields: { command: context.command },
      };
    },
  },
  {
    // Blocks high-severity injection in writes to managed files, active skill files and repo docs (WS-2).
    layer: "injection-write",
    ledger: { protections: ["managed-file-content", "skill-file-content", "repo-doc-content"] },
    run: (context, p) =>
      p.injectionWrite.check(context) === "deny"
        ? { reason: ENGINE_COPY.injectionWrite, logFields: { channel: context.channelId } }
        : null,
  },
  {
    // Low input-trust sessions lose the changing tools whatever the global rules allow (D16).
    layer: "trust-clamp",
    ledger: {
      notProtection: "lowers what a session may use, by its trust and the tool's name; it never reads the command",
    },
    run: (context, p) =>
      p.trustClamp.check(context) === "deny"
        ? {
            reason: TRUST_CLAMP_DENY_REASON[trustOf(context).trust],
            logFields: { ...trustFields(context), channel: context.channelId },
          }
        : null,
  },
  {
    // `personalReadAllowed`: only the owner talking live (not when output can reach a third party, not for a
    // scheduled run) (2nd line). Two different reasons: the model repeats the text to the user, so it must
    // name the real cause.
    layer: "personal-read",
    ledger: { protections: ["read-personal", "write-personal"] },
    run: (context, p) =>
      p.personalRead.check(context) === "deny"
        ? {
            reason:
              trustOf(context).reach === "owner-only"
                ? ENGINE_COPY.personalReadScheduled
                : ENGINE_COPY.personalReadThirdParty,
            logFields: { ...trustFields(context), channel: context.channelId },
          }
        : null,
  },
  {
    // Personal-layer changes only from the owner's live input (not reads' axis).
    layer: "personal-write",
    ledger: { protections: ["write-personal"] },
    run: (context, p) =>
      p.personalWrite.check(context) === "deny"
        ? {
            reason: ENGINE_COPY.personalWriteNotLive,
            logFields: { ...trustFields(context), channel: context.channelId },
          }
        : null,
  },
  {
    // Protected set (config·hooks·tool-policy) — self-modification defense (G1), always on.
    layer: "protected-config-hooks",
    ledger: { protections: ["write-carved-out"] },
    run(context, p) {
      const target = p.protectedConfigHooks.classify(context);
      if (!target) return null;
      return {
        reason: protectedTargetDenyReason(target),
        logFields: { target, channel: context.channelId },
      };
    },
  },
  {
    // Grade of declared paths. `ask` is **held**; the chain is checked to the end (Phase B D-B3).
    // The policy sets its own per-rule reason; the engine keeps it and the rule as they are.
    layer: "path-boundary",
    ledger: { protections: ["path-rules", "outside-write"] },
    run(context, p) {
      const boundary = p.pathBoundary.decide(context);
      if (boundary.verdict === "ask") return { hold: boundary };
      if (boundary.verdict !== "deny") return null;
      return {
        reason: boundary.reason,
        ...(boundary.rule === undefined ? {} : { rule: boundary.rule }),
        // Paths are not logged: the reason is injected into the model as a tool result,
        // and logs are another surface for leaking personal paths. Only the count is recorded.
        logFields: { declaredPaths: context.paths?.length ?? 0, channel: context.channelId },
      };
    },
  },
  {
    // Protected targets cannot be deleted even inside the boundary, and critical paths cannot be deleted or
    // moved away through the shell either.
    layer: "delete-guard",
    ledger: {
      protections: [
        "critical-removal",
        "critical-removal-granted",
        "home-removal",
        "temp-zone-root-removal",
        "skeleton-removal",
        "archive-content-deletion",
      ],
    },
    run(context, p) {
      const rule = p.deleteGuard.denyingRule(context);
      if (rule === null) return null;
      return { reason: DELETE_GUARD_DENY_REASON[rule], logFields: { channel: context.channelId } };
    },
  },
  {
    // Home skeleton (spec WM-03). Denies without asking (PM-02).
    layer: "workspace-rules",
    ledger: { protections: ["skeleton-removal", "archive-content-deletion", "managed-file-content"] },
    run(context, p) {
      const rule = p.workspaceRules.classify(context);
      if (!rule) return null;
      return { reason: WORKSPACE_RULE_DENY_REASON[rule], logFields: { rule, channel: context.channelId } };
    },
  },
  {
    // A managed-file call whose project's held skeleton names cannot be read (T-1718). Last: it reads a record.
    layer: "managed-names",
    ledger: { protections: ["managed-file-content"] },
    run: (context, p) =>
      p.managedNames.check(context) === "deny"
        ? { reason: ENGINE_COPY.managedNamesUnreadable, logFields: { channel: context.channelId } }
        : null,
  },
];

type NamedLedgerLink = { readonly name: PolicyLayer; readonly ledger: PreCheckLedgerLink };

/** Each pre-check's name and ledger link, taken from `PRE_CHECKS` so the names are written once. Read by the test. */
export const PRE_CHECK_LEDGER_LINKS: readonly NamedLedgerLink[] = PRE_CHECKS.map(({ layer, ledger }) => ({
  name: layer,
  ledger,
}));

export class LayeredToolPolicyEngine implements ToolPolicy {
  private readonly globalLayer: ToolPolicy;
  private readonly logger: StructuredLogger | undefined;
  private readonly policies: PreCheckPolicies;

  constructor(options: LayeredToolPolicyEngineOptions) {
    this.globalLayer = options.globalLayer;
    this.logger = options.logger;
    this.policies = {
      elevatedExec: options.elevatedExecPolicy,
      injectionWrite: options.injectionWritePolicy,
      pathBoundary: options.pathBoundaryPolicy,
      deleteGuard: options.deleteGuardPolicy,
      managedNames: options.managedNamesPolicy,
      personalRead: options.personalReadPolicy ?? new PersonalReadPolicy(),
      trustClamp: options.trustClampPolicy ?? new TrustClampPolicy(),
      personalWrite: options.personalWritePolicy ?? new PersonalWritePolicy(),
      protectedConfigHooks: options.protectedConfigHooksPolicy ?? new ProtectedConfigHooksPolicy(),
      workspaceRules: options.workspaceRulesPolicy ?? new WorkspaceRulesPolicy(),
    };
  }

  /**
   * `decide()` owns the judgment chain; this method only narrows the result.
   *
   * Duplicating the chain in two places would let the two methods reach different verdicts,
   * which is a security defect. Keep the delegation.
   */
  check(context: PolicyContext): PolicyVerdict {
    // `ask` is a deny in the two-value check, so callers unaware of approval do not silently allow.
    return this.decide(context).verdict === "allow" ? "allow" : "deny";
  }

  decide(context: PolicyContext): PolicyDecision {
    let pendingAsk: PolicyDecision | undefined;
    for (const check of PRE_CHECKS) {
      const outcome = check.run(context, this.policies);
      if (outcome === null) continue;
      if ("hold" in outcome) {
        pendingAsk = outcome.hold;
        continue;
      }
      this.logger?.info("tool_policy.denied", {
        tool: context.toolName,
        layer: check.layer,
        ...outcome.logFields,
      });
      return deny(check.layer, outcome.reason, outcome.rule);
    }

    // The global layer (`tool-policy.yaml` `rules`). The profile layer after it was retired (T-1506).
    if (this.globalLayer.check(context) === "deny") {
      this.logger?.info("tool_policy.denied", { tool: context.toolName, layer: "global" });
      return deny("global", fillTemplate(ENGINE_COPY.layerDenied, { layer: "global" }));
    }

    // Ask only when every judgment passed and the only remaining item is approval for an outside path.
    return pendingAsk ?? { verdict: "allow" };
  }
}
