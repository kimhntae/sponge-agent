/**
 * app/security/policies/path-boundary-policy.ts
 *
 * The path-boundary pre-check: the tier (free, ask, hard) of every path a file tool declares, against the
 * session boundary. In-memory; its only side effect is the injected logger.
 */
import type {
  PolicyContext,
  PolicyDecision,
  PolicyVerdict,
  ToolPolicy,
} from "../../../contracts/security/tool-policy.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { pathsForLog } from "../../../core/security/home-prefix.js";
import { decidePathAccess } from "../../../core/security/path-boundary.js";
import { decidePathTier, hardDenyReason } from "../../../core/security/path-tier.js";
import { APPROVAL_DENY_REASON } from "../../../contracts/security/approval.js";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import type { PathAccess } from "../../../contracts/security/path-access.js";
import { deny } from "./policy-decision.js";

/** Denial sentences live in `contracts/model-copy/deny.json`, under the engine's section. */
const ENGINE_COPY = MODEL_COPY.deny.engine;

/**
 * Judges whether the paths declared by a file tool are inside the session kernel boundary.
 *
 * It **distinguishes** three states; mixing them would hide the cause during operation:
 *
 * | State | Verdict | Meaning |
 * |---|---|---|
 * | `paths === undefined` | allow | Not a file tool (bash, web) |
 * | `paths.length === 0` | **deny** | A file tool that failed to extract any path: a developer error |
 * | `sandbox === undefined` | **deny** | Boundary not assembled: an assembly defect, fail-closed |
 *
 * The third state is unreachable in production because the gateway always injects the boundary input, and the
 * boundary is computed regardless of settings. The user's former `sandbox.enabled:false` was abolished on
 * 2026-09-26. When that setting fell into this branch, it opened even the sealed zones (spec PM-06). It now
 * denies like the other two defect states, so an assembly that forgets the boundary fails loudly (a warn log)
 * instead of running with a defense that does not exist.
 *
 * ⚠️ **"The platform does not support it" no longer reaches the third state** (2026-09-18).
 * Previously, kernel availability blocked boundary creation, so on non-macOS this **silently fail-opened**;
 * the user turning it off and the platform being unable to do it were merged into the same `undefined`.
 * Now the path-judgment boundary is computed regardless of OS, so `reason` has no such cause.
 *
 * ⚠️ This judgment is **not a kernel boundary.** In-process tools
 * do not go through the kernel sandbox (`sandbox-exec`);
 * this policy is the first line for file tools, **on every platform and under every setting**.
 */
export class PathBoundaryPolicy implements ToolPolicy {
  /**
   * `homeDir` is the base for the home-relative paths in the denied logs. Without it those logs carry
   * the rule only — a path cannot be collapsed, and the full path is not logged in its place.
   */
  constructor(
    private readonly logger?: StructuredLogger,
    private readonly homeDir?: string,
  ) {}

  /** The `targets` log field for the paths a decision was about; empty without a home to collapse against. */
  private targetsField(accesses: readonly PathAccess[]): { targets?: string[] } {
    return this.homeDir ? { targets: pathsForLog(accesses.map((a) => a.path), this.homeDir) } : {};
  }

  /** Narrows to two values; `ask` becomes `deny` (callers unaware of approval must not silently allow). */
  check(context: PolicyContext): PolicyVerdict {
    return this.decide(context).verdict === "allow" ? "allow" : "deny";
  }

  /**
   * Three-tier judgment (project-fs-boundary Phase B D-B1). With `pathGrants`, `decidePathTier` separates
   * free, ask, and hard. Without it, it falls back to the Phase A two-value judgment (`decidePathAccess`),
   * so an assembly that does not know the approval path does not leak into ask.
   *
   * The `layer` of a denial reason is attached again by the engine, but hard blocks and out-of-boundary cases
   * (no surface, repository failure) need **different wording**, so the reason is set here (D-B9: the model
   * must tell "a path that approval cannot open" apart so that it does not retry).
   */
  decide(context: PolicyContext): PolicyDecision {
    if (context.paths === undefined) return { verdict: "allow" };
    if (context.paths.length === 0) {
      return deny("path-boundary", ENGINE_COPY.pathBoundaryNoPaths);
    }
    if (!context.sandbox) {
      // Fail closed: with no boundary the sealed zones would open too (spec PM-06). The log is a warn because
      // production assembly always injects the boundary, so seeing this means an assembly defect.
      this.logger?.warn("path_boundary.denied", {
        tool: context.toolName,
        rule: "boundary-unassembled",
      });
      return deny("path-boundary", ENGINE_COPY.pathBoundaryUnassembled);
    }
    if (!context.pathGrants) {
      const decision = decidePathAccess(context.paths, context.sandbox);
      if (decision.ok) return { verdict: "allow" };
      this.logger?.info("path_boundary.denied", {
        tool: context.toolName,
        rule: decision.rule,
        ...this.targetsField(context.paths),
      });
      return deny("path-boundary", ENGINE_COPY.pathBoundaryOutside);
    }
    const asks: PathAccess[] = [];
    for (const access of context.paths) {
      const tier = decidePathTier(access, context.sandbox, context.pathGrants);
      if (tier.tier === "hard") {
        // The rule identifier and the home-collapsed path that hit it (the log says which path was refused).
        this.logger?.info("path_boundary.denied", {
          tool: context.toolName,
          rule: tier.rule,
          ...this.targetsField([access]),
        });
        // Per-rule reason: the model must tell "not allowed here" from "sealed; approval cannot open it".
        // An owner session also gets the path as the model named it; the log keeps the judged path.
        return deny("path-boundary", hardDenyReason(tier.rule, context.pathGrants, access.asWritten), tier.rule);
      }
      if (tier.tier === "ask") asks.push(access);
      // Allowed without asking due to bypass (spec PM-14). The verdict must flow through as allow,
      // so it does not return; only an audit log is written. Paths are omitted from this one.
      if (tier.rule === "bypass") {
        this.logger?.info("path_boundary.bypassed", { tool: context.toolName, mode: access.mode });
      }
    }
    if (asks.length === 0) return { verdict: "allow" };
    if (context.pathGrants.degraded) {
      this.logger?.info("path_boundary.denied", {
        tool: context.toolName,
        rule: "grants-unreadable",
        ...this.targetsField(asks),
      });
      // The asked paths are all outside paths; the rule says so for the cron precheck.
      return deny("path-boundary", APPROVAL_DENY_REASON.degraded, "outside");
    }
    return { verdict: "ask", paths: asks };
  }
}
