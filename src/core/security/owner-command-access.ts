/**
 * core/security/owner-command-access.ts
 *
 * Who may run an owner command (`/grants`, `/bypass`, `/structure`, `/project`, `/browser`, `/skills`) or a
 * conversation command (`/stop`, `/resume`, `/model`, the default model pick, an approval answer) on what, and who may see
 * what a channel shows only the owner (the project inbox before a run, `inbox.show`). One table for every surface:
 * before this, the same question ("is the requester the owner in a 1:1 conversation?") was answered in four
 * shapes across the Telegram adapter and three RPC handlers. Pure, no IO.
 *
 * Two conditions, both required:
 *
 *  ⓐ **Caller**. A gateway connection already passed the connection gate, and the agent cannot reach the
 *     gateway port (`core/security/sandbox-profile.ts`). A channel message:
 *     - owner commands, `resume` and `model.choose` (`/model` typed on a channel; forum topics included): the owner in a 1:1 conversation — judged `live-owner` by
 *       `resolveSessionTrust` (the owner's DM).
 *     - `inbox.show`: the verified owner (`ownerVerified`) **and** a 1:1 conversation (`live-owner`). The inbox can
 *       hold security alerts and results of other conversations, so a group the owner talks in must not see it;
 *       what was kept stays in the inbox for the owner's 1:1 (T-1683 narrowed it from "any chat").
 *     - `stop`, `model.default` and `approval.answer`: the verified owner in any chat (`ownerVerified`).
 *       Stopping a run and answering the model question the owner's own message raised widen nothing, and
 *       the owner may be talking to the bot in a group. An approval answer does widen access, but only for
 *       the request the owner's own run raised in that chat, so the check is the same: the owner, not the
 *       room (Phase B D-B8 — a third party's yes in a group must not open a path).
 *
 *  ⓑ **Target** (per command). A channel message targets its own chat, so ⓑ only adds the bypass check
 *     and the topic check of `resume` for it. A gateway connection names its target, so ⓑ is what keeps it
 *     to its own channel:
 *
 * | Command | Target condition for a gateway connection |
 * |---|---|
 * | `grants.*` | none — it cannot widen access (only lists and revokes); see `grant-handlers.ts` |
 * | `bypass.get` · `bypass.off` | none — they do not widen access |
 * | `bypass.on` | recorded channel is the local route (decision B) and `canEnableBypass` on the recorded trust |
 * | `structure` · `browser.*` | a project session key, not a scheduled run or subagent, recorded channel the local route |
 * | `project.use` · `project.create` | the binding key is a CLI binding |
 * | `project.list` · `project.delete` | none — list reads, and delete refuses the caller's own binding itself |
 * | `skills.*` | not served — refused. The CLI reaches skills through the `skill.*` RPC, which only the connection gate guards |
 * | `stop` | none — the connection gate is the whole rule (the CLI's ESC aborts its own run) |
 * | `resume` | none for a gateway connection; a channel message is refused in a forum topic (`target-topic`) |
 * | `model.default` | none — the connection gate is the whole rule (the CLI's model picker) |
 * | `model.choose` | not served — refused. The CLI's picker is `model.default` |
 * | `approval.answer` | none — the connection gate is the whole rule (the server asks the windows of the run's session) |
 * | `inbox.show` | not served — refused (a channel message: the owner's 1:1 only, ⓐ). A CLI window takes its project's inbox when it attaches, outside this table |
 *
 * The channel of a session is the one **the server recorded** (attach writes `cli`), never read from the
 * key's shape: a key is a string the client chose. A session the server never saw is refused.
 * Anything outside the table is refused.
 */
import type { ChannelType } from "../../contracts/channels/chat-type.js";
import { LOCAL_BINDING_PREFIX, LOCAL_CHANNEL_TYPE } from "../../contracts/channels/local-channel.js";
import type {
  OwnerCommandAccess,
  OwnerCommandAccessName,
  OwnerCommandCaller,
  OwnerCommandName,
  OwnerCommandTarget,
} from "../../contracts/commands/owner-commands.js";
import { NARROWEST_TRUST } from "../../contracts/projects/context.js";
import { isTrustRoot } from "../routing/session-trust.js";
import { parseProjectSessionKey } from "../routing/session-key-utils.js";
import { sessionKindOf } from "../routing/session-key-view.js";
import { canEnableBypass } from "./can-enable-bypass.js";

const ALLOW: OwnerCommandAccess = { ok: true };
const deny = (denial: Extract<OwnerCommandAccess, { ok: false }>["denial"]): OwnerCommandAccess => ({ ok: false, denial });

export function authorizeOwnerCommand(
  command: OwnerCommandAccessName,
  caller: OwnerCommandCaller,
  target: OwnerCommandTarget,
): OwnerCommandAccess {
  if (caller.source === "channel-message") {
    if (!channelCallerAllowed(command, caller)) return deny("caller");
    return channelTarget(command, caller.trust, target);
  }
  if (caller.source === "gateway-connection") return gatewayTarget(command, target);
  return deny("unknown");
}

/** Condition ⓐ for a channel message: see the header for why `inbox.show` and the any-chat commands differ. */
function channelCallerAllowed(
  command: OwnerCommandAccessName,
  caller: Extract<OwnerCommandCaller, { source: "channel-message" }>,
): boolean {
  if (command === "inbox.show") return caller.ownerVerified === true && isTrustRoot(caller.trust.trust);
  if (OWNER_IN_ANY_CHAT.has(command)) return caller.ownerVerified === true;
  return isTrustRoot(caller.trust.trust);
}

/** The conversation commands a channel message may run as the verified owner in any chat (header ⓐ). */
const OWNER_IN_ANY_CHAT: ReadonlySet<OwnerCommandAccessName> = new Set<OwnerCommandAccessName>([
  "stop",
  "model.default",
  "approval.answer",
]);

function channelTarget(
  command: OwnerCommandAccessName,
  trust: Extract<OwnerCommandCaller, { source: "channel-message" }>["trust"],
  target: OwnerCommandTarget,
): OwnerCommandAccess {
  if (command === "resume") return target.forumTopic === true ? deny("target-topic") : ALLOW;
  if (command === "model.choose") return ALLOW;
  if (OWNER_IN_ANY_CHAT.has(command) || command === "inbox.show") return ALLOW;
  if (command === "bypass.on") {
    return target.sessionKey !== undefined && canEnableBypass(target.sessionKey, trust) ? ALLOW : deny("target-trust");
  }
  return KNOWN_COMMANDS.has(command) ? ALLOW : deny("unknown");
}

function gatewayTarget(command: OwnerCommandAccessName, target: OwnerCommandTarget): OwnerCommandAccess {
  switch (command) {
    case "stop":
    case "resume":
    case "model.default":
    case "approval.answer":
    case "grants.list":
    case "grants.revoke":
    case "bypass.get":
    case "bypass.off":
    case "project.list":
    case "project.delete":
      return ALLOW;
    case "bypass.on": {
      if (target.sessionKey === undefined || !recordedByGateway(target.recordedChannel)) return deny("target-channel");
      return canEnableBypass(target.sessionKey, target.recordedTrust ?? NARROWEST_TRUST) ? ALLOW : deny("target-trust");
    }
    case "structure":
    case "browser.login":
    case "browser.clear":
    case "browser.history": {
      const key = target.sessionKey;
      if (key === undefined || !parseProjectSessionKey(key)) return deny("not-project-session");
      const kind = sessionKindOf(key);
      if (kind === "cron" || kind === "subagent") return deny("target-kind");
      return recordedByGateway(target.recordedChannel) ? ALLOW : deny("target-channel");
    }
    case "project.use":
    case "project.create":
      return target.bindingKey?.startsWith(LOCAL_BINDING_PREFIX) === true ? ALLOW : deny("target-channel");
    default:
      return deny("unknown");
  }
}

/**
 * Whether the server recorded this session on the local route. No record is not local here: a session the server
 * never saw is refused (header), unlike a request that names no channel (`channelTypeOrLocal`).
 */
function recordedByGateway(channel: ChannelType | undefined): boolean {
  return channel === LOCAL_CHANNEL_TYPE;
}

const KNOWN_COMMANDS: ReadonlySet<string> = new Set<OwnerCommandName>([
  "grants.list",
  "grants.revoke",
  "bypass.get",
  "bypass.on",
  "bypass.off",
  "structure",
  "project.list",
  "project.use",
  "project.create",
  "project.delete",
  "skills.list",
  "skills.show",
  "skills.approve",
  "skills.switch",
  "browser.login",
  "browser.clear",
  "browser.history",
]);
