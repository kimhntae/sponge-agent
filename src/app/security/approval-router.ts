/**
 * app/security/approval-router.ts
 *
 * The **only** router for approval requests on paths outside the project
 * (project-fs-boundary Phase B D-B4, spec PM-05·PM-11).
 *
 * The file tools and bash share the same router. Previously only bash's `onConfirm` split Telegram
 * from WS in the gateway assembly, and the file tools had no approval path. With two copies, a
 * security rule such as "topic B presses topic A's approval" would be enforced on only one side.
 *
 * The per-channel surfaces (Telegram buttons, WS dialogs) are **injected as functions** by the
 * assembly. This module owns only the rules that are independent of channel: a kind offers only the choices the
 * kind table allows, no surface means `unavailable`, an answer outside the offered scopes means deny, and a throw or
 * timeout means `unanswered`.
 *
 * A request that ended without an answer is not reported as the user's denial (T-1929): the consumers treat both
 * alike (nothing runs, nothing is recorded), but the model is told which one happened, so it never tells the user
 * that the request may have timed out after the user pressed deny. Only the router can say nobody answered —
 * it keeps the deadline — and a surface's answer type cannot hold `unanswered`, so a tampered button falls into the
 * offered-scope check below and becomes `deny`.
 *
 * The deadline lives here and nowhere else (T-298). When the router gives up without an answer (timeout,
 * or the surface's promise failed), it aborts the signal it handed the surface, so the surface closes its
 * window — otherwise a CLI dialog or Telegram buttons would stay on screen for a request nobody waits for.
 */
import {
  APPROVAL_TIMEOUT_MS,
  approvalPathCount,
  offeredChoices,
  type ApprovalAnswer,
  type ApprovalContext,
  type ApprovalPort,
  type ApprovalRequest,
  type ApprovalResult,
} from "../../contracts/security/approval.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import { errorMessage } from "../../contracts/errors.js";

/**
 * Channel surface. Returning `undefined` means "this session has no such surface", so the router
 * moves on to the next one. Returning a Promise makes that surface responsible for the answer.
 *
 * `signal` aborts when the request ended without an answer (timeout or failure): the surface closes its
 * window and settles its promise. It is not aborted after an answer; closing the other windows then stays
 * the surface's own job. Surfaces keep no timer of their own.
 */
export type ApprovalSurface = (
  request: ApprovalRequest,
  context: ApprovalContext,
  signal: AbortSignal,
) => Promise<ApprovalAnswer> | undefined;

export function createApprovalRouter(options: {
  /** Tries each surface in order; if the previous one returns `undefined`, moves on to the next. */
  surfaces: readonly ApprovalSurface[];
  logger?: StructuredLogger;
  timeoutMs?: number;
}): ApprovalPort {
  const timeoutMs = options.timeoutMs ?? APPROVAL_TIMEOUT_MS;
  return {
    async request(asked, context): Promise<ApprovalResult> {
      // How far a kind may reach is the kind table's call (T-1534): a once-only kind offers `once` whatever its
      // producer sent, and the surfaces and the answer check below all see this narrowed list. A request with nothing
      // to narrow reaches the surfaces as the very object the producer built.
      const offered = offeredChoices(asked.kind, asked.scopes);
      const request: ApprovalRequest = offered.length === asked.scopes.length ? asked : { ...asked, scopes: offered };
      let pending: Promise<ApprovalAnswer> | undefined;
      const ended = new AbortController();
      try {
        for (const surface of options.surfaces) {
          pending = surface(request, context, ended.signal);
          if (pending) break;
        }
      } catch (error) {
        options.logger?.warn("path_boundary.approval_failed", {
          sessionKey: context.sessionKey,
          error: errorMessage(error),
        });
        return "unanswered";
      }
      if (!pending) {
        // Paths are not logged, only the reason, kind, and count.
        options.logger?.info("path_boundary.ask_no_surface", {
          sessionKey: context.sessionKey,
          channelType: context.channelType,
          kind: request.kind,
          paths: approvalPathCount(request),
        });
        return "unavailable";
      }

      let timer: NodeJS.Timeout | undefined;
      // Whether the deadline passed is remembered here, not read from the race's winner: aborting the signal makes
      // a surface close its window and settle its own promise (the WS dialog settles as `deny`) in the same tick, and
      // that settlement can win the race. A surface's value — even the text "unanswered" from a tampered button —
      // never stands for "nobody answered"; it goes through the offered-scope check below.
      let expired = false;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          options.logger?.info("path_boundary.approval_timeout", { sessionKey: context.sessionKey });
          expired = true;
          ended.abort();
          resolve();
        }, timeoutMs);
        timer.unref?.();
      });
      let answer: ApprovalAnswer | void;
      try {
        answer = await Promise.race([pending, timeout]);
      } catch (error) {
        options.logger?.warn("path_boundary.approval_failed", {
          sessionKey: context.sessionKey,
          error: errorMessage(error),
        });
        ended.abort();
        return "unanswered";
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (expired || answer === undefined) return "unanswered";
      // An answer outside the offered scopes (old client or tampered callback) is rejected; it never widens.
      if (answer !== "deny" && answer !== "unavailable" && !request.scopes.includes(answer)) {
        options.logger?.warn("path_boundary.approval_scope_rejected", { sessionKey: context.sessionKey });
        return "deny";
      }
      return answer;
    },
  };
}
