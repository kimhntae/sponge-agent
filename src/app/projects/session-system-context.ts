/**
 * app/projects/session-system-context.ts
 *
 * The per-attempt part of the system prompt: what varies by session and by provider, layered onto the
 * assembled project context. Pure — no state, no IO.
 *
 * Per-session differences go **only in variable**. `stable` is the contract protecting the prompt-cache prefix.
 * Layering onto the assembly **result** leaves the ProjectContextService contract unchanged.
 *
 * The language line closes variable — after the conversation line and the session context, so it is the last thing
 * the model reads before the user's turn (providers put variable right in front of the turn). In the base prompt's
 * body, far from the turn, a model that declined straight from its tool list answered a Korean request in English
 * (cc-haiku 21/24 in the configured language); here it held it in 23/24 (T-1905, 2026-12-06).
 *
 * The API providers also get the language as `afterToolResults`, to repeat after each step's tool results:
 * with only the copy before the turn, the short notes between tool calls came out in English in 12 of 20 runs, and
 * in 3 of 20 with the repeat (API sonnet, T-2035, 2026-12-14). Those notes are part of the stored answer. The repeat
 * has its own wording (`renderAfterToolsLanguageLine`, T-2061).
 *
 * The today line comes right before it (T-2019). Variable is sent with this turn and never
 * stored or replayed by sponge, so an API history and the transcript never hold it; a continued claudecode session
 * keeps each turn's own block, where the date was true when it was sent. A scheduled run gets it too (T-2027), except
 * a late one: its message already states both days and tells the model to read "today" as the scheduled one
 * (`app/cron/late-run.ts`), which this line would contradict. The scheduler knows which it is and says so (`RunDate`).
 *
 * The model line comes right before the today line (T-2402), in every session, a late scheduled run included: the
 * attempt's model id as the user sees it. It says nothing about a failover — the runtime tells the user that itself
 * (T-2403). An attempt that carries only the routing word `default` gets no line: that is not a model's name.
 */
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import type { ChannelType } from "../../contracts/channels/chat-type.js";
import type { Locale } from "../../contracts/config/locale.js";
import type { RemoteChannelType } from "../../contracts/channels/descriptor.js";
import type { AssembledContext, SessionTrust } from "../../contracts/projects/context.js";
import { MCP_BRIDGE_PROVIDER_ID } from "../../contracts/providers/descriptor.js";
import { toolNamingFor } from "../../core/mcp/tool-name.js";
import {
  conversationChannelLabel,
  conversationDrawsTables,
  renderConversationLine,
  renderAfterToolsLanguageLine,
  renderLanguageLine,
  renderModelLine,
  renderTodayLine,
  type BasePromptTemplate,
  type ChannelOwnerCommands,
  type LocalMoment,
} from "../../core/projects/base-prompt.js";
import { renderSessionContext, type SessionContextEntry } from "../../core/projects/session-context.js";
import { renderToolNames } from "../../core/tools/tool-name-placeholder.js";

export type SessionSystemContextParams = {
  /** The assembly result (or a caller-supplied context); `undefined` when there is none. */
  assembled: AssembledContext | undefined;
  /**
   * The base prompt and the display language settled at gateway start (the language line names it). When absent,
   * the conversation line, the model line, the today line and the language line are absent (tests).
   */
  basePrompt: { template: BasePromptTemplate; locale: Locale } | undefined;
  channelType: ChannelType | undefined;
  channelConversationLabel: (channelType: RemoteChannelType) => string;
  /** Whether a remote channel shows a table (its descriptor's `drawsTables`). */
  channelDrawsTables: (channelType: RemoteChannelType) => boolean;
  /** Every channel's owner commands, for the owner's conversation line. */
  ownerCommands: readonly ChannelOwnerCommands[];
  trust: SessionTrust;
  /** Whether the assembled prompt includes the usage section — then the owner line gets the guide sentence. */
  guideOffered: boolean;
  /** The session's `/context` entries; only an owner-only reach renders them. */
  contextEntries: readonly SessionContextEntry[];
  /** The attempt's provider — decides how tools are named and whether the naming rule is added. */
  provider: string;
  /** The attempt's model id, written on the model line as is. `default` (`UNNAMED_MODEL`) gives no line. */
  model: string;
  /**
   * The instant "today" is read from and the zone it is read in, or `"in-message"` when the message already states the
   * date: no today line then. The assembly must get the same instant, so the daily log's today and the today line
   * cannot fall on different days.
   */
  clock: LocalMoment | "in-message";
};

/** The runtime's routing word for "no model chosen"; it reaches an attempt only when the candidate lookup failed. */
const UNNAMED_MODEL = "default";

export function composeSessionSystemContext(params: SessionSystemContextParams): AssembledContext | undefined {
  const { assembled, trust, provider } = params;
  // The conversation line (channel, owner status) comes first in the session block; it alone varies
  // per session, so in stable it would miss the whole cache whenever CLI and Telegram alternate.
  const conversationLine = params.basePrompt
    ? renderConversationLine(params.basePrompt.template, {
        channelLabel: conversationChannelLabel(params.channelType, params.channelConversationLabel),
        drawsTables: conversationDrawsTables(params.channelType, params.channelDrawsTables),
        ownerCommands: params.ownerCommands,
        trust,
        guideOffered: params.guideOffered,
      })
    : undefined;
  // Session context changes often; in stable, every value change would invalidate the whole cache.
  const sessionContextBlock = trust.reach === "owner-only" ? renderSessionContext(params.contextEntries) : undefined;
  const modelLine =
    params.basePrompt && params.model !== UNNAMED_MODEL
      ? renderModelLine(params.basePrompt.template, params.model)
      : undefined;
  const todayLine =
    params.basePrompt && params.clock !== "in-message"
      ? renderTodayLine(params.basePrompt.template, params.clock)
      : undefined;
  const languageLine = params.basePrompt ? renderLanguageLine(params.basePrompt.template, params.basePrompt.locale) : undefined;
  const afterToolsLine = params.basePrompt
    ? renderAfterToolsLanguageLine(params.basePrompt.template, params.basePrompt.locale)
    : undefined;
  const extraVariable = [conversationLine, sessionContextBlock, modelLine, todayLine, languageLine].filter(Boolean).join("\n\n");
  const joined = extraVariable
    ? {
        stable: assembled?.stable ?? "",
        variable: [assembled?.variable, extraVariable].filter(Boolean).join("\n\n"),
        // Truthiness, not presence: an empty text block is a request error on some wires.
        ...(afterToolsLine ? { afterToolResults: afterToolsLine } : {}),
      }
    : assembled;
  // The prompt files name tools as `{{tool:x}}`; how this attempt's model calls them is known only here, where
  // the attempt's provider is. The runtime calls once per attempt, so a failover to a provider that names tools
  // differently gets them filled again. Filling a copy keeps the assembly's cached stable part untouched.
  const naming = toolNamingFor(provider);
  // Text the model reads that is not ours (user and external skill documents) may name tools bare. Only the MCP
  // bridge's model needs the rule — for an API provider the bare name is the right one. A fixed sentence at the end
  // of stable keeps the cached prefix identical from turn to turn.
  const namingRule = provider === MCP_BRIDGE_PROVIDER_ID ? MODEL_COPY.messages.claudecodeToolNames.rule : undefined;
  const filledStable = joined ? renderToolNames(joined.stable, naming) : "";
  const stableWithRule = namingRule !== undefined ? [filledStable, namingRule].filter(Boolean).join("\n\n") : filledStable;
  return joined || namingRule !== undefined
    ? {
        stable: stableWithRule,
        ...(joined?.variable !== undefined ? { variable: renderToolNames(joined.variable, naming) } : {}),
        ...(joined?.afterToolResults !== undefined ? { afterToolResults: joined.afterToolResults } : {}),
      }
    : undefined;
}
