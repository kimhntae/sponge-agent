/**
 * app/security/web-address-gate.ts
 *
 * The one place that asks before a tool opens a web address that first appeared after web text was read (spec PM-33).
 * `web_fetch` (and every redirect to another site), the shell and the schedule tools call `authorize` before they act;
 * the verdict itself is `core/security/web-address-access.ts`. This file holds what the verdict needs and the window:
 *
 * - **Where addresses came from** (`WebAddressOrigins`), one per conversation. Rebuilt from the whole saved record
 *   once, at the first question, and kept current by `recordAppended`, which the transcript writer calls for every
 *   line. A restart, a resume or `/compact` therefore changes nothing. A record that cannot be read whole counts as
 *   one that held web text.
 * - **What was refused in this run**: the same site is not asked again in the run, whichever tool tries it. A next
 *   message is a new run. An address the user types meanwhile opens, as the verdict reads the user's words first.
 * - **One window at a time per run.** The model can call tools in parallel, and a channel closes an open window as
 *   refused when a second one arrives. A waiting call is judged again when its turn comes, so one answer covers the
 *   calls behind it.
 *
 * An answer for a session or for good is recorded in `WebGrantStore`. A command with several sites asks for each, and
 * one refusal refuses the whole command.
 */
import {
  APPROVAL_DOMAIN_SCOPES,
  APPROVAL_SCOPES,
  isDomainChoice,
  scopeOfDomainChoice,
  type ApprovalChoice,
  type ApprovalResult,
} from "../../contracts/security/approval.js";
import type { TranscriptEntryShape } from "../../contracts/runtime.js";
import type { WebAddressGatePort, WebAddressSession } from "../../contracts/security/web-address-gate.js";
import type { WebAddressOrigin, WebAddressOutcome, WebAddressRequest, WebAddressUse } from "../../contracts/security/web-grants.js";
import { stripMcpPrefix } from "../../core/mcp/tool-name.js";
import { approvalAddress, approvalCommand, approvalSite } from "../../core/security/approval-display.js";
import { decideWebAddress, webAddressesAsked, type WebAddressVerdict } from "../../core/security/web-address-access.js";
import { emptyOrigins, foldOrigins, markUnreadable, type WebAddressOrigins } from "../../core/security/web-address-origins.js";
import { errorMessage } from "../../contracts/errors.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { WebGrantStore } from "./web-grant-store.js";

/** Conversations whose origins are kept in memory; an older one is read from its record again. */
const MAX_CONVERSATIONS = 32;

type RunState = { readonly id: string | undefined; readonly refused: Set<string>; tail: Promise<void> };
type ConversationState = { readonly origins: WebAddressOrigins; readonly ready: Promise<void>; run: RunState };

export type WebAddressGateOptions = {
  readonly grants: WebGrantStore;
  /** The whole saved record of a conversation, and whether every line of it could be read. */
  readonly loadRecord: (
    sessionKey: string,
    sessionId: string,
  ) => Promise<{ readonly entries: readonly TranscriptEntryShape[]; readonly complete: boolean }>;
  /** Whether a tool's results hold text written by someone else (`tool-capability-tables.ts`). */
  readonly carriesOthersText: (toolName: string) => boolean;
  readonly logger?: StructuredLogger;
};

export class WebAddressGate implements WebAddressGatePort {
  private readonly conversations = new Map<string, ConversationState>();

  constructor(private readonly options: WebAddressGateOptions) {}

  /** Called for every line written to a conversation's record. A conversation nobody asked about is read when asked. */
  recordAppended(sessionKey: string, sessionId: string, entry: TranscriptEntryShape): void {
    const state = this.conversations.get(conversationKey(sessionKey, sessionId));
    if (state !== undefined) this.fold(state.origins, entry);
  }

  authorize(session: WebAddressSession, request: WebAddressRequest): Promise<WebAddressOutcome> {
    if (request.uses.length === 0 || !webAddressesAsked(session.getTrust().trust)) return Promise.resolve({ ok: true });
    const state = this.stateOf(session);
    const runId = session.getRunId();
    // Only calls of one run wait for each other: a run that ended can leave its window open until it times out.
    if (state.run.id !== runId) state.run = { id: runId, refused: new Set(), tail: Promise.resolve() };
    const run = state.run;
    const outcome = run.tail.then(() => this.judge(session, request, state, run));
    run.tail = outcome.then(
      () => undefined,
      () => undefined,
    );
    return outcome;
  }

  private async judge(
    session: WebAddressSession,
    request: WebAddressRequest,
    state: ConversationState,
    run: RunState,
  ): Promise<WebAddressOutcome> {
    await state.ready;
    const verdictOf = (use: WebAddressUse): WebAddressVerdict =>
      decideWebAddress({
        use,
        trust: session.getTrust().trust,
        origins: state.origins,
        grants: this.options.grants.view(session.key),
        refused: run.refused,
      });
    // A site refused earlier refuses the call before the user is asked about the others in it.
    const before = request.uses.find((use) => verdictOf(use).kind === "refused-before");
    if (before !== undefined) return { ok: false, reason: "denied-before", site: before.site };

    let unsaved = false;
    for (const site of new Set(request.uses.map((use) => use.site))) {
      // Judged here, not above: the answer for one site ("the whole domain") can cover the next.
      const asked = request.uses.filter((use) => use.site === site && verdictOf(use).kind === "ask");
      const first = asked[0];
      if (first === undefined) continue;
      const verdict = verdictOf(first);
      const domain = verdict.kind === "ask" ? verdict.domain : null;
      const answer = await this.ask(session, request, site, asked, domain, state.origins);
      this.options.logger?.info("web_address.approval", { sessionKey: session.key, toolName: request.toolName, answer });
      if (answer === "deny" || answer === "unanswered") {
        run.refused.add(site);
        return { ok: false, reason: answer === "deny" ? "denied" : "unanswered", site };
      }
      if (answer === "unavailable") return { ok: false, reason: "unavailable", site };
      if (!this.record(session, site, domain, answer)) unsaved = true;
    }
    return unsaved ? { ok: true, unsaved: true } : { ok: true };
  }

  private ask(
    session: WebAddressSession,
    request: WebAddressRequest,
    site: string,
    uses: readonly WebAddressUse[],
    domain: string | null,
    origins: WebAddressOrigins,
  ): Promise<ApprovalResult> {
    return session.requestApproval({
      kind: "web-address",
      toolName: request.toolName,
      mode: "read",
      scopes: [...APPROVAL_SCOPES, ...(domain !== null ? APPROVAL_DOMAIN_SCOPES : [])],
      webAddress: {
        // The page's and the model's text, written so that nothing in it hides or reads as a line of the window.
        site: approvalSite(site),
        addresses: [...new Set(uses.map((use) => approvalAddress(use.url)))],
        from: originOf(request, uses, origins),
        ...(domain !== null ? { domain: approvalSite(domain) } : {}),
        ...(request.command !== undefined ? { command: approvalCommand(request.command) } : {}),
        ...(request.forSchedule ? { purpose: "schedule" as const } : {}),
      },
    });
  }

  /** Records a lasting answer. False when it could not be saved; the call still goes on, as the user said yes to it. */
  private record(session: WebAddressSession, site: string, domain: string | null, answer: ApprovalChoice): boolean {
    const via = session.getChannelType();
    if (isDomainChoice(answer)) {
      const grant = domain === null ? { site, domain: false } : { site: domain, domain: true };
      return this.options.grants.add(session.key, grant, scopeOfDomainChoice(answer), via);
    }
    if (answer !== "session" && answer !== "persistent") return true;
    return this.options.grants.add(session.key, { site, domain: false }, answer, via);
  }

  private stateOf(session: WebAddressSession): ConversationState {
    const conversation = session.getConversation();
    const run: RunState = { id: undefined, refused: new Set(), tail: Promise.resolve() };
    if (conversation === undefined) {
      // No conversation to read: nothing says that no web text was read.
      const origins = emptyOrigins();
      markUnreadable(origins);
      return { origins, ready: Promise.resolve(), run };
    }
    const key = conversationKey(conversation.sessionKey, conversation.sessionId);
    const known = this.conversations.get(key);
    const state = known ?? this.load(conversation, run);
    // The latest used goes last; the first is dropped when there are too many.
    this.conversations.delete(key);
    this.conversations.set(key, state);
    const oldest = this.conversations.size > MAX_CONVERSATIONS ? this.conversations.keys().next().value : undefined;
    if (oldest !== undefined) this.conversations.delete(oldest);
    return state;
  }

  private load(conversation: { readonly sessionKey: string; readonly sessionId: string }, run: RunState): ConversationState {
    const origins = emptyOrigins();
    const ready = this.options.loadRecord(conversation.sessionKey, conversation.sessionId).then(
      ({ entries, complete }) => {
        for (const entry of entries) this.fold(origins, entry);
        if (!complete) markUnreadable(origins);
      },
      (error: unknown) => {
        this.options.logger?.warn("web_address.record_unreadable", { sessionKey: conversation.sessionKey, error: errorMessage(error) });
        markUnreadable(origins);
      },
    );
    return { origins, ready, run };
  }

  private fold(origins: WebAddressOrigins, entry: TranscriptEntryShape): void {
    // The MCP bridge's names are the same tools.
    const named = entry.role === "tool" ? { ...entry, toolName: stripMcpPrefix(entry.toolName) } : entry;
    foldOrigins(origins, named, this.options.carriesOthersText);
  }
}

function conversationKey(sessionKey: string, sessionId: string): string {
  return `${sessionKey}\n${sessionId}`;
}

/** `page` only when every address is one the read text held: one made by the agent is the one to look at. */
function originOf(request: WebAddressRequest, uses: readonly WebAddressUse[], origins: WebAddressOrigins): WebAddressOrigin {
  if (request.redirected) return "redirect";
  return uses.every((use) => use.key !== undefined && origins.onPages.has(use.key)) ? "page" : "agent";
}
