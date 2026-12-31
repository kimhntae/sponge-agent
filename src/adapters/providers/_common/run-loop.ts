/**
 * providers/_common/run-loop.ts
 *
 * Shared tool-use execution loop for providers (template).
 * Consolidates the abort guard, turn limit, usage aggregation, tool execution, and result
 * assembly into one implementation. Each provider executor implements only two hooks:
 *   - callModel: one model call, stream collection, and update of its own message state
 *                (mapping context overflow is the hook's own responsibility)
 *   - submitToolResults: reflects executed tool results into the provider's conversation state
 *
 * The loop also owns what a turn's end means: a hook only translates its wire's stop reason into one
 * closed `TurnEnd` (each provider's `stop-reason.ts`, an exhaustive switch over its SDK's union), and the
 * loop decides the rest, so the four executors that use it cannot drift apart on it:
 *   - every turn's end is logged at debug (`provider.turn_end` — provider, wire value, kind), so a run that
 *     stopped without an answer can be told apart afterwards;
 *   - a cut turn ends the loop without running its calls, with a warning and `cutOff` on the result;
 *   - a `final` turn whose own text is blank is `cutOff: "empty"`, even when earlier turns wrote text: the
 *     model ran tools and then said nothing, which is not a finished answer;
 *   - a call whose arguments are not a JSON object is not run (the same tool error as unreadable JSON).
 *
 * The loop also owns what happens when a model cannot take pictures (T-1870, `picture-refusal.ts`): when the request
 * after a step that sent pictures is refused, the loop withdraws that step's results, submits them again with each
 * result's pictures replaced by its text version, and calls the model once more. If that passes, the pictures were the
 * cause: the rest of this run gets text, and when the first error said that the model takes no pictures the model is
 * remembered and gets text from the start from then on (T-2254). If it is refused again, the first error is thrown as it
 * was. Each executor only puts what it is given in its wire's shape, so the four cannot
 * drift apart on this either. The user's own pictures (T-2230) are handled the same way on the run's first request:
 * refused there, the turn is replaced by its text (`replaceTurn`), and when that passes the user is told through
 * `onPicturesUnseen` — that the model takes no pictures only when the error said so, by the same reading that decides
 * whether it is remembered (T-2258). Once a request with them has passed, a later failure is not theirs. A context overflow is never
 * read as a refusal: executors throw it as its own type, without a status.
 *
 * The user's PDF (T-2410) is taken out of the turn in the same way when the first request with it is refused, but
 * nothing is remembered: the refusal is about that file (`turn-pdf.ts`).
 *
 * The loop also owns what happens at the turn limit (T-1978). Pictures are only in this run and the last turn's tool
 * results have not been read yet, so a run that just stopped there would lose them. The loop therefore calls the model
 * exactly once more with `wrapUp`, a short request to write down what it found and what is left; the executor sends it
 * with tools switched off. That text joins the answer, so the transcript carries it to the next turn. `cutOff` stays
 * `"turn-limit"` however the call ends, and the call cannot make the run worse: a failure or a blank answer is logged
 * and the run ends with the text it had. Only an abort (or the run timeout, the same signal) is thrown as on any turn.
 *
 * The loop also owns how the turns' texts become one answer (T-1995, `turn-join.ts`): it keeps the joined text it
 * returns and hands each model call the outlet (`onText`) its deltas go through, so the screen and the transcript get
 * the same breaks between turns. `ToolLoopTurn.text` stays the turn's own text. It also reports where the last text
 * starts (`lastTextStart`, T-2002); the wrap-up's text counts as one.
 *
 * The loop also owns what follows the tool results (T-2035): the assembly's `afterToolResults` line is handed to every
 * submission, the picture retry's included. Each executor puts it after all of that step's results (and pictures) — a
 * result must come first on every wire — and it stays in the run's conversation state, so the request prefix only grows.
 * An executor may leave it out where its server might refuse it (openai-chat, and anthropic with a `baseUrl`, T-2045, T-2051).
 *
 * The claudecode provider delegates the loop to a CLI subprocess, so it does not use this template.
 */
import { parseToolCallInput, type AttemptCutOff, type AttemptInput, type AttemptOutput } from "../../../contracts/execution.js";
import type { UsageAggregator } from "../../../platform/observability/usage.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { executeToolCall, toolOutcome, type ExecutorDeps, type ToolOutcome } from "./tool-executor.js";
import { recordTokenUsage, callOccupancy, hasReportedUsage } from "./token-utils.js";
import type { ModelPicture } from "../../../contracts/tools/tool-picture.js";
import { withoutKeyEcho } from "./key-echo.js";
import { isToolPictureRefusal, isTurnPictureRefusal, refusalForLog, saysModelTakesNoPictures, type PictureRefusalMemory } from "./picture-refusal.js";
import { isPdfRefusal, mayBePdfRefusal, turnWithoutPdf } from "./turn-pdf.js";
import { hasTurnPictures, turnWithoutPictures } from "./turn-pictures.js";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { errorMessage } from "../../../contracts/errors.js";
import { joinTurnText, lastTextStart, streamTurnText } from "./turn-join.js";

export type ToolLoopCall = {
  id: string;
  name: string;
  /** The arguments as the model sent them, unchecked — the loop checks they are an object before running. */
  input: unknown;
  /**
   * Set when the model's argument text could not be read as JSON. Such a call is not run: running it
   * with empty arguments would do something the model never asked for. The model gets a tool error
   * instead, so it can send the call again.
   */
  argsError?: string;
};

/**
 * How a model turn ended, closed:
 *   - `final` — the model finished; the loop ends (and reports `"empty"` when this turn's text is blank);
 *   - `tools` — run these calls and call the model again (never an empty list);
 *   - `cut` — the answer is not whole (`why`); the loop ends without running any call of this turn — a call
 *     cut mid-way has incomplete arguments, and a refused turn asked for nothing. `dropped` counts them for the log.
 * Whether to run tools is decided by whether calls were streamed, not by the stop string.
 */
export type TurnEnd =
  | { kind: "final" }
  | { kind: "tools"; calls: [ToolLoopCall, ...ToolLoopCall[]] }
  | { kind: "cut"; why: Exclude<AttemptCutOff, "turn-limit" | "empty">; dropped: number };

/** `tools` when calls were streamed, `final` otherwise — the shared rule for a normal stop. */
export function finishedTurn(calls: readonly ToolLoopCall[]): TurnEnd {
  const [first, ...rest] = calls;
  return first === undefined ? { kind: "final" } : { kind: "tools", calls: [first, ...rest] };
}

export type ToolLoopTurn = {
  /** Assistant text generated this turn: exactly the deltas given to `onText`, joined (the loop handles accumulation). */
  text: string;
  /** How the turn ended (the hook's `endOfTurn`). */
  end: TurnEnd;
  /** The wire's stop reason as received, for the `provider.turn_end` log; null when none came. */
  wire: string | null;
  /**
   * Usage for this turn. When undefined, aggregation and recording are skipped
   * (keeps each provider's existing guard).
   */
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
};

export type ToolLoopExecutedResult = {
  call: ToolLoopCall;
  /** The tool's result as it ran — what the transcript records. */
  result: unknown;
  /**
   * What the model is shown: the result as text, cut to the shared size limit — `ToolOutcome.text`, made once
   * in `executeToolCall` so every provider (claudecode included) sends the model the same thing; a hook only
   * puts it into its wire shape.
   */
  content: string;
  /**
   * Pictures the tool showed, each with its notice (`ToolOutcome.pictures`, T-1481) — for this run only; a hook puts
   * them in its wire's place. Empty for most calls.
   */
  pictures: readonly ModelPicture[];
  /** The pictures as text (`ToolOutcome.picturesAsText`, T-1870) — present when `pictures` is not empty. */
  picturesAsText?: () => Promise<string>;
};

const MAX_TURNS = 40;

export async function runToolLoop(params: {
  input: AttemptInput;
  deps: ExecutorDeps;
  model: string;
  providerName: string;
  /** The key the calls are made with: an error that quotes it loses it here, before anything logs it (`key-echo.ts`). */
  apiKey?: string | undefined;
  usageAggregator?: UsageAggregator | undefined;
  logger?: StructuredLogger | undefined;
  /** Emits a warn log when no usage was aggregated at all (the existing anthropic behavior). */
  warnOnMissingUsage?: boolean;
  /**
   * The models that refused pictures, made once by the Gateway assembly (T-1870). Absent (a unit test, a bare
   * executor), a refusal is remembered for this run only.
   */
  pictureRefusals?: PictureRefusalMemory | undefined;
  /** Where the answer's deltas go (the executor's `buildAttemptOnChunk`). Executors reach it only through `onText`. */
  onChunk?: ((text: string) => void) | undefined;
  /**
   * One model call. Every text delta goes to `onText`, which adds the break after an earlier turn's text.
   * `wrapUp` is given only on the call after the turn limit: the executor adds it as the last user text
   * of this request (not to its conversation state — the call may be repeated after a picture refusal) and makes tools
   * uncallable while keeping the tool list, because dropping the list breaks the prompt cache of the whole conversation.
   */
  callModel: (turn: number, wrapUp: string | undefined, onText: (delta: string) => void) => Promise<ToolLoopTurn>;
  /** `trailingText`, when given, goes after the results (and their pictures) as text of its own. */
  submitToolResults: (results: ToolLoopExecutedResult[], trailingText: string | undefined) => void | Promise<void>;
  /**
   * Takes back what the last `submitToolResults` added to the conversation, leaving it as it was before that call
   * (T-1870): the loop then submits the same results with their pictures as text. Required, so an executor that
   * carries pictures cannot leave a refused step without a way back.
   */
  withdrawToolResults: () => void;
  /**
   * Puts this text in place of this turn's user content, its pictures or PDF included (T-2230): the model refused them. The
   * executor adds what it always adds to the turn (the project context). Called at most once, before any tool result.
   * Required for the same reason as `withdrawToolResults`.
   */
  replaceTurn: (turn: string) => void;
}): Promise<AttemptOutput> {
  const { input, deps } = params;
  const abortSignal = input.abortSignal;
  const { providerName, model } = params;
  const trailingText = input.systemContext?.afterToolResults;

  // Text in place of pictures from the first step on, for a model that refused them before.
  let picturesAsText = params.pictureRefusals?.refuses(providerName, model) ?? false;
  // The results of the last submission, when it carried pictures — what a refusal of the next call is checked against.
  let picturesInFlight: ToolLoopExecutedResult[] | undefined;
  // The user's own pictures: on the first request until it passes, and whether the model then took them.
  let turnPicturesInFlight = hasTurnPictures(input);
  let turnPicturesTaken = false;
  // The user's PDF, on the first request until it passes. A message never brings both.
  let turnPdfInFlight = input.pdf !== undefined;

  const submit = async (executed: ToolLoopExecutedResult[]): Promise<void> => {
    const carriesPictures = executed.some((result) => result.pictures.length > 0);
    if (carriesPictures && picturesAsText) {
      params.logger?.debug("provider.pictures_as_text", { provider: providerName, model, sessionKey: input.sessionKey });
      await params.submitToolResults(await withPicturesAsText(executed), trailingText);
      picturesInFlight = undefined;
      return;
    }
    await params.submitToolResults(executed, trailingText);
    picturesInFlight = carriesPictures ? executed : undefined;
  };

  let accumulatedText = "";
  let lastStart: number | undefined;

  const callModel = async (turn: number, wrapUp?: string): Promise<ToolLoopTurn> => {
    const callOnce = async (): Promise<ToolLoopTurn> => {
      try {
        return await params.callModel(turn, wrapUp, streamTurnText(accumulatedText, (text) => params.onChunk?.(text)));
      } catch (error) {
        throw withoutKeyEcho(error, params.apiKey);
      }
    };
    // Calls once more after `takeOut` removed what was refused from the conversation. Passing proves it was the cause.
    const callWithout = async (
      refusal: unknown,
      mayBeRefusal: (error: unknown) => boolean,
      takeOut: () => void | Promise<void>,
    ): Promise<ToolLoopTurn> => {
      await takeOut();
      if (abortSignal.aborted) throw new DOMException("Run aborted", "AbortError");
      try {
        return await callOnce();
      } catch (retryError) {
        // Refused again without it: it was not the cause, so the first error stands and nothing is remembered.
        // Any other failure (overflow, network) is the one the caller has to see.
        throw mayBeRefusal(retryError) ? refusal : retryError;
      }
    };
    const where = { provider: providerName, model, sessionKey: input.sessionKey };
    // The same for pictures, the user's or a tool's: the rest of the run gets text in their place.
    const retryWithout = async (
      refusal: unknown,
      mayBeRefusal: (error: unknown) => boolean,
      takeOut: () => void | Promise<void>,
    ): Promise<ToolLoopTurn> => {
      params.logger?.info("provider.pictures_retry_as_text", where);
      const retried = await callWithout(refusal, mayBeRefusal, takeOut);
      picturesAsText = true;
      // Any other wording may be about these pictures only (one bad picture, too many), so it is not kept.
      const remembered = !turnPicturesTaken && saysModelTakesNoPictures(refusal);
      if (remembered) params.pictureRefusals?.remember(providerName, model);
      params.logger?.warn("provider.pictures_refused", { ...where, remembered, ...(remembered ? {} : refusalForLog(refusal)) });
      return retried;
    };

    try {
      const result = await callOnce();
      if (turnPicturesInFlight) {
        turnPicturesInFlight = false;
        turnPicturesTaken = true;
      }
      turnPdfInFlight = false;
      return result;
    } catch (error) {
      if (turnPdfInFlight) {
        turnPdfInFlight = false;
        if (!mayBePdfRefusal(error)) throw error;
        const reason = "refused-this-time";
        const retried = await callWithout(error, isPdfRefusal, () => params.replaceTurn(turnWithoutPdf(input, reason)));
        params.logger?.warn("provider.pdf_refused", { ...where, ...refusalForLog(error) });
        input.onPdfUnseen?.(reason);
        return retried;
      }
      if (turnPicturesInFlight) {
        turnPicturesInFlight = false;
        if (!isTurnPictureRefusal(error)) throw error;
        const retried = await retryWithout(error, isTurnPictureRefusal, () => params.replaceTurn(turnWithoutPictures(input)));
        input.onPicturesUnseen?.(saysModelTakesNoPictures(error) ? "model-takes-none" : "refused-this-time");
        return retried;
      }
      const sent = picturesInFlight;
      if (sent === undefined || !isToolPictureRefusal(error)) throw error;
      picturesInFlight = undefined;
      return retryWithout(error, isToolPictureRefusal, async () => {
        params.withdrawToolResults();
        await params.submitToolResults(await withPicturesAsText(sent), trailingText);
      });
    }
  };

  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  // Stays undefined until a turn reports the field, so "not reported" is not turned into 0.
  let totalCacheReadTokens: number | undefined;
  let totalCacheWriteTokens: number | undefined;
  // Whether any turn reported usage. Input alone is not the test: a full cache hit reports input 0.
  let reportedAny = false;
  // Peak context occupancy = last call's input(+cache) tokens (not the sum).
  let lastCallOccupied = 0;
  let cutOff: AttemptCutOff | undefined;

  // Takes in what every model call returns, the wrap-up included: its text, its usage and the log of how it ended.
  const take = (turn: number, result: ToolLoopTurn, wrapUp: boolean): void => {
    const turnStart = accumulatedText.length;
    accumulatedText = joinTurnText(accumulatedText, result.text);
    lastStart = lastTextStart(accumulatedText, turnStart, lastStart);

    if (result.usage) {
      if (hasReportedUsage(result.usage)) reportedAny = true;
      totalInputTokens += result.usage.inputTokens;
      totalOutputTokens += result.usage.outputTokens;
      if (result.usage.cacheReadTokens !== undefined) {
        totalCacheReadTokens = (totalCacheReadTokens ?? 0) + result.usage.cacheReadTokens;
      }
      if (result.usage.cacheWriteTokens !== undefined) {
        totalCacheWriteTokens = (totalCacheWriteTokens ?? 0) + result.usage.cacheWriteTokens;
      }
      lastCallOccupied = callOccupancy(result.usage);
      if (params.usageAggregator) {
        recordTokenUsage(params.usageAggregator, {
          sessionKey: input.sessionKey,
          model: params.model,
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
          cacheReadTokens: result.usage.cacheReadTokens,
          cacheWriteTokens: result.usage.cacheWriteTokens,
        });
      }
    }

    params.logger?.debug("provider.turn_end", {
      provider: params.providerName,
      model: params.model,
      sessionKey: input.sessionKey,
      turn,
      wire: result.wire,
      kind: result.end.kind,
      ...(wrapUp ? { wrapUp: true } : {}),
    });
  };

  // The one call after the turn limit (file header). Throws only when the run was aborted.
  const wrapUpAtLimit = async (): Promise<void> => {
    if (abortSignal.aborted) {
      throw new DOMException("Run aborted", "AbortError");
    }
    const where = { model: params.model, sessionKey: input.sessionKey };
    let result: ToolLoopTurn;
    try {
      result = await callModel(MAX_TURNS, MODEL_COPY.messages.turnLimit.wrapUp);
    } catch (error) {
      if (abortSignal.aborted) throw error;
      params.logger?.warn(`${params.providerName}.executor.wrap-up-failed`, { ...where, reason: "error", message: errorMessage(error) });
      return;
    }
    take(MAX_TURNS, result, true);
    // Tools were switched off, but a compatible server may ignore that: such calls are dropped, never run.
    const dropped = result.end.kind === "tools" ? result.end.calls.length : result.end.kind === "cut" ? result.end.dropped : 0;
    if (dropped > 0) {
      params.logger?.warn(`${params.providerName}.executor.wrap-up-tools-dropped`, { ...where, droppedToolCalls: dropped });
    }
    if (result.text.trim() === "") {
      params.logger?.warn(`${params.providerName}.executor.wrap-up-failed`, { ...where, reason: "empty", kind: result.end.kind, wire: result.wire });
    }
  };

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    if (abortSignal.aborted) {
      throw new DOMException("Run aborted", "AbortError");
    }

    const turnResult = await callModel(turn);
    take(turn, turnResult, false);
    const end = turnResult.end;

    if (end.kind === "cut") {
      cutOff = end.why;
      params.logger?.warn(`${params.providerName}.executor.${end.why}`, {
        model: params.model,
        sessionKey: input.sessionKey,
        turn,
        droppedToolCalls: end.dropped,
      });
      break;
    }

    if (end.kind === "final") {
      if (turnResult.text.trim() === "") {
        cutOff = "empty";
        params.logger?.warn(`${params.providerName}.executor.empty`, {
          model: params.model,
          sessionKey: input.sessionKey,
          turn,
          wire: turnResult.wire,
        });
      }
      break;
    }

    if (turn === MAX_TURNS - 1) {
      // The model still wants tools on the last allowed turn. The calls run and their results are
      // recorded; the model sees them only in the wrap-up below, so the answer is unfinished.
      cutOff = "turn-limit";
      params.logger?.warn(`${params.providerName}.executor.turn-limit`, {
        model: params.model,
        sessionKey: input.sessionKey,
        maxTurns: MAX_TURNS,
      });
    }

    const executed: ToolLoopExecutedResult[] = [];
    for (const call of end.calls) {
      const args = readArgs(call);
      const outcome = args.ok
        ? await executeToolCall({ ...call, input: args.input }, input, abortSignal, deps)
        : rejectUnparsedCall(call, args.reason, input, params);
      executed.push({
        call,
        result: outcome.value,
        content: outcome.text,
        pictures: outcome.pictures,
        ...(outcome.picturesAsText ? { picturesAsText: outcome.picturesAsText } : {}),
      });
    }
    await submit(executed);
    if (cutOff === "turn-limit") await wrapUpAtLimit();
  }

  if (params.warnOnMissingUsage && !reportedAny) {
    params.logger?.warn(`${params.providerName}.executor.usage-missing`, {
      model: params.model,
      sessionKey: input.sessionKey,
    });
  }

  return {
    assistantText: accumulatedText,
    ...(lastStart !== undefined ? { lastTextStart: lastStart } : {}),
    usage: reportedAny
      ? {
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          model: params.model,
          // Occupancy 0 means the input was not reported; leaving it out keeps the compaction decision
          // from reading "plenty of room" (the same rule as claudecode's `occupancyOf`).
          ...(lastCallOccupied > 0 ? { contextOccupiedTokens: lastCallOccupied } : {}),
          ...(totalCacheReadTokens !== undefined ? { cacheReadTokens: totalCacheReadTokens } : {}),
          ...(totalCacheWriteTokens !== undefined ? { cacheWriteTokens: totalCacheWriteTokens } : {}),
        }
      : undefined,
    ...(cutOff ? { cutOff } : {}),
  };
}

/**
 * The results with each one's pictures replaced by its text version, after its own text (T-1870). A result without
 * pictures is passed on unchanged.
 */
async function withPicturesAsText(executed: readonly ToolLoopExecutedResult[]): Promise<ToolLoopExecutedResult[]> {
  return Promise.all(
    executed.map(async (result): Promise<ToolLoopExecutedResult> => {
      if (result.pictures.length === 0) return result;
      const text = result.picturesAsText ? await result.picturesAsText() : "";
      return { call: result.call, result: result.result, content: text === "" ? result.content : `${result.content}\n\n${text}`, pictures: [] };
    }),
  );
}

/**
 * The arguments a call runs with: an object, or why it must not run. Text that was not JSON and JSON that is
 * not an object (an array, a string, a number, null) are refused alike — every tool reads named fields, and
 * running with empty arguments would do something the model never asked for.
 */
function readArgs(call: ToolLoopCall): { ok: true; input: Record<string, unknown> } | { ok: false; reason: string } {
  if (call.argsError !== undefined) return { ok: false, reason: call.argsError };
  return parseToolCallInput(call.input);
}

/**
 * The tool error a call with unreadable arguments gets instead of running. The start and result callbacks
 * still fire, so the user sees a failed tool rather than nothing; it is an error outcome, worded like the
 * ones `executeToolCall` makes when a tool throws.
 */
function rejectUnparsedCall(
  call: ToolLoopCall,
  reason: string,
  input: AttemptInput,
  params: { providerName: string; logger?: StructuredLogger | undefined },
): ToolOutcome {
  params.logger?.warn(`${params.providerName}.executor.tool-args-unparsed`, { toolName: call.name, reason });
  const result = `[Tool execution error: the arguments for ${call.name} were not a valid JSON object (${reason}). Send the call again with a JSON object as its arguments.]`;
  input.onToolCall?.(call.id, call.name, call.input);
  input.onToolResult?.(call.id, result, true);
  return toolOutcome(result, true, call.name, params.logger);
}
