import { turnWithProjectContext } from "../_common/project-context-turn.js";
import { FunctionCallingMode, GoogleGenerativeAI, type Content, type Part, type FunctionDeclarationSchema } from "@google/generative-ai";
import type { AttemptExecutor, AttemptInput, AttemptOutput } from "../../../contracts/execution.js";
import { endOfTurn, type GeminiFinishReason } from "./stop-reason.js";
import { buildDeps, requestSignal, resolveTools, type ApiExecutorOptions } from "../_common/api-executor.js";
import { buildAttemptOnChunk } from "../_common/chunk-wrapper.js";
import { runToolLoop, type ToolLoopTurn } from "../_common/run-loop.js";
import { splitCachedPrompt } from "../_common/token-utils.js";
import { listToolsForModel } from "../_common/tool-executor.js";
import { throwIfContextOverflow, GEMINI_OVERFLOW_PATTERNS } from "../_common/overflow-utils.js";
import { sanitizeGeminiSchema } from "./schema-sanitize.js";
import { GEMINI_API_VERSION } from "./api-version.js";
import { asConnectionFailure } from "./connection-failure.js";
import { asInvalidKeyFailure } from "./invalid-key.js";

/** Output token cap per model call. An answer that reaches it is reported as cut off (`run-loop.ts`). */
const OUTPUT_TOKEN_LIMIT = 4096;

export type GeminiExecutorOptions = ApiExecutorOptions & {
  /**
   * The provider this executor speaks for — the label on usage, chunks and failures. One wire family serves
   * several providers (`contracts/providers/descriptor.ts` `api`), so the label comes from the descriptor.
   * Defaults to `"gemini"`.
   */
  providerId?: string;
  /**
   * Endpoint root for a provider on this wire other than Google's, without the API version (the SDK appends it —
   * `api-version.ts`). Unset keeps the SDK default.
   */
  baseUrl?: string;
};

/**
 * The conversation with `text` at its end, as a copy. It joins the last user turn (the tool results) instead of making
 * a second user turn in a row: Gemini expects the roles to alternate.
 */
function withUserText(contents: readonly Content[], text: string): Content[] {
  const last = contents.at(-1);
  if (last?.role !== "user") return [...contents, { role: "user", parts: [{ text }] }];
  return [...contents.slice(0, -1), { ...last, parts: [...last.parts, { text }] }];
}

export class GeminiAttemptExecutor {
  private readonly client: GoogleGenerativeAI;
  private readonly providerId: string;

  constructor(private readonly options: GeminiExecutorOptions) {
    this.client = new GoogleGenerativeAI(options.apiKey);
    this.providerId = options.providerId ?? "gemini";
  }

  readonly execute: AttemptExecutor = async (input: AttemptInput): Promise<AttemptOutput> => {
    const { abortSignal } = input;
    const { logger, usageAggregator } = this.options;
    const onChunk = buildAttemptOnChunk(input, {
      provider: this.providerId,
      granularity: "token",
      model: input.model || this.options.model,
      credentialMonitor: this.options.credentialMonitor,
      logger,
      usageAggregator,
    });

    const registry = resolveTools(input, this.options);
    const toolDefs = await listToolsForModel(registry);

    const geminiTools = toolDefs.length > 0
      ? [{
          functionDeclarations: toolDefs.map((t) => ({
            name: t.name,
            description: t.description ?? "",
            parameters: sanitizeGeminiSchema(t.inputSchema ?? {}) as unknown as FunctionDeclarationSchema,
          })),
        }]
      : undefined;

    const model = input.model || this.options.model;
    const generativeModel = this.client.getGenerativeModel({
      model,
      // Stable only: the variable context rides on this turn (`_common/project-context-turn.ts`).
      systemInstruction: input.systemContext?.stable || undefined,
      generationConfig: { maxOutputTokens: OUTPUT_TOKEN_LIMIT },
    });
    // Where the request goes rides on each call, beside the abort signal: the SDK merges these per-request options
    // over the model's (`SingleRequestOptions`), and keeping the model's construction unchanged keeps its options
    // to what the model is (name, system instruction, output cap).
    const requestOptions = {
      ...requestSignal(input),
      apiVersion: GEMINI_API_VERSION,
      ...(this.options.baseUrl ? { baseUrl: this.options.baseUrl } : {}),
    };

    // Gemini content history; it ends before this turn (`AttemptInput.history`), which is appended below.
    const geminiHistory: Content[] = input.history.map((e) => ({
      role: e.role === "assistant" ? "model" : "user",
      parts: [{ text: e.content }],
    }));

    /**
     * The executor **owns the conversation state**.
     *
     * The `startChat` + `sendMessageStream(parts)` path takes only an array of Parts, and the SDK
     * decides which role to wrap them in as Content. The SDK
     * (`@google/generative-ai@0.24.1`) always wraps a message containing `functionResponse` in
     * `role:"function"` (`assignRoleToPartsAndValidateSendMessageRequest`), and the Google v1beta
     * server no longer accepts that role. It is still in the SDK's `POSSIBLE_ROLES`, so
     * **client-side validation passes and only the server returns a 400**.
     *
     * Because we choose the role ourselves, the value becomes an argument that tests can reach.
     * That is why we chose this direction over replacing the SDK: as long as the SDK builds the role, the
     * same kind of incident would go uncaught. This matches the anthropic and openai executors, which build
     * the messages array directly.
     */
    const contents: Content[] = [
      ...geminiHistory,
      { role: "user", parts: [{ text: turnWithProjectContext(input.turn, input.systemContext?.variable) }] },
    ];

    const deps = buildDeps(this.options, model);
    // Snapshot: the tool loop pushes onto `contents` after this call. Gemini's "model" role is reported as "assistant".
    input.onPromptSent?.({
      kind: "messages",
      system: input.systemContext?.stable ? [input.systemContext.stable] : [],
      messages: contents.map((c) => ({
        role: c.role === "model" ? "assistant" : "user",
        content: c.parts.map((part) => part.text ?? "").join(""),
      })),
    });

    // Model response from the previous callModel, used by submitToolResults when recording the model turn.
    let lastModelParts: Part[] = [];

    // Where the last submission starts in `contents`, so a step refused for its pictures can be taken back (T-1870).
    // It covers the model turn too: the two are added together and must stay together.
    let submittedFrom = contents.length;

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

      callModel: async (turnIndex, wrapUp, onText) => {
        let streamResult: Awaited<ReturnType<typeof generativeModel.generateContentStream>>;
        try {
          streamResult = await generativeModel.generateContentStream({
            // Pass a snapshot. `contents` is a mutable array that is pushed on every turn, so
            // passing the live reference lets **an already-sent request change** depending on
            // when the SDK reads it asynchronously. A request must carry the conversation as it was then.
            contents: wrapUp !== undefined ? withUserText(contents, wrapUp) : [...contents],
            ...(geminiTools ? { tools: geminiTools } : {}),
            // The tool list stays in place, so the cached prefix still matches.
            ...(wrapUp !== undefined && geminiTools
              ? { toolConfig: { functionCallingConfig: { mode: FunctionCallingMode.NONE } } }
              : {}),
          }, requestOptions);
        } catch (error) {
          throwIfContextOverflow(error, GEMINI_OVERFLOW_PATTERNS);
          throw asInvalidKeyFailure(asConnectionFailure(error));
        }

        // A cut stream rejects `streamResult.response` too, but it is only awaited after the loop below finishes.
        // If the loop throws first, nobody holds that rejection and it surfaces as an unhandled one. The loop
        // reports the same failure, so this handler only records the twin at debug level; the later `await` still
        // sees the rejection (T-1992).
        streamResult.response.catch((error: unknown) => {
          logger?.debug("provider.stream_response_rejected", {
            provider: this.providerId,
            model,
            sessionKey: input.sessionKey,
            reason: error instanceof Error ? error.message : String(error),
          });
        });

        let text = "";
        const functionCalls: Array<{ name: string; args: object }> = [];
        // Collect the functionCall parts from the server **exactly as sent**. Gemini 3.x attaches a
        // `thoughtSignature` to this part, and without it returned in the next model turn, the call
        // fails with `[400] Function call is missing a thought_signature in functionCall parts`.
        // `chunk.functionCalls()` (an SDK helper) and `streamResult.response` (aggregateResponses)
        // both copy only known fields and strip the signature, so the parts can be recovered only
        // from the raw stream chunk, which keeps the original JSON.
        const rawFunctionCallParts: Part[] = [];
        // The stop reason arrives on the last chunk; the aggregated response is the fallback below.
        let finishReason: GeminiFinishReason | undefined;

        try {
          for await (const chunk of streamResult.stream) {
            if (abortSignal.aborted) {
              throw new DOMException("Stream aborted", "AbortError");
            }

            const chunkText = chunk.text();
            if (chunkText) {
              text += chunkText;
              onText(chunkText);
            }

            const calls = chunk.functionCalls();
            if (calls) {
              // Model output is external input; the loop checks the arguments are an object before running.
              for (const fc of calls) functionCalls.push({ name: fc.name, args: fc.args });
            }

            const chunkFinish = chunk.candidates?.[0]?.finishReason;
            if (chunkFinish) finishReason = chunkFinish;

            const rawParts = chunk.candidates?.[0]?.content?.parts;
            if (rawParts) {
              for (const part of rawParts) {
                if ("functionCall" in part && part.functionCall) rawFunctionCallParts.push(part);
              }
            }
          }
        } catch (error) {
          throwIfContextOverflow(error, GEMINI_OVERFLOW_PATTERNS);
          throw error;
        }

        const response = await streamResult.response;
        const usageMetadata = response.usageMetadata;
        finishReason ??= response.candidates?.[0]?.finishReason;

        // Rebuild what the model emitted as-is. Dropping the text would make the model lose its
        // own utterance in the next turn. The actual recording happens in submitToolResults after
        // the tool results return (with no tool calls, the conversation ends here and nothing is recorded).
        //
        // Prefer the original functionCall parts from the raw chunk. Keeping `thoughtSignature`
        // attached is what stops the next request from failing with a 400. If there are no raw
        // parts (e.g. older unsigned models), it falls back to the reconstruction above, so no regression.
        lastModelParts = [
          ...(text ? [{ text }] : []),
          ...(rawFunctionCallParts.length > 0
            ? rawFunctionCallParts
            : functionCalls.map((fc) => ({ functionCall: { name: fc.name, args: fc.args } }))),
        ];

        const turn: ToolLoopTurn = {
          text,
          usage: usageMetadata
            ? {
                // `promptTokenCount` includes the cached part; the contract keeps cache tokens out of `inputTokens`.
                ...splitCachedPrompt(usageMetadata.promptTokenCount ?? 0, usageMetadata.cachedContentTokenCount),
                outputTokens: usageMetadata.candidatesTokenCount ?? 0,
              }
            : undefined,
          // Gemini sends no call id. The turn and position make one that two same-name calls cannot share
          // (it pairs the call with its result on screen; the server matches responses by name).
          end: endOfTurn(
            finishReason,
            functionCalls.map((fc, index) => ({
              id: `${fc.name}_${turnIndex}_${index}`,
              name: fc.name,
              input: fc.args,
            })),
          ),
          wire: finishReason ?? null,
        };
        return turn;
      },

      submitToolResults: (executed, trailingText) => {
        // Append the two turns **back to back** here. Gemini requires that a "functionResponse turn"
        // comes right after the functionCall turn, and appending them in the same place leaves no
        // structural room for another turn between them (PR #109 enforced this by discipline).
        //
        // The key fix in this file is that the role is `"user"`, not `"function"`: the server's
        // allowed list does not include `function`.
        submittedFrom = contents.length;
        contents.push({ role: "model", parts: lastModelParts });
        // The pictures (T-1481) go in the same turn, after every function response, each after its notice — the
        // responses stay together and in call order, matching the calls they answer.
        contents.push({
          role: "user",
          parts: [
            ...executed.map(({ call, content }): Part => ({
              functionResponse: {
                name: call.name,
                response: { result: content },
              },
            })),
            ...executed.flatMap(({ pictures }) =>
              pictures.flatMap((picture): Part[] => [
                { text: picture.notice },
                { inlineData: { mimeType: picture.mimeType, data: picture.data } },
              ]),
            ),
            ...(trailingText === undefined ? [] : [{ text: trailingText }]),
          ],
        });
      },

      withdrawToolResults: () => {
        contents.length = submittedFrom;
      },
    });
  };
}
