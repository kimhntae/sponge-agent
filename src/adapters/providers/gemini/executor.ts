import { turnWithProjectContext } from "../_common/project-context-turn.js";
import { FunctionCallingConfigMode, GoogleGenAI, type GenerateContentConfig, type GenerateContentResponseUsageMetadata, type Part, type Schema } from "@google/genai";
import type { AttemptExecutor, AttemptInput, AttemptOutput } from "../../../contracts/execution.js";
import { endOfTurn, type GeminiFinishReason } from "./stop-reason.js";
import { buildDeps, resolveTools, type ApiExecutorOptions } from "../_common/api-executor.js";
import { buildAttemptOnChunk } from "../_common/chunk-wrapper.js";
import { runToolLoop, type ToolLoopCall, type ToolLoopTurn } from "../_common/run-loop.js";
import { splitCachedPrompt } from "../_common/token-utils.js";
import { listToolsForModel } from "../_common/tool-executor.js";
import { pictureStandIn } from "../_common/picture-stand-in.js";
import { pdfStandIn } from "../_common/turn-pdf.js";
import { forModelSight } from "../_common/turn-pictures.js";
import { PDF_MIME_TYPE } from "../../../contracts/sessions/turn-pdf.js";
import { throwIfContextOverflow, GEMINI_OVERFLOW_PATTERNS } from "../_common/overflow-utils.js";
import { sanitizeGeminiSchema } from "./schema-sanitize.js";
import { GEMINI_API_VERSION, GOOGLE_API_ROOT, isGoogleApiRoot } from "./api-version.js";
import { asConnectionFailure } from "./connection-failure.js";
import { asInvalidKeyFailure } from "./invalid-key.js";

export type GeminiExecutorOptions = ApiExecutorOptions & {
  /**
   * The provider this executor speaks for — the label on usage, chunks and failures. One wire family serves
   * several providers (`contracts/providers/descriptor.ts` `api`), so the label comes from the descriptor.
   * Defaults to `"gemini"`.
   */
  providerId?: string;
  /**
   * Endpoint root for a provider on this wire other than Google's, without the API version (the SDK appends it —
   * `api-version.ts`). Unset is Google's own root.
   */
  baseUrl?: string;
};

/** One turn of the conversation. The SDK's `Content` leaves both fields optional; sponge always sets them. */
type Turn = { role: "user" | "model"; parts: Part[] };

/**
 * The conversation with `text` at its end, as a copy. It joins the last user turn (the tool results) instead of making
 * a second user turn in a row: Gemini expects the roles to alternate.
 */
function withUserText(contents: readonly Turn[], text: string): Turn[] {
  const last = contents.at(-1);
  if (last?.role !== "user") return [...contents, { role: "user", parts: [{ text }] }];
  return [...contents.slice(0, -1), { ...last, parts: [...last.parts, { text }] }];
}

/** A part of the conversation for the debug record: its text, or what stands in for a picture or a PDF. */
function reportedPart(part: Part): string {
  const picture = part.inlineData;
  if (picture?.mimeType === PDF_MIME_TYPE) return pdfStandIn(picture.data ?? "");
  return picture ? pictureStandIn(picture.mimeType ?? "", picture.data ?? "") : (part.text ?? "");
}

export class GeminiAttemptExecutor {
  private readonly client: GoogleGenAI;
  private readonly root: string;
  private readonly providerId: string;

  constructor(private readonly options: GeminiExecutorOptions) {
    this.root = options.baseUrl || GOOGLE_API_ROOT;
    this.client = new GoogleGenAI({
      apiKey: options.apiKey,
      // Every part of where requests go is written out. Whatever is left out, the SDK reads from the environment
      // (`GOOGLE_GENAI_USE_VERTEXAI`, `GOOGLE_GEMINI_BASE_URL`, …), and the key would follow it to another server.
      vertexai: false,
      httpOptions: {
        baseUrl: this.root,
        apiVersion: GEMINI_API_VERSION,
        // Given a `fetch`, the SDK leaves Node's silence limits (300 s for the headers and between body chunks) in
        // place. On its own it turns them off, and a dead connection would then hold the session forever: the run's
        // own time limit is optional. Looked up at call time, so a replaced global `fetch` is the one used.
        fetch: (input, init) => fetch(input, init),
      },
    });
    this.providerId = options.providerId ?? "gemini";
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

    const registry = resolveTools(input, this.options);
    const toolDefs = await listToolsForModel(registry);

    const geminiTools = toolDefs.length > 0
      ? [{
          functionDeclarations: toolDefs.map((t) => ({
            name: t.name,
            description: t.description ?? "",
            parameters: sanitizeGeminiSchema(t.inputSchema ?? {}) as Schema,
          })),
        }]
      : undefined;

    // No output token limit: the API's default is the model's own maximum (`Model.output_token_limit`).
    const config: GenerateContentConfig = {
      // Stable only: the variable context rides on this turn (`_common/project-context-turn.ts`).
      ...(input.systemContext?.stable ? { systemInstruction: input.systemContext.stable } : {}),
      ...(geminiTools ? { tools: geminiTools } : {}),
      abortSignal,
      // On, the SDK asks again by itself when an answer reaches the size limit and adds up the input tokens of every
      // request, so the context would look several times fuller than it is.
      automaticContinuation: false,
      // Google keeps the requests of paid projects by default. Only Google is told: another server on this wire may
      // refuse a field it does not know.
      ...(isGoogleApiRoot(this.root) ? { store: false } : {}),
    };

    // Gemini content history; it ends before this turn (`AttemptInput.history`), which is appended below.
    const geminiHistory: Turn[] = input.history.map((e) => ({
      role: e.role === "assistant" ? "model" : "user",
      parts: [{ text: e.content }],
    }));

    // Google's advice for one picture with text is to put the text after it (T-2230). A PDF (T-2410) goes the same way.
    const turnContent = (turn: string, { pictures = [], pdf }: Pick<AttemptInput, "pictures" | "pdf"> = {}): Turn => ({
      role: "user",
      parts: [
        ...(pdf !== undefined ? [{ inlineData: { mimeType: PDF_MIME_TYPE, data: pdf.data } }] : []),
        ...pictures.map((picture): Part => ({ inlineData: { mimeType: picture.mimeType, data: picture.data } })),
        { text: turnWithProjectContext(turn, input.systemContext?.variable) },
      ],
    });

    /**
     * The executor **owns the conversation state**.
     *
     * The SDK's `chats` helper would keep the history and choose the role each message is wrapped in. The SDK
     * before this one wrapped tool results in `role:"function"`, which the Google v1beta server refuses while the
     * client-side check passed, so only a live call showed it. Because we choose the role ourselves, it is an
     * argument that tests can reach. This matches the anthropic and openai executors, which build the messages array
     * directly.
     */
    const contents: Turn[] = [
      ...geminiHistory,
      turnContent(input.turn, input),
    ];
    const turnAt = contents.length - 1;

    const deps = buildDeps(this.options, model);
    // Snapshot: the tool loop pushes onto `contents` after this call. Gemini's "model" role is reported as "assistant",
    // and a picture by type and size, so its bytes are never written to the debug record.
    input.onPromptSent?.({
      kind: "messages",
      system: input.systemContext?.stable ? [input.systemContext.stable] : [],
      messages: contents.map((c) => ({
        role: c.role === "model" ? "assistant" : "user",
        content: c.parts.map(reportedPart).join("\n"),
      })),
    });

    // Model response from the previous callModel, used by submitToolResults when recording the model turn.
    let lastModelParts: Part[] = [];
    // The server's own id of each call that came with one, by the loop's call id.
    const serverCallIds = new Map<string, string>();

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
        let stream: Awaited<ReturnType<typeof this.client.models.generateContentStream>>;
        try {
          stream = await this.client.models.generateContentStream({
            model,
            // Pass a snapshot. `contents` is a mutable array that is pushed on every turn, so
            // passing the live reference lets **an already-sent request change** depending on
            // when the SDK reads it asynchronously. A request must carry the conversation as it was then.
            contents: wrapUp !== undefined ? withUserText(contents, wrapUp) : [...contents],
            config: {
              ...config,
              // The tool list stays in place, so the cached prefix still matches.
              ...(wrapUp !== undefined && geminiTools
                ? { toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.NONE } } }
                : {}),
            },
          });
        } catch (error) {
          throwIfContextOverflow(error, GEMINI_OVERFLOW_PATTERNS);
          throw asInvalidKeyFailure(asConnectionFailure(error));
        }

        let text = "";
        // The functionCall parts **exactly as sent**. Gemini 3.x attaches a `thoughtSignature` to this part, and
        // without it returned in the next model turn, the call fails with
        // `[400] Function call is missing a thought_signature in functionCall parts`.
        const callParts: Part[] = [];
        const calls: ToolLoopCall[] = [];
        // There is no assembled answer after the stream. Counts are taken field by field, the latest winning: each
        // chunk reports running totals, and one that leaves a field out must not erase it.
        let usageMetadata: GenerateContentResponseUsageMetadata | undefined;
        let finishReason: GeminiFinishReason | undefined;
        let blockReason: string | undefined;

        try {
          for await (const chunk of stream) {
            if (abortSignal.aborted) {
              throw new DOMException("Stream aborted", "AbortError");
            }

            const candidate = chunk.candidates?.[0];
            finishReason = candidate?.finishReason ?? finishReason;
            blockReason = chunk.promptFeedback?.blockReason ?? blockReason;
            if (chunk.usageMetadata) usageMetadata = { ...usageMetadata, ...chunk.usageMetadata };

            // Read from the parts, not the SDK's `text` getter: it prints a console warning on a chunk with a call.
            for (const part of candidate?.content?.parts ?? []) {
              if (part.functionCall) {
                callParts.push(part);
                const { id: serverId, name = "", args } = part.functionCall;
                // The turn and position make an id that two same-name calls cannot share and that the same run gives
                // again. It pairs a call with its result on screen; the server's own id only goes back to the server.
                const id = `${name}_${turnIndex}_${calls.length}`;
                if (serverId) serverCallIds.set(id, serverId);
                // Model output is external input; the loop checks the arguments are an object before running.
                calls.push({ id, name, input: args });
              } else if (part.text && !part.thought) {
                text += part.text;
                onText(part.text);
              }
            }
          }
        } catch (error) {
          throwIfContextOverflow(error, GEMINI_OVERFLOW_PATTERNS);
          throw error;
        }

        // Rebuild what the model emitted as-is. Dropping the text would make the model lose its
        // own utterance in the next turn. The actual recording happens in submitToolResults after
        // the tool results return (with no tool calls, the conversation ends here and nothing is recorded).
        lastModelParts = [...(text ? [{ text }] : []), ...callParts];

        const turn: ToolLoopTurn = {
          text,
          usage: usageMetadata
            ? {
                // `promptTokenCount` includes the cached part; the contract keeps cache tokens out of `inputTokens`.
                ...splitCachedPrompt(usageMetadata.promptTokenCount ?? 0, usageMetadata.cachedContentTokenCount),
                // Thinking tokens come in their own field and are billed as output; the contract's output is all of it,
                // as the other providers report it.
                outputTokens: (usageMetadata.candidatesTokenCount ?? 0) + (usageMetadata.thoughtsTokenCount ?? 0),
              }
            : undefined,
          end: endOfTurn(finishReason, calls, blockReason),
          wire: finishReason ?? blockReason ?? null,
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
            ...executed.map(({ call, content }): Part => {
              // Gemini 3 and later pair a result with its call by this id, and answer a mismatch with an empty turn
              // instead of an error. Older models send no id, so there is none to return.
              const serverId = serverCallIds.get(call.id);
              return {
                functionResponse: {
                  ...(serverId !== undefined ? { id: serverId } : {}),
                  name: call.name,
                  response: { result: content },
                },
              };
            }),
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

      replaceTurn: (turn) => {
        contents[turnAt] = turnContent(turn);
      },
    });
  };
}
