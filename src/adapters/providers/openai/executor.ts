/**
 * providers/openai/executor.ts
 *
 * The executor for servers that speak OpenAI's Chat Completions wire: gateways, hosts and local model servers.
 * OpenAI's own endpoint is not one of them — it has `openai-responses/executor.ts` (T-2107) — so every server here may
 * lack OpenAI's newer fields, and its chat template may be stricter about which role follows which.
 */
import OpenAI from "openai";
import type { AttemptExecutor, AttemptInput, AttemptOutput } from "../../../contracts/execution.js";
import { parseToolCallInput } from "../../../contracts/execution.js";
import { buildDeps, requestSignal, resolveTools, type ApiExecutorOptions } from "../_common/api-executor.js";
import { buildAttemptOnChunk } from "../_common/chunk-wrapper.js";
import { runToolLoop, type ToolLoopCall } from "../_common/run-loop.js";
import { endOfTurn, type OpenAIFinishReason } from "./stop-reason.js";
import { listToolsForModel } from "../_common/tool-executor.js";
import { hasReportedUsage, splitCachedPrompt } from "../_common/token-utils.js";
import { turnWithProjectContext } from "../_common/project-context-turn.js";
import { pictureStandIn } from "../_common/picture-stand-in.js";
import { forModelSight } from "../_common/turn-pictures.js";
import { throwIfContextOverflow, OPENAI_OVERFLOW_PATTERNS } from "../_common/overflow-utils.js";
import { errorMessage } from "../../../contracts/errors.js";
import type { TurnPicture } from "../../../contracts/sessions/turn-picture.js";
import type { ToolPicture } from "../../../contracts/tools/tool-picture.js";

export type OpenAIExecutorOptions = Omit<ApiExecutorOptions, "model"> & {
  /**
   * The provider this executor speaks for — the label on usage, chunks and failures. One wire family serves
   * several providers (`contracts/providers/descriptor.ts` `api`), so the label comes from the descriptor.
   * Defaults to `"openai"`.
   */
  providerId?: string;
  /** The server's endpoint. Every provider of this family has one; unset falls back to the SDK's default. */
  baseUrl?: string;
  /** Model for a request that names none. Unset for a local model server: such a request fails explicitly. */
  model?: string;
  /** Send no output token limit, so the server's own maximum holds (`outputLimitOmittable` of the descriptor). */
  omitOutputLimit?: boolean;
};

/**
 * Reasoning text a compatible server streams beside the answer (DeepSeek's reasoning models). It is not in
 * the SDK's delta type, so it is read at this boundary. It never reaches the user's output or the
 * transcript; it is sent back only on the tool-call assistant message, the way the server expects.
 */
function reasoningContentOf(delta: unknown): string | undefined {
  if (typeof delta !== "object" || delta === null) return undefined;
  const value = (delta as { reasoning_content?: unknown }).reasoning_content;
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * Output token cap per model call, unless `omitOutputLimit`: what most of these servers do without one is not documented,
 * or is a small default. An answer that reaches it is reported as cut off (`run-loop.ts`).
 */
const OUTPUT_TOKEN_LIMIT = 4096;

/**
 * This turn's content: the plain string, or the text followed by the user's pictures (T-2230) — OpenRouter, which
 * serves most of these models, advises to put the text first.
 */
function turnContent(text: string, pictures: readonly TurnPicture[] | undefined): OpenAI.Chat.ChatCompletionUserMessageParam["content"] {
  if (pictures === undefined || pictures.length === 0) return text;
  return [{ type: "text", text }, ...pictures.map(imagePart)];
}

function imagePart(picture: ToolPicture): OpenAI.Chat.ChatCompletionContentPartImage {
  return { type: "image_url", image_url: { url: `data:${picture.mimeType};base64,${picture.data}` } };
}

type ToolCallAccumulator = {
  id: string;
  name: string;
  argumentsJson: string;
};

export class OpenAIAttemptExecutor {
  private readonly client: OpenAI;
  private readonly providerId: string;

  constructor(private readonly options: OpenAIExecutorOptions) {
    this.client = new OpenAI({ apiKey: options.apiKey, ...(options.baseUrl ? { baseURL: options.baseUrl } : {}) });
    this.providerId = options.providerId ?? "openai";
  }

  readonly execute: AttemptExecutor = async (given: AttemptInput): Promise<AttemptOutput> => {
    const { logger, usageAggregator } = this.options;
    const model = given.model || this.options.model;
    // Sending no model would end in a server error that does not say why; say it here, before any request.
    if (!model) throw new Error(`Provider ${this.providerId} needs a model name: pick a model for this request.`);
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

    const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [];

    // Stable only: the variable context rides on this turn, so a change to it does not break the history's prefix
    // cache (`_common/project-context-turn.ts`).
    const systemPrompt = input.systemContext?.stable || undefined;
    if (systemPrompt) {
      messages.push({ role: "system", content: systemPrompt });
    }

    for (const e of input.history) {
      messages.push({ role: e.role, content: e.content });
    }
    // The history ends before this turn (`AttemptInput.history`), so the turn is appended exactly once.
    const turnMessage = (turn: string, pictures?: readonly TurnPicture[]): OpenAI.Chat.ChatCompletionUserMessageParam => ({
      role: "user",
      content: turnContent(turnWithProjectContext(turn, input.systemContext?.variable), pictures),
    });
    const turnAt = messages.length;
    messages.push(turnMessage(input.turn, input.pictures));

    const registry = resolveTools(input, this.options);
    const toolDefs = await listToolsForModel(registry);
    const openaiTools: OpenAI.Chat.ChatCompletionTool[] = toolDefs.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description ?? "",
        parameters: t.inputSchema ?? {},
      },
    }));

    const deps = buildDeps(this.options, model);
    // Snapshot: the tool loop grows `messages` after this call. The system message is reported as `system`, and a picture
    // by type and size, so its bytes are never written to the debug record.
    const reported = (content: unknown): string => (typeof content === "string" ? content : JSON.stringify(content));
    const reportedTurn = [
      turnWithProjectContext(input.turn, input.systemContext?.variable),
      ...(input.pictures ?? []).map((picture) => pictureStandIn(picture.mimeType, picture.data)),
    ].join("\n");
    input.onPromptSent?.({
      kind: "messages",
      system: systemPrompt ? [systemPrompt] : [],
      messages: messages.flatMap((m, at) =>
        m.role === "user" || m.role === "assistant"
          ? [{ role: m.role, content: at === turnAt ? reportedTurn : reported(m.content) }]
          : [],
      ),
    });

    // Where the last tool results start in `messages`, so a step refused for its pictures can be taken back (T-1870).
    let submittedFrom = messages.length;

    return runToolLoop({
      input,
      deps,
      model,
      providerName: this.providerId,
      apiKey: this.options.apiKey,
      usageAggregator,
      logger,
      pictureRefusals: this.options.pictureRefusals,
      onChunk,

      callModel: async (_turn, wrapUp, onText) => {
        let streamResult: Awaited<ReturnType<typeof this.client.chat.completions.create>>;
        try {
          streamResult = await this.client.chat.completions.create({
            model,
            // Not the newer field OpenAI's reasoning models ask for: these servers may not know it.
            ...(this.options.omitOutputLimit ? {} : { max_tokens: OUTPUT_TOKEN_LIMIT }),
            messages: wrapUp !== undefined ? [...messages, { role: "user", content: wrapUp }] : messages,
            tools: openaiTools.length > 0 ? openaiTools : undefined,
            // The tool list stays in place, so the cached prefix still matches; the API rejects this field without tools.
            ...(wrapUp !== undefined && openaiTools.length > 0 ? { tool_choice: "none" as const } : {}),
            stream: true,
            stream_options: { include_usage: true },
          }, requestSignal(input));
        } catch (error) {
          throwIfContextOverflow(error, OPENAI_OVERFLOW_PATTERNS);
          throw error;
        }

        // Collect stream
        let text = "";
        // Collected only when the server sends it; an untouched request shape otherwise.
        let reasoning: string | undefined;
        const toolCallAccumulators = new Map<number, ToolCallAccumulator>();
        let finishReason: OpenAIFinishReason = null;
        let inputTokens = 0;
        let outputTokens = 0;
        let cacheReadTokens = 0;

        try {
          for await (const chunk of streamResult) {
            if (abortSignal.aborted) {
              throw new DOMException("Stream aborted", "AbortError");
            }

            const delta = chunk.choices[0]?.delta;
            if (delta?.content) {
              text += delta.content;
              onText(delta.content);
            }

            const reasoningDelta = reasoningContentOf(delta);
            if (reasoningDelta !== undefined) reasoning = (reasoning ?? "") + reasoningDelta;

            if (delta?.tool_calls) {
              for (const tc of delta.tool_calls) {
                const idx = tc.index;
                if (!toolCallAccumulators.has(idx)) {
                  toolCallAccumulators.set(idx, { id: tc.id ?? "", name: tc.function?.name ?? "", argumentsJson: "" });
                }
                const acc = toolCallAccumulators.get(idx)!;
                if (tc.id) acc.id = tc.id;
                if (tc.function?.name) acc.name = tc.function.name;
                if (tc.function?.arguments) acc.argumentsJson += tc.function.arguments;
              }
            }

            if (chunk.choices[0]?.finish_reason) {
              finishReason = chunk.choices[0].finish_reason;
            }

            if (chunk.usage) {
              // Compatible servers may leave a count out; a missing one counts as 0 so it cannot poison the sum.
              // `prompt_tokens` includes the cached part; the contract keeps cache tokens out of `inputTokens`.
              const split = splitCachedPrompt(
                chunk.usage.prompt_tokens ?? 0,
                chunk.usage.prompt_tokens_details?.cached_tokens,
              );
              inputTokens = split.inputTokens;
              cacheReadTokens = split.cacheReadTokens;
              outputTokens = chunk.usage.completion_tokens ?? 0;
            }
          }
        } catch (error) {
          throwIfContextOverflow(error, OPENAI_OVERFLOW_PATTERNS);
          throw error;
        }

        // Both return paths share one rule: any reported token count is usage (a server may omit prompt tokens).
        const turnUsage = hasReportedUsage({ inputTokens, outputTokens, cacheReadTokens })
          ? { inputTokens, outputTokens, cacheReadTokens }
          : undefined;

        // Parse accumulated tool calls. No argument text is a call without arguments; text that is not
        // JSON becomes `argsError`, and the loop answers it with a tool error instead of running it (the loop
        // also refuses JSON that is not an object).
        const calls: ToolLoopCall[] = Array.from(toolCallAccumulators.values()).map((acc) => {
          if (acc.argumentsJson === "") return { id: acc.id, name: acc.name, input: {} };
          try {
            return { id: acc.id, name: acc.name, input: JSON.parse(acc.argumentsJson) };
          } catch (err) {
            return { id: acc.id, name: acc.name, input: {}, argsError: errorMessage(err) };
          }
        });

        const end = endOfTurn(finishReason, calls);
        if (end.kind !== "tools") return { text, usage: turnUsage, end, wire: finishReason };

        // Add assistant message with tool_calls. Reasoning the server streamed goes back with it (a reasoning
        // model rejects the next turn without it); the field is absent when none came. The wire needs object
        // arguments; whether a call runs is the loop's decision.
        const assistantMessage: OpenAI.Chat.ChatCompletionAssistantMessageParam = {
          role: "assistant",
          content: text || null,
          tool_calls: end.calls.map((tc) => {
            const parsed = parseToolCallInput(tc.input);
            return {
              id: tc.id,
              type: "function" as const,
              function: { name: tc.name, arguments: JSON.stringify(parsed.ok ? parsed.input : {}) },
            };
          }),
        };
        if (reasoning === undefined) {
          messages.push(assistantMessage);
        } else {
          // A compatible-server field the SDK type does not declare; the wire carries it as is.
          const withReasoning: OpenAI.Chat.ChatCompletionAssistantMessageParam & { reasoning_content: string } = {
            ...assistantMessage,
            reasoning_content: reasoning,
          };
          messages.push(withReasoning);
        }

        return { text, usage: turnUsage, end, wire: finishReason };
      },

      submitToolResults: (executed) => {
        submittedFrom = messages.length;
        for (const { call, content } of executed) {
          messages.push({ role: "tool", tool_call_id: call.id, content });
        }
        // A tool message carries text only, and the tool messages of one turn must follow each other. So the turn's
        // pictures ride on one user message after them, each after its notice, in call order (T-1481).
        const pictureParts = executed.flatMap(({ pictures }) =>
          pictures.flatMap((picture): OpenAI.Chat.ChatCompletionContentPart[] => [
            { type: "text", text: picture.notice },
            imagePart(picture),
          ]),
        );
        // The loop's trailing text is left out (T-2045): some chat templates (the Mistral family's) may refuse a user
        // message right after a tool message — unverified, and a refusal would fail every conversation that uses a tool.
        if (pictureParts.length > 0) messages.push({ role: "user", content: pictureParts });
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
