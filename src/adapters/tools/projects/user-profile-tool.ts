/**
 * adapters/tools/projects/user-profile-tool.ts
 *
 * `user_profile_update` — the **only** route by which the agent changes the user profile
 * (`USER.md` in the shared zone, spec PM-20).
 *
 * The profile is loaded into every project, so it is the one write that crosses project isolation:
 * one contaminated line would follow the user into every session. That is why the route is this
 * narrow, and why every refusal below leaves the file untouched.
 *
 * **No path argument**: the file is fixed. **No bypass input**: `/bypass` cannot skip the approval
 * window here, because this tool never learns whether bypass is on.
 *
 * ## One call, in order
 *
 *  1. Session check — only the owner's own 1:1 conversation (`live-owner`), read **at call time**.
 *     The tool is also unregistered and policy-denied elsewhere; this third check keeps the route
 *     closed in an assembly that forgot both, since a change written at once never reaches an
 *     approval surface that would have refused it.
 *  2. Input and shape (`contracts`, `core/projects/user-profile.ts`), and the injection scan with the
 *     same function and threshold as writes to managed files.
 *  3. Plan the one-line change against the file as it is now.
 *  4. A slot written at once: a notice route must exist (a change nobody is told about is not made),
 *     then the new value of the two free-text slots goes to the verifier. Anything but `"ok"` —
 *     another value, a throw, a timeout, no verifier — **raises the change to the approval window**
 *     instead of writing it or refusing it.
 *  5. A slot that needs approval, or a raised one: the approval window, scope `once` only, so no
 *     earlier approval ever covers a later change.
 *  6. Read the file again. If it is not what the plan was made from (the user edited it by hand while
 *     the verifier or the window was pending), nothing is written.
 *  7. Write, log, and — when no window showed it — tell the user what changed.
 *
 * Logs carry the slot and the outcome, never the content.
 */
import type { Locale } from "../../../contracts/config/locale.js";
import type { NoticeCallback } from "../../../contracts/execution.js";
import { NARROWEST_TRUST, type SessionTrust } from "../../../contracts/projects/context.js";
import type { StoreSessionKey } from "../../../contracts/routing/store-session-key.js";
import {
  USER_PROFILE_UPDATED_NOTICE_KIND,
  UserProfileUpdateInputSchema,
  parseUserProfileUpdateInput,
  type UserProfileStorePort,
  type UserProfileUpdate,
  type UserProfileVerifiedSlot,
  type UserProfileVerifier,
} from "../../../contracts/projects/user-profile.js";
import {
  ONCE_ONLY_CHOICES,
  type ApprovalRequest,
  type ApprovalResult,
  type ProfileLineChange,
} from "../../../contracts/security/approval.js";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import type { Tool } from "../../../contracts/tools/registry.js";
import { realTimeTimer, type AwakeTimer } from "../../../platform/clock/wake-signal.js";
import { defineTool, implementTool, toolFailure } from "../define-tool.js";
import {
  USER_PROFILE_LANGUAGE_TONE_MAX_CHARS,
  USER_PROFILE_MAX_FREE_LINES,
  USER_PROFILE_MAX_LINES,
  USER_PROFILE_MAX_LINE_CHARS,
  USER_PROFILE_NAME_MAX_CHARS,
} from "../../../core/projects/file-contracts.js";
import { INITIAL_USER_PROFILE, planUserProfileUpdate } from "../../../core/projects/user-profile.js";
import { fillTemplate } from "../../../core/text/template.js";
import { scanUntrustedContent } from "../../../core/security/untrusted-content-scanner.js";
import { approvalLine } from "../../../core/security/approval-display.js";
import { trustCapabilities } from "../../../core/security/trust-capabilities.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { userProfileUpdatedNotice } from "./user-profile-text.js";
import { errorMessage } from "../../../contracts/errors.js";

export const USER_PROFILE_UPDATE_TOOL_NAME = "user_profile_update";

/** How long the verifier may take before the change is raised to the approval window instead. */
export const USER_PROFILE_VERIFY_TIMEOUT_MS = 20_000;

/**
 * The definition's parser is the whole input rule (`parseUserProfileUpdateInput` — the schema, then the fields each
 * slot and action take), so the funnel refuses a call whose fields do not fit, in the shared sentence, before any
 * trust check or approval (T-1548).
 */
export const USER_PROFILE_UPDATE_TOOL = defineTool(
  USER_PROFILE_UPDATE_TOOL_NAME,
  fillTemplate(MODEL_COPY.tools.user_profile_update, {
    maxLines: USER_PROFILE_MAX_LINES,
    maxLineChars: USER_PROFILE_MAX_LINE_CHARS,
    maxFreeLines: USER_PROFILE_MAX_FREE_LINES,
    nameMaxChars: USER_PROFILE_NAME_MAX_CHARS,
    languageToneMaxChars: USER_PROFILE_LANGUAGE_TONE_MAX_CHARS,
  }),
  UserProfileUpdateInputSchema,
  {
    mutates: true,
    shapesLaterSessions: true,
    schedules: false,
    readsOwnerRecords: false,
    administersProjects: false,
    opensSites: false,
    ingestsExternal: false,
    declaresPaths: false,
    probeRunsReal: false,
    sendsFiles: false,
    onlyOnChannel: null,
  },
  parseUserProfileUpdateInput,
);

/** The approval window, bound to the session by the assembly. The tool builds the request itself. */
export type RequestProfileApproval = (request: ApprovalRequest) => Promise<ApprovalResult>;

export type UserProfileToolOptions = {
  readonly store: UserProfileStorePort;
  /**
   * The conversation this tool belongs to. A value, not a getter: the tool is built per session
   * key. Passed to the verifier so its call is billed to this conversation's project.
   */
  readonly sessionKey: StoreSessionKey;
  /**
   * The session's trust coordinates **now**. A getter: the tool outlives a run, and the
   * coordinates of a session can change. Absent or throwing means the narrowest coordinates.
   */
  readonly getTrust?: () => SessionTrust;
  /** The approval window. Absent means a change that needs approval is refused (fail-closed). */
  readonly requestApproval?: RequestProfileApproval;
  /**
   * The route that tells the user directly. A getter for the same reason as in the cron tool: the
   * callback belongs to a run. Without one, a change that would be written at once is refused.
   */
  readonly getNotice?: () => NoticeCallback | undefined;
  /** Second line for the two free-text slots written at once. Absent means they go to the window. */
  readonly verifier?: UserProfileVerifier;
  /** The display language of the notice. The tool result itself is English for every user. */
  readonly locale: Locale;
  readonly logger?: StructuredLogger;
  /** For deterministic tests. Defaults to `USER_PROFILE_VERIFY_TIMEOUT_MS`. */
  readonly verifyTimeoutMs?: number;
  /**
   * What the verifier's time limit counts (T-1564) — the gateway's wake signal. The limit bounds a model call,
   * not the user's wait, so a check the Mac slept through does not raise the change to the window on wake.
   * Absent: wall time.
   */
  readonly timer?: AwakeTimer;
};

type VerifyOutcome = "ok" | "suspect" | "error" | "timeout" | "missing";

const describeChange = (change: ProfileLineChange): string =>
  [
    ...(change.remove !== undefined ? [`removed: ${change.remove}`] : []),
    ...(change.add !== undefined ? [`added: ${change.add}`] : []),
  ].join("\n");

/**
 * The update logic stays a class (not exported) because it shares several private helpers across
 * calls; the exported surface is the `Tool` the factory below returns.
 */
class UserProfileUpdater {
  constructor(private readonly options: UserProfileToolOptions) {}

  async update(update: UserProfileUpdate, signal: AbortSignal): Promise<unknown> {
    const { store, logger } = this.options;

    if (!trustCapabilities(this.currentTrust().trust).personalWrite) {
      return this.refuse("not_owner_conversation", undefined, MODEL_COPY.results.userProfileTool.notOwner);
    }

    if ("value" in update) {
      const scan = scanUntrustedContent(update.value);
      if (scan.detected && scan.severity === "high") {
        throw this.fail("injection", update, MODEL_COPY.results.userProfileTool.injection);
      }
    }

    let before: string | undefined;
    try {
      before = store.read();
    } catch (error) {
      logger?.warn("user_profile.read_failed", { error: errorMessage(error) });
      throw this.fail("read_failed", update, MODEL_COPY.results.userProfileTool.readFailed);
    }

    const plan = planUserProfileUpdate(before ?? INITIAL_USER_PROFILE, update);
    if (plan.kind === "unchanged") return MODEL_COPY.results.userProfileTool.unchanged;
    if (plan.kind === "rejected") throw this.fail(plan.code, update, fillTemplate(MODEL_COPY.results.userProfileTool.rejectedPlan, { message: plan.message }));

    let needsApproval = plan.confirm;
    let waited = false;
    if (!needsApproval) {
      // Checked before the verifier runs: a change that could not be announced is not made, and a
      // model call for a change that will be refused anyway is wasted.
      if (!this.currentNotice()) {
        return this.refuse("no_notice_route", update, MODEL_COPY.results.userProfileTool.noNoticeRoute);
      }
      if (plan.verify) {
        waited = true;
        const outcome = await this.verify(plan.verify.slot, plan.verify.value, signal);
        // A cancelled run is not a failed check: it must not open an approval window.
        if (signal.aborted) return this.refuse("cancelled", update, MODEL_COPY.results.userProfileTool.cancelled);
        logger?.info("user_profile.verify", { slot: update.slot, verdict: outcome });
        if (outcome !== "ok") needsApproval = true;
      }
    }

    if (needsApproval) {
      const request = this.options.requestApproval;
      if (!request) {
        return this.refuse("no_approval_route", update, MODEL_COPY.results.userProfileTool.noApprovalRoute);
      }
      waited = true;
      let answer: ApprovalResult | "error";
      try {
        answer = await request({
          kind: "profile",
          toolName: USER_PROFILE_UPDATE_TOOL_NAME,
          mode: "write",
          // Shown written out (T-2039); the file gets the change as planned.
          change: {
            ...(plan.change.remove !== undefined ? { remove: approvalLine(plan.change.remove) } : {}),
            ...(plan.change.add !== undefined ? { add: approvalLine(plan.change.add) } : {}),
          },
          scopes: ONCE_ONLY_CHOICES,
        });
      } catch (error) {
        logger?.warn("user_profile.confirm_failed", { error: errorMessage(error) });
        answer = "error";
      }
      logger?.info("user_profile.confirm", { slot: update.slot, answer });
      if (answer === "unavailable") {
        return this.refuse("approval_unavailable", update, MODEL_COPY.results.userProfileTool.approvalUnavailable);
      }
      if (answer !== "once") {
        return this.refuse("approval_denied", update, MODEL_COPY.results.userProfileTool.approvalDenied);
      }
    }

    if (waited) {
      // The verifier and the window both take time, and the user edits this file by hand.
      let now: string | undefined;
      try {
        now = store.read();
      } catch (error) {
        logger?.warn("user_profile.read_failed", { error: errorMessage(error) });
        throw this.fail("read_failed", update, MODEL_COPY.results.userProfileTool.readFailedAgain);
      }
      if (now !== before) {
        throw this.fail("changed_while_waiting", update, MODEL_COPY.results.userProfileTool.changedWhileWaiting);
      }
    }

    let written: ReturnType<UserProfileStorePort["write"]>;
    try {
      written = store.write(plan.after);
    } catch (error) {
      written = { ok: false, reason: errorMessage(error) };
    }
    if (!written.ok) {
      throw this.fail("write_failed", update, MODEL_COPY.results.userProfileTool.writeFailed);
    }
    logger?.info("user_profile.updated", { slot: update.slot, via: needsApproval ? "approved" : "immediate" });

    const summary = describeChange(plan.change);
    const result = fillTemplate(MODEL_COPY.results.userProfileTool.updated, { summary });
    if (!needsApproval) {
      // The window already showed an approved change; this one the user has not seen yet.
      try {
        this.currentNotice()?.(USER_PROFILE_UPDATED_NOTICE_KIND, userProfileUpdatedNotice(this.options.locale, plan.change), {
          severity: "info",
          toolResultText: summary,
        });
      } catch (error) {
        logger?.warn("user_profile.notice_failed", { error: errorMessage(error) });
      }
      return `${result}\n${MODEL_COPY.results.userProfileTool.tellUser}`;
    }
    return result;
  }

  /** The narrowest coordinates when the getter is missing or throws (fail-closed). */
  private currentTrust(): SessionTrust {
    try {
      return this.options.getTrust?.() ?? NARROWEST_TRUST;
    } catch (error) {
      this.options.logger?.warn("user_profile.trust_unreadable", {
        error: errorMessage(error),
      });
      return NARROWEST_TRUST;
    }
  }

  private currentNotice(): NoticeCallback | undefined {
    try {
      return this.options.getNotice?.();
    } catch (error) {
      this.options.logger?.warn("user_profile.notice_failed", {
        error: errorMessage(error),
      });
      return undefined;
    }
  }

  /**
   * Runs the verifier under a time limit. Only the exact string `"ok"` is `ok`; every other outcome
   * is named so the log tells a dead verifier from a real `suspect`. A verdict that arrives after the
   * limit is ignored: the caller has already gone to the approval window.
   */
  private async verify(slot: UserProfileVerifiedSlot, value: string, signal: AbortSignal): Promise<VerifyOutcome> {
    const verifier = this.options.verifier;
    if (!verifier) return "missing";
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    let cancelTimer: (() => void) | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      cancelTimer = (this.options.timer ?? realTimeTimer).awakeTimeout(
        this.options.verifyTimeoutMs ?? USER_PROFILE_VERIFY_TIMEOUT_MS,
        () => {
          controller.abort();
          resolve("timeout");
        },
      );
    });
    try {
      // `async` turns a synchronous throw of the verifier into a rejection the catch below sees.
      const verdict: unknown = await Promise.race([(async () => verifier.verify(slot, value, this.options.sessionKey, controller.signal))(), timedOut]);
      if (verdict === "timeout") return "timeout";
      return verdict === "ok" ? "ok" : "suspect";
    } catch (error) {
      // The kind of failure only: a verifier's error text could quote the value it was given.
      this.options.logger?.warn("user_profile.verify_failed", {
        slot,
        error: error instanceof Error ? error.name : "unknown",
      });
      return "error";
    } finally {
      cancelTimer?.();
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** A "no" from the user or the trust boundary: returned, like the funnel's policy denials. */
  private refuse(reason: string, update: UserProfileUpdate | undefined, message: string): string {
    this.options.logger?.info("user_profile.rejected", { ...(update ? { slot: update.slot } : {}), reason });
    return message;
  }

  /** A change that could not be made (bad value, unreadable or unwritable file): thrown, so the call fails (T-1255). */
  private fail(reason: string, update: UserProfileUpdate | undefined, message: string): Error {
    return toolFailure(this.refuse(reason, update, message));
  }
}

export function createUserProfileTool(options: UserProfileToolOptions): Tool {
  const updater = new UserProfileUpdater(options);
  return implementTool(USER_PROFILE_UPDATE_TOOL, { execute: (input, signal) => updater.update(input, signal) });
}
