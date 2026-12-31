import Anthropic from "@anthropic-ai/sdk";
import type { AttemptExecutor, AttemptInput, AttemptOutput } from "../../../contracts/execution.js";
import { collectStream, toToolUseParam } from "./streaming.js";
import type { StreamUsage } from "./types.js";
import { endOfTurn } from "./stop-reason.js";
import { buildDeps, requestSignal, resolveTools, type ApiExecutorOptions } from "../_common/api-executor.js";
import { buildAttemptOnChunk } from "../_common/chunk-wrapper.js";
import { runToolLoop, type ToolLoopTurn } from "../_common/run-loop.js";
import { listToolsForModel } from "../_common/tool-executor.js";
import { throwIfContextOverflow, ANTHROPIC_OVERFLOW_PATTERNS } from "../_common/overflow-utils.js";
import { buildCachedSystem, applyToolCacheControl, applyConversationCacheControl } from "./cache.js";
import { turnWithProjectContext } from "../_common/project-context-turn.js";
import { pictureStandIn } from "../_common/picture-stand-in.js";
import { pdfStandIn } from "../_common/turn-pdf.js";
import { forModelSight } from "../_common/turn-pictures.js";
import { PDF_MIME_TYPE, type TurnPdf } from "../../../contracts/sessions/turn-pdf.js";

export type AnthropicExecutorOptions = ApiExecutorOptions & {
  /**
   * The provider this executor speaks for — the label on usage, chunks and failures. One wire family serves
   * several providers (`contracts/providers/descriptor.ts` `api`), so the label comes from the descriptor.
   * Defaults to `"anthropic"`.
   */
  providerId?: string;
  /** Endpoint for a provider on this wire other than the SDK's default. Unset keeps the SDK default. */
  baseUrl?: string;
  /**
   * The output token limit the provider's model listing gave for a model, asked on every call because the listing
   * arrives after the executor is made and is renewed daily. `undefined`: not known, so the default below is sent.
   */
  maxOutputTokens?: (model: string) => number | undefined;
};

type MessageParam = Anthropic.Messages.MessageParam;

/**
 * Output token cap for a model whose own maximum is not known: the listing has not arrived or gave none, or the server
 * is another one on this wire. The field is required, and a value over the model's maximum is refused, so this stays
 * low. An answer that reaches the cap is reported as cut off (`run-loop.ts`).
 */
const DEFAULT_OUTPUT_TOKEN_LIMIT = 8192;

/**
 * One line per finished model call: token counts only, under the wire's field names. A count the server did not
 * report has no key, so it is not read as 0. The run id is shared by retries, so `attempt` keeps `call` unambiguous.
 */
function logCallUsage(
  logger: ApiExecutorOptions["logger"],
  input: AttemptInput,
  call: { call: number; provider: string; model: string },
  usage: StreamUsage,
): void {
  const counts = {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    cache_read_input_tokens: usage.cacheReadTokens,
    cache_creation_input_tokens: usage.cacheWriteTokens,
    ephemeral_5m_input_tokens: usage.cacheWrite5mTokens,
    ephemeral_1h_input_tokens: usage.cacheWrite1hTokens,
  };
  logger?.info("provider.usage", {
    runId: input.runId,
    attempt: input.attempt,
    ...call,
    ...Object.fromEntries(Object.entries(counts).filter(([, value]) => value !== undefined)),
  });
}

/**
 * This turn's content: the plain string, or the user's pictures (T-2229) or PDF (T-2410) followed by the text — the
 * vendor's advice is to put them before the question about them.
 */
function turnContent(text: string, { pictures = [], pdf }: Pick<AttemptInput, "pictures" | "pdf">): MessageParam["content"] {
  if (pictures.length === 0 && pdf === undefined) return text;
  return [
    ...(pdf !== undefined ? [documentBlock(pdf)] : []),
    ...pictures.map((picture): Anthropic.Messages.ImageBlockParam => ({
      type: "image",
      source: { type: "base64", media_type: picture.mimeType, data: picture.data },
    })),
    { type: "text", text },
  ];
}

function documentBlock(pdf: TurnPdf): Anthropic.Messages.DocumentBlockParam {
  return { type: "document", source: { type: "base64", media_type: PDF_MIME_TYPE, data: pdf.data } };
}

/** A message's content for the debug transcript: a picture or a PDF is named by type and size, so its bytes are never written there. */
function reportedContent(content: MessageParam["content"]): string {
  if (typeof content === "string") return content;
  return content
    .map((block) => {
      if (block.type === "text") return block.text;
      if (block.type === "image" && block.source.type === "base64") {
        return pictureStandIn(block.source.media_type, block.source.data);
      }
      if (block.type === "document" && block.source.type === "base64") return pdfStandIn(block.source.data);
      return JSON.stringify(block);
    })
    .join("\n");
}

export class AnthropicAttemptExecutor {
  private readonly client: Anthropic;
  private readonly providerId: string;

  constructor(private readonly options: AnthropicExecutorOptions) {
    this.client = new Anthropic({ apiKey: options.apiKey, ...(options.baseUrl ? { baseURL: options.baseUrl } : {}) });
    this.providerId = options.providerId ?? "anthropic";
  }

  readonly execute: AttemptExecutor = async (given: AttemptInput): Promise<AttemptOutput> => {
    const { logger, usageAggregator } = this.options;
    const model = given.model || this.options.model;
    const input = forModelSight(given, { provider: this.providerId, model, refusals: this.options.pictureRefusals, logger });
    const { abortSignal } = input;
    const onChunk = buildAttemptOnChunk(input, {
      provider: this.providerId,
      granularity: "token",
      model,
      credentialMonitor: this.options.credentialMonitor,
      logger,
      usageAggregator,
    });

    // The history ends before this turn (`AttemptInput.history`), so the turn is appended exactly once. The variable
    // context rides on this turn only, so the system prompt and the history keep the cached prefix.
    const turnMessage = (turn: string, attached: Pick<AttemptInput, "pictures" | "pdf"> = {}): MessageParam => ({
      role: "user",
      content: turnContent(turnWithProjectContext(turn, input.systemContext?.variable), attached),
    });
    const messages: MessageParam[] = [
      ...input.history.map((e): MessageParam => ({ role: e.role, content: e.content })),
      turnMessage(input.turn, input),
    ];
    const turnAt = messages.length - 1;

    // Fetch available tools (per-run override takes precedence)
    const registry = resolveTools(input, this.options);
    const toolDefs = await listToolsForModel(registry);
    const anthropicTools: Anthropic.Messages.Tool[] = toolDefs.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema as Anthropic.Messages.Tool["input_schema"],
    }));

    // The system context uses only the per-run assembled result (static prompt retired, Goal 1).
    const systemContext = input.systemContext;
    const deps = buildDeps(this.options, model);
    const system = buildCachedSystem(systemContext?.stable);
    // Snapshot: the tool loop grows `messages` after this call.
    input.onPromptSent?.({
      kind: "messages",
      system: (system ?? []).map((block) => block.text),
      messages: messages.map((m) => ({ role: m.role, content: reportedContent(m.content) })),
    });

    // Where the last tool results start in `messages`, so a step refused for its pictures can be taken back (T-1870).
    let submittedFrom = messages.length;
    // Numbers the model calls this attempt finished, for the `provider.usage` log.
    let finishedCalls = 0;

    return runToolLoop({
      input,
      deps,
      model,
      providerName: this.providerId,
      apiKey: this.options.apiKey,
      usageAggregator,
      logger,
      warnOnMissingUsage: true,
      pictureRefusals: this.options.pictureRefusals,
      onChunk,

      callModel: async (_turn, wrapUp, onText) => {
        let stream: AsyncIterable<Anthropic.Messages.RawMessageStreamEvent>;
        try {
          stream = this.client.messages.stream({
            model,
            max_tokens: this.options.maxOutputTokens?.(model) ?? DEFAULT_OUTPUT_TOKEN_LIMIT,
            // Prompt caching: breakpoints on the stable prefix (tools + system), the end of the history (read by
            // the next run) and the tool loop's last result. See ./cache.ts for the budget rationale.
            system,
            // The wrap-up request goes after the breakpoints are placed, so the last tool result keeps its marker.
            messages: [
              ...applyConversationCacheControl(messages, input.history.length),
              ...(wrapUp !== undefined ? [{ role: "user" as const, content: wrapUp }] : []),
            ],
            tools: anthropicTools.length > 0 ? applyToolCacheControl(anthropicTools) : undefined,
            // The tool list stays: measured, `none` still reads the whole cached prefix and a dropped list reads none.
            ...(wrapUp !== undefined && anthropicTools.length > 0 ? { tool_choice: { type: "none" as const } } : {}),
          }, requestSignal(input));
        } catch (error) {
          throwIfContextOverflow(error, ANTHROPIC_OVERFLOW_PATTERNS);
          throw error;
        }

        let result;
        try {
          result = await collectStream(stream, onText, abortSignal, input.onThinkingBlock);
        } catch (error) {
          throwIfContextOverflow(error, ANTHROPIC_OVERFLOW_PATTERNS);
          throw error;
        }

        finishedCalls += 1;
        if (result.usage) logCallUsage(logger, input, { call: finishedCalls, provider: this.providerId, model }, result.usage);

        // Build assistant content for the message history. A response that reasoned goes back exactly as received: the
        // API refuses (400) a reasoning block when anything before it, its own message included, differs from what it
        // was produced after. Without reasoning there is nothing to check, and the shape stays one text block and then
        // the calls, which is what the compatible servers behind `baseUrl` are known to take.
        const assistantContent: Anthropic.Messages.ContentBlockParam[] =
          result.reasoningBlocks.length > 0
            ? result.receivedBlocks
            : [
                ...(result.text ? [{ type: "text" as const, text: result.text }] : []),
                ...result.toolUseBlocks.map(toToolUseParam),
              ];
        if (assistantContent.length > 0) {
          messages.push({ role: "assistant", content: assistantContent });
        }

        const calls = result.toolUseBlocks.map((tb) => ({
          id: tb.id,
          name: tb.name,
          input: tb.input,
          ...(tb.inputError !== undefined ? { argsError: tb.inputError } : {}),
        }));
        const turn: ToolLoopTurn = {
          text: result.text ?? "",
          usage: result.usage,
          end: endOfTurn(result.stopReason, calls),
          wire: result.stopReason,
        };
        return turn;
      },

      submitToolResults: (executed, trailingText) => {
        // A result with pictures becomes blocks: its text, then each picture after its notice (T-1481). Without pictures
        // the content stays the plain string, so those requests are unchanged.
        const toolResults: Anthropic.Messages.ToolResultBlockParam[] = executed.map(({ call, content, pictures }) => ({
          type: "tool_result",
          tool_use_id: call.id,
          content:
            pictures.length === 0
              ? content
              : [
                  { type: "text", text: content },
                  ...pictures.flatMap((picture): Array<Anthropic.Messages.TextBlockParam | Anthropic.Messages.ImageBlockParam> => [
                    { type: "text", text: picture.notice },
                    { type: "image", source: { type: "base64", media_type: picture.mimeType, data: picture.data } },
                  ]),
                ],
        }));
        submittedFrom = messages.length;
        // The wire takes text in the same user message only after every tool_result. A server given by `baseUrl`
        // gets none (T-2051): it may split that message into the other wire's roles on its side and refuse text
        // after a tool result — unverified, and a refusal would fail every conversation that uses a tool.
        const line = this.options.baseUrl ? undefined : trailingText;
        messages.push({
          role: "user",
          content: line === undefined ? toolResults : [...toolResults, { type: "text", text: line }],
        });
      },

      withdrawToolResults: () => {
        messages.length = submittedFrom;
      },

      replaceTurn: (turn) => {
        messages[turnAt] = turnMessage(turn);
      },
    });
  };
}
