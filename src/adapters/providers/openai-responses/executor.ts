/**
 * providers/openai-responses/executor.ts
 *
 * The executor for OpenAI's own endpoint, over the Responses API (`/v1/responses`). Servers that only speak OpenAI's
 * older wire (Chat Completions) have their own executor, `openai/executor.ts`: from GPT-5.4 on, OpenAI takes tool
 * calls there only with reasoning switched off, and other servers do not offer this API. The two share the tool loop
 * and nothing of the wire.
 *
 * **Nothing is kept at OpenAI.** Every request says `store: false` (left out, the API stores the response) and
 * `previous_response_id` is not used: sponge's transcript is the conversation's one record.
 *
 * **What goes back inside a run.** Without stored state the model's own output must be sent back for it to go on after
 * a tool call — its encrypted reasoning above all. So a turn's output items are appended to the input exactly as they
 * came, in order, and nothing here picks fields: a field the API adds later (as `phase` was) must not get lost. They
 * live in this run's `items` only; the transcript never sees them.
 *
 * **What is left to the model.** No reasoning effort and no output cap are sent. Reasoning tokens count toward the
 * cap, so a small one ends the answer before any text, and the largest allowed value differs per model. A model that
 * reaches its own limit is reported as cut off (`stop-reason.ts`).
 */
import OpenAI from "openai";
import type { AttemptExecutor, AttemptInput, AttemptOutput } from "../../../contracts/execution.js";
import { ContextOverflowError } from "../../../contracts/compaction/context-overflow.js";
import { errorMessage, hasErrorCode } from "../../../contracts/errors.js";
import type { TurnPicture } from "../../../contracts/sessions/turn-picture.js";
import type { ToolPicture } from "../../../contracts/tools/tool-picture.js";
import { buildDeps, requestSignal, resolveTools, type ApiExecutorOptions } from "../_common/api-executor.js";
import { buildAttemptOnChunk } from "../_common/chunk-wrapper.js";
import { OPENAI_OVERFLOW_PATTERNS, throwIfContextOverflow } from "../_common/overflow-utils.js";
import { pictureStandIn } from "../_common/picture-stand-in.js";
import { turnWithProjectContext } from "../_common/project-context-turn.js";
import { runToolLoop, type ToolLoopCall } from "../_common/run-loop.js";
import { hasReportedUsage, splitCachedPrompt } from "../_common/token-utils.js";
import { listToolsForModel } from "../_common/tool-executor.js";
import { forModelSight } from "../_common/turn-pictures.js";
import { endOfTurn, wireOf, type ResponseEnd } from "./stop-reason.js";

type InputItem = OpenAI.Responses.ResponseInputItem;
type OutputItem = OpenAI.Responses.ResponseOutputItem;

/** This turn's content: the plain string, or the text followed by the user's pictures (T-2230), as in OpenAI's examples. */
function turnContent(text: string, pictures: readonly TurnPicture[] | undefined): OpenAI.Responses.EasyInputMessage["content"] {
  if (pictures === undefined || pictures.length === 0) return text;
  return [{ type: "input_text", text }, ...pictures.map(imagePart)];
}

function imagePart(picture: ToolPicture): OpenAI.Responses.ResponseInputImage {
  return { type: "input_image", image_url: `data:${picture.mimeType};base64,${picture.data}`, detail: "auto" };
}

export type OpenAIResponsesExecutorOptions = ApiExecutorOptions & {
  /** The label on usage, chunks and failures. Defaults to `"openai"`. */
  providerId?: string;
  /** Endpoint other than the SDK's default. It must serve the Responses API; nothing else changes with it. */
  baseUrl?: string;
};

/**
 * A response that failed after the request was accepted, so there is no HTTP status to go by. The code is part of the
 * message because failover reads messages when there is no status (`core/models/failover.ts`).
 */
export class OpenAIResponseError extends Error {
  readonly code: string | null;

  constructor(code: string | null | undefined, message: string | null | undefined) {
    super([code, message || "The response failed without a message."].filter(Boolean).join(": "));
    this.name = "OpenAIResponseError";
    this.code = code ?? null;
  }
}

const OVERFLOW_CODE = "context_length_exceeded";

/**
 * Throws what a failed call means: a context overflow as the type compaction reacts to, anything else as it came.
 * OpenAI names the overflow in `code`, and its message need not repeat it — on an HTTP error and inside a stream alike.
 */
function rethrow(error: unknown): never {
  if (hasErrorCode(error, OVERFLOW_CODE)) throw new ContextOverflowError(errorMessage(error));
  throwIfContextOverflow(error, OPENAI_OVERFLOW_PATTERNS);
  throw error;
}

/**
 * The calls among a turn's output. No argument text is a call without arguments; text that is not JSON becomes
 * `argsError`, and the loop answers it with a tool error instead of running it.
 */
function callsOf(output: readonly OutputItem[]): ToolLoopCall[] {
  return output.flatMap((item): ToolLoopCall[] => {
    if (item.type !== "function_call") return [];
    const call = { id: item.call_id, name: item.name };
    if (item.arguments === "") return [{ ...call, input: {} }];
    try {
      return [{ ...call, input: JSON.parse(item.arguments) }];
    } catch (err) {
      return [{ ...call, input: {}, argsError: errorMessage(err) }];
    }
  });
}

export class OpenAIResponsesAttemptExecutor {
  private readonly client: OpenAI;
  private readonly providerId: string;

  constructor(private readonly options: OpenAIResponsesExecutorOptions) {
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

    // Stable only: the variable context rides on this turn, so a change to it does not break the history's prefix
    // cache (`_common/project-context-turn.ts`).
    const instructions = input.systemContext?.stable || undefined;
    // The history ends before this turn (`AttemptInput.history`), so the turn is appended exactly once.
    const history = input.history.map((e) => ({ role: e.role, content: e.content }));
    const turnText = turnWithProjectContext(input.turn, input.systemContext?.variable);
    const items: InputItem[] = [...history, { role: "user", content: turnContent(turnText, input.pictures) }];
    const turnAt = items.length - 1;

    const toolDefs = await listToolsForModel(resolveTools(input, this.options));
    const tools = toolDefs.map((t): OpenAI.Responses.FunctionTool => ({
      type: "function",
      name: t.name,
      description: t.description ?? "",
      parameters: t.inputSchema ?? {},
      // Left out, the API rewrites the schema into strict mode when it can, which makes optional fields required.
      strict: false,
    }));

    // A picture is reported by type and size, so its bytes are never written to the debug record.
    const reportedTurn = [turnText, ...(input.pictures ?? []).map((picture) => pictureStandIn(picture.mimeType, picture.data))].join("\n");
    input.onPromptSent?.({
      kind: "messages",
      system: instructions ? [instructions] : [],
      messages: [...history, { role: "user", content: reportedTurn }],
    });

    // Where the last tool results start in `items`, so a step refused for its pictures can be taken back (T-1870).
    let submittedFrom = items.length;

    return runToolLoop({
      input,
      deps: buildDeps(this.options, model),
      model,
      providerName: this.providerId,
      apiKey: this.options.apiKey,
      usageAggregator,
      logger,
      pictureRefusals: this.options.pictureRefusals,
      onChunk,

      callModel: async (_turn, wrapUp, onText) => {
        let text = "";
        // By output index: items may finish in another order than they go back in.
        const output = new Map<number, OutputItem>();
        let end: ResponseEnd | null = null;
        let reported: OpenAI.Responses.ResponseUsage | undefined;

        try {
          const stream = await this.client.responses.create({
            model,
            ...(instructions !== undefined ? { instructions } : {}),
            input: wrapUp !== undefined ? [...items, { role: "user", content: wrapUp }] : [...items],
            ...(tools.length > 0 ? { tools } : {}),
            // The tool list stays in place, so the cached prefix still matches.
            ...(wrapUp !== undefined && tools.length > 0 ? { tool_choice: "none" as const } : {}),
            store: false,
            stream: true,
          }, requestSignal(input));

          for await (const event of stream) {
            if (abortSignal.aborted) break;
            switch (event.type) {
              case "response.output_text.delta":
                text += event.delta;
                onText(event.delta);
                break;
              // The item as it starts. Kept so that a stream that breaks off still shows which calls were lost.
              case "response.output_item.added":
              case "response.output_item.done":
                output.set(event.output_index, event.item);
                break;
              case "response.function_call_arguments.done": {
                const item = output.get(event.output_index);
                if (item?.type === "function_call") output.set(event.output_index, { ...item, arguments: event.arguments });
                break;
              }
              case "response.completed":
                end = { status: "completed" };
                reported = event.response.usage;
                break;
              case "response.incomplete":
                end = { status: "incomplete", reason: event.response.incomplete_details?.reason };
                reported = event.response.usage;
                break;
              case "response.failed":
                throw new OpenAIResponseError(event.response.error?.code, event.response.error?.message);
              case "error":
                throw new OpenAIResponseError(event.code, event.message);
              // Refusal text and reasoning summaries are not shown, and an event newer than the SDK is not an error.
              default:
                break;
            }
          }
        } catch (error) {
          rethrow(error);
        }
        // The SDK ends an aborted stream without an error; unchecked, it would read as an answer that broke off.
        if (abortSignal.aborted) throw new DOMException("Stream aborted", "AbortError");

        // `input_tokens` includes the cached part; the contract keeps cache tokens out of `inputTokens`.
        // `output_tokens` already includes the reasoning tokens.
        const usage = {
          ...splitCachedPrompt(reported?.input_tokens ?? 0, reported?.input_tokens_details?.cached_tokens),
          outputTokens: reported?.output_tokens ?? 0,
        };

        const received = [...output].sort(([a], [b]) => a - b).map(([, item]) => item);
        const turnEnd = endOfTurn(end, callsOf(received));
        // The API takes back every item it gives out. The SDK's two unions differ only in a status of computer-tool
        // results, which no request here can bring about.
        if (turnEnd.kind === "tools") items.push(...(received as InputItem[]));
        return { text, usage: hasReportedUsage(usage) ? usage : undefined, end: turnEnd, wire: wireOf(end) };
      },

      submitToolResults: (executed, trailingText) => {
        submittedFrom = items.length;
        for (const { call, content } of executed) {
          items.push({ type: "function_call_output", call_id: call.id, output: content });
        }
        // The turn's pictures ride on one user message after all of its results, each after its notice, in call order
        // (T-1481). The trailing text closes that same message, or is the whole of one when there are no pictures.
        const pictureParts = executed.flatMap(({ pictures }) =>
          pictures.flatMap((picture): OpenAI.Responses.ResponseInputContent[] => [
            { type: "input_text", text: picture.notice },
            imagePart(picture),
          ]),
        );
        if (pictureParts.length > 0) {
          const closing = trailingText === undefined ? [] : [{ type: "input_text" as const, text: trailingText }];
          items.push({ role: "user", content: [...pictureParts, ...closing] });
        } else if (trailingText !== undefined) {
          items.push({ role: "user", content: trailingText });
        }
      },

      withdrawToolResults: () => {
        items.length = submittedFrom;
      },

      replaceTurn: (turn) => {
        items[turnAt] = { role: "user", content: turnWithProjectContext(turn, input.systemContext?.variable) };
      },
    });
  };
}
