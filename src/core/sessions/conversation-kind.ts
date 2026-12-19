/**
 * core/sessions/conversation-kind.ts
 *
 * Which kind of conversation a seat starts (`ConversationKind`), decided from the seat's key and trust at
 * the moment the conversation is made. Only `owner-direct` conversations join the owner's list that other
 * seats attach to and that `/resume` offers across channels, so this is a trust decision: it uses the same
 * inputs as bypass eligibility (`can-enable-bypass.ts` — live owner and a main/other key) and falls to the
 * narrow side when the trust is unknown. A group, another person's chat, a scheduled run or a sub-agent
 * never lands in the owner's list.
 */
import type { ConversationKind } from "../../contracts/sessions/conversation-list-file.js";
import type { SessionTrust } from "../../contracts/projects/context.js";
import { describeSessionKey } from "../routing/session-key-view.js";
import type { StoreSessionKey } from "../routing/session-key.js";
import { isTrustRoot } from "../routing/session-trust.js";

export function conversationKindOf(seatKey: StoreSessionKey, trust: SessionTrust | undefined): ConversationKind {
  const { kind } = describeSessionKey(seatKey);
  if (kind === "cron") return "cron";
  if (kind === "subagent" || kind === "acp") return "subagent";
  return trust !== undefined && isTrustRoot(trust.trust) ? "owner-direct" : "third-party";
}
