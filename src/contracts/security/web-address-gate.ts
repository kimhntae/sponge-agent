/**
 * contracts/security/web-address-gate.ts
 *
 * The port through which the tools reach the web address question (spec PM-33): what it needs from the session, and
 * the call itself. Apart from `web-grants.ts` because it speaks in approval requests, and `approval.ts` reads
 * `web-grants.ts` for where an address came from — one file for both would make the two import each other.
 */
import type { ChannelType } from "../channels/chat-type.js";
import type { SessionTrust } from "../projects/context.js";
import type { StoreSessionKey } from "../routing/store-session-key.js";
import type { ApprovalRequest, ApprovalResult } from "./approval.js";
import type { WebAddressOutcome, WebAddressRequest } from "./web-grants.js";

/** What the verdict needs from the session a tool runs in, read when the tool is called. */
export type WebAddressSession = {
  readonly key: StoreSessionKey;
  readonly getTrust: () => SessionTrust;
  readonly getRunId: () => string | undefined;
  readonly getChannelType: () => ChannelType;
  readonly getConversation: () => { readonly sessionKey: string; readonly sessionId: string } | undefined;
  readonly requestApproval: (request: ApprovalRequest) => Promise<ApprovalResult>;
};

/** Implemented by `app/security/web-address-gate.ts`. Kept here so the tools do not import app. */
export interface WebAddressGatePort {
  authorize(session: WebAddressSession, request: WebAddressRequest): Promise<WebAddressOutcome>;
}
