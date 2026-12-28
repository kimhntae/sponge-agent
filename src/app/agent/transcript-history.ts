import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import { isCompactionSeedRunId, leadingCompactionSeedLength } from "../../core/compaction/compaction-seed.js";
import type { ContextEntry } from "../../core/compaction/types.js";
import { cutToolResult } from "../../core/sessions/cut-tool-result.js";
import { pastPictureText } from "../../core/sessions/past-picture.js";
import { INJECTED_USER_RUN_ID_PREFIX, recordedLineKind } from "../../core/sessions/recorded-line.js";
import { toolEntryText, toolOutputRef } from "../../core/sessions/tool-output-ref.js";
import { fillTemplate } from "../../core/text/template.js";
import { bareToolName, renderToolNames, type ToolNaming } from "../../core/tools/tool-name-placeholder.js";
import type { TranscriptEntry } from "./run-store.js";
import { toolRecordBlock, toolRecordLine, withoutRecordTags } from "./tool-record-block.js";

// Truncation limits to keep token counts bounded.
const INPUT_TRUNCATE_CHARS = 200;
const RESULT_TRUNCATE_CHARS = 1500;
/**
 * A past result this short is sent whole even where its line is a trace: the trace text takes up to about this much
 * itself, so replacing the result would save nothing.
 */
const TRACE_MIN_RESULT_CHARS = 200;

type ToolEntry = Extract<TranscriptEntry, { role: "tool" }>;

/**
 * A line of the record as the history will show it. `asTrace` marks a past tool line that goes out without its result
 * — the tool's name, its input, how long the result was and the reference that reads it (T-2022). The mark is set only
 * by the functions that pick the lines (`olderToolLinesAsTraces`, `pastToolLinesAsTraces`) and lives in memory: it is
 * never written to the record, where the line stays whole.
 */
export type HistoryLine = TranscriptEntry | (ToolEntry & { readonly asTrace: true });

/** Slice a string at a char boundary, removing any lone surrogates left at the cut point. */
function safeSlice(str: string, limit: number): string {
  if (str.length <= limit) return str;
  let s = str.slice(0, limit);
  // Remove a trailing lone high surrogate that lost its low surrogate pair.
  const last = s.charCodeAt(s.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) s = s.slice(0, -1);
  return s;
}

/**
 * A tool line's input as it fits in the history: whole when short, otherwise its start followed by the full length and
 * the reference the `tool_output` tool reads the whole text with (T-1152). Only the start: it says what was called, and
 * nothing is appended to an input the way an exit code is to a result — results are cut by `cutToolResult` (T-1970).
 * A line recorded without a call number has no reference, so its cut shows only the full length (T-1225).
 * The tail with a reference names `tool_output` as a placeholder filled with the attempt's naming, the same one the
 * line's tool name uses: without the name beside the cut, claudecode models re-ran the command instead of reading
 * the reference, and a written-out name would be one the MCP bridge does not have (T-1349).
 */
function fitInputToHistory(text: string, limit: number, ref: string | undefined, naming: ToolNaming): string {
  if (text.length <= limit) return text;
  const copy = MODEL_COPY.messages.toolHistory;
  const tail = ref === undefined
    ? fillTemplate(copy.cutNoRef, { total: text.length })
    : renderToolNames(fillTemplate(copy.cut, { total: text.length, ref }), naming);
  return safeSlice(text, limit) + tail;
}

/**
 * How the history is shown to the seat and model reading it. Built once per attempt and shared by every path that
 * renders that attempt's history (the direct transcript and the compaction manager's), so the two cannot differ.
 * - `ownChannel` — the channel of the seat answering now; user lines from other channels get a channel tag.
 * - `toolName` — the name the attempt's model calls an internal tool by. On claudecode tools are advertised over
 *   MCP as `mcp__sponge__<name>`, and a model copying the stored internal name from a tool line calls a tool
 *   that does not exist (T-1177). Without it tool lines show the stored name.
 * - `toolOutputReadable` — `false` when the owner's global tool rules deny `tool_output`, so no session has it. Cut
 *   lines and traces then give only the full length: a reference would point at a tool that is not there.
 */
export type HistoryView = {
  readonly ownChannel?: string;
  readonly toolName?: (name: string) => string;
  readonly toolOutputReadable?: boolean;
};

/**
 * What stands in place of a trace's result: how long it was and how to read it. It says the tool did return the text
 * and that only this copy leaves it out — a scheduled run that saw its earlier answers without any sign of the calls
 * behind them told the user those answers had been made up (T-2020).
 */
function traceOfResult(text: string, ref: string | undefined, naming: ToolNaming): string {
  const copy = MODEL_COPY.messages.toolHistory;
  if (ref === undefined) return fillTemplate(copy.traceNoRef, { total: text.length });
  return fillTemplate(renderToolNames(copy.trace, naming), { total: text.length, ref });
}

/**
 * Render a single tool-entry as one line of the tool record (`toolRecordLine`). A long result keeps its start and its
 * end, the shape it had in the turn that ran the tool, so a command's exit code and stderr are still there in the next
 * turn (T-1970). A line cut off before its tool reported a result (its `cutOff`, T-1275) shows that in place of the
 * result, so the model does not take it for a tool that printed nothing; a trace of such a line keeps it, since there
 * is no result to leave out. A result that came with a picture says the picture is not here (`pastPictureText`): it is
 * reworded after the cut, so the offset a cut names still counts in the stored text.
 */
function renderToolEntry(entry: ToolEntry & { readonly asTrace?: true }, view: HistoryView): string {
  const ref = view.toolOutputReadable === false ? undefined : toolOutputRef(entry);
  const naming = view.toolName ?? bareToolName;
  const inputStr = fitInputToHistory(toolEntryText(entry, "input"), INPUT_TRUNCATE_CHARS, ref, naming);
  const name = naming(entry.toolName);
  if (entry.cutOff !== undefined) {
    return toolRecordLine(name, inputStr, fillTemplate(MODEL_COPY.messages.toolHistory.cutOff, { why: entry.cutOff }));
  }
  const result = toolEntryText(entry, "result");
  const resultStr =
    entry.asTrace === true && result.length > TRACE_MIN_RESULT_CHARS
      ? traceOfResult(result, ref, naming)
      : cutToolResult(result, RESULT_TRUNCATE_CHARS, ref === undefined ? undefined : { ref, naming });
  return toolRecordLine(name, inputStr, `result: ${pastPictureText(entry.toolName, result, resultStr)}`);
}

/**
 * The run in progress, as a history renderer must treat it.
 * - a run id — the run composing its turn now. Until it has an assistant line, its user line and tool lines are
 *   left out: the attempt sends this turn as `AttemptInput.turn`, so the history ends before it (T-1224). Its tools
 *   reach the model only through the failover carryover (`toolCallsOfRun`). Once it has an assistant line it is
 *   history like any other run.
 * - `{ answered }` — a run that has answered but whose assistant line is not written yet: auto compaction runs
 *   right before `lifecycle.complete` writes it. Its lines are kept whole, so the summary holds its request and the
 *   tools it ran, and it is not marked unanswered.
 * - `null` — no run in progress.
 */
export type ActiveRun = string | { readonly answered: string } | null;

function activeRunIdOf(activeRun: ActiveRun): string | null {
  if (activeRun === null) return null;
  return typeof activeRun === "string" ? activeRun : activeRun.answered;
}

/**
 * Runs whose user line has no assistant line with the same `runId` — the run was aborted, failed, or cut
 * off by a Gateway stop before it could reply (the assistant line is written only on completion).
 * The run in progress (`activeRunId`) is excluded: it is either left out of the history or has answered.
 * Injected lines and compaction seed lines are not runs and are excluded too.
 */
function unansweredRunIds(entries: readonly TranscriptEntry[], activeRunId: string | null): Set<string> {
  const answered = new Set<string>();
  for (const entry of entries) {
    if (entry.role === "assistant") answered.add(entry.runId);
  }
  const unanswered = new Set<string>();
  for (const entry of entries) {
    if (entry.role !== "user") continue;
    const { runId } = entry;
    if (runId === activeRunId || answered.has(runId)) continue;
    if (isCompactionSeedRunId(runId) || runId.startsWith(INJECTED_USER_RUN_ID_PREFIX)) continue;
    unanswered.add(runId);
  }
  return unanswered;
}

/**
 * Runs that ended in a safety refusal — their assistant line carries `cutOff: "refusal"` (`run-lifecycle.ts`
 * `complete`). The provider keeps refusing while the content that drew the refusal stays in its input, so every
 * later request in the conversation would be refused too, `pwd` included (T-1198). Other cut-offs (output or
 * turn limit) are partial answers to a request the provider accepted and stay as written.
 */
function refusedRunIds(entries: readonly TranscriptEntry[]): Set<string> {
  const refused = new Set<string>();
  for (const entry of entries) {
    if (entry.role === "assistant" && entry.cutOff === "refusal") refused.add(entry.runId);
  }
  return refused;
}

/** The run whose lines the history leaves out (see `ActiveRun`): a run id with no assistant line yet. */
function turnRunIdOf(entries: readonly TranscriptEntry[], activeRun: ActiveRun): string | null {
  if (typeof activeRun !== "string") return null;
  return entries.some((entry) => entry.role === "assistant" && entry.runId === activeRun) ? null : activeRun;
}

/**
 * The tools a run has executed so far, as its tool lines record them: name and arguments only. Results are left
 * out on purpose — they may be third-party input and must not cross into the next candidate's message.
 */
export function toolCallsOfRun(
  entries: readonly TranscriptEntry[],
  runId: string,
): Array<{ toolName: string; args: unknown }> {
  const calls: Array<{ toolName: string; args: unknown }> = [];
  for (const entry of entries) {
    if (entry.role === "tool" && entry.runId === runId) calls.push({ toolName: entry.toolName, args: entry.input });
  }
  return calls;
}

function asTrace(entry: HistoryLine): HistoryLine {
  return entry.role === "tool" ? { ...entry, asTrace: true } : entry;
}

/**
 * The record with the tool lines of every other run as traces — what a scheduled run sends of its earlier runs.
 * Their results made up about 85% of what each run sent again, and a once-a-day run gets no prompt cache (T-1920).
 * Leaving the lines out altogether lost the fact that a tool had run: the second run saw a result with no call behind
 * it and corrected the first one as made up (T-2020). The given run's own tool lines stay whole: once it has answered,
 * compaction may summarise them.
 */
export function pastToolLinesAsTraces(entries: readonly HistoryLine[], runId: string): readonly HistoryLine[] {
  return entries.map((entry) => (entry.runId === runId ? entry : asTrace(entry)));
}

/**
 * A user line written in another channel than the seat now answering carries that channel as a leading `[name] `
 * tag, so the model can find the turns the catch-up note points at (T-1174). The name is the channel as the
 * line stores it — the same word `catchUpLine` uses. Lines of the own channel, lines without a channel (written
 * before the field existed) and calls that name no own channel stay untagged. Text that looks like the tool record's
 * tag loses its bracket, so the block at the end of a user message is always sponge's (`withoutRecordTags`).
 */
function markOtherChannel(entry: Extract<TranscriptEntry, { role: "user" }>, ownChannel: string | undefined): string {
  const text = withoutRecordTags(entry.text);
  if (ownChannel === undefined || entry.channel === undefined || entry.channel === ownChannel) return text;
  return `[${entry.channel}] ${text}`;
}

/**
 * Convert a raw TranscriptEntry[] into the {role, content} history an attempt sends (`AttemptInput.history`).
 *
 * Tool entries go out as a block of their own at the end of the user message their run answered
 * (`toolRecordBlock`), so the {role:"user"|"assistant", content:string} contract is preserved while the model can
 * still read what tools were called and what they returned. The assistant message holds only what the model wrote.
 * With the lines inside the answer the model took them for text it had typed: after the answer it read them as work
 * claimed first and done later and retracted earlier scheduled results that were true (T-2020), before the answer it
 * wrote such lines itself instead of calling the tool. The block joins the user message rather than standing as a
 * message of its own, so a run still adds exactly one user and one assistant message (`planCliSession`).
 *
 * Transcript turn order: [user, tool*, assistant]
 * — tool entries arrive *before* the assistant entry, so we accumulate them in
 *   pendingTools and attach them when we encounter the next entry that is not a tool line. With no user message
 *   right before them (a line recorded in the middle of the run) the block is a user message of its own.
 *
 * An unanswered run (see `unansweredRunIds`) ends with one assistant message holding the unanswered-run notice, its
 * tool record in front of it like any other run's. Without it the model reads the request as still open and carries
 * it out again on the next run (T-190); dropping the request instead would lose what "do that again" refers
 * to and which tools already ran. `activeRun` is required so that no caller can forget the run in
 * progress — marking it would tell the model not to do what the user just asked. A run composing its turn has
 * its lines left out (`ActiveRun`).
 * A refused run (see `refusedRunIds`) has its user line replaced by the refused-run notice in the same place, so
 * the model learns a request was dropped and the user/assistant turns still alternate. Its tool and assistant
 * lines are sent as before. Only what the model reads changes: the transcript, and the screen built from it,
 * keep the user's words.
 * An answer stored without any text goes out as a notice saying so, never as an empty message; the record keeps it
 * empty, so a conversation that already holds such a line opens again (T-2044).
 * A line sponge recorded in the conversation (`recordedLineKind`) gets a notice turn in front of it saying sponge
 * recorded it and the model did not write it: a scheduled result (T-1497) with its own notice, and an alert, a notice,
 * an inbox item or a skill state change (T-1665) with the shared one. The record is an assistant line right after the
 * model's own answer, and what produced it happened elsewhere, so read flat the model took it for a block it had
 * made up. The notice is a user turn, so it is skipped when the previous message is already a user turn (the turns
 * keep alternating), except that a tool record just attached there carries it along; at the start of the history it makes the history user-first again. The transcript is unchanged.
 * `view` says who reads it (`HistoryView`): the answering seat's channel and the attempt model's tool names.
 * A cut tool line's reference is the call number recorded on the line, so it does not depend on which part of the
 * record `entries` is (T-1225).
 */
export function buildHistoryMessages(
  entries: readonly HistoryLine[],
  activeRun: ActiveRun,
  view: HistoryView = {},
): Array<{ role: "user" | "assistant"; content: string }> {
  const result: Array<{ role: "user" | "assistant"; content: string }> = [];
  const pendingTools: string[] = [];
  const unanswered = unansweredRunIds(entries, activeRunIdOf(activeRun));
  const refused = refusedRunIds(entries);
  const turnRunId = turnRunIdOf(entries, activeRun);
  // True while the latest user line belongs to an unanswered run whose notice is not emitted yet.
  let openUnanswered = false;

  /** Puts text sponge wrote in the user's seat: at the end of the latest user message, or as a message of its own. */
  const addToUserSeat = (text: string): void => {
    const last = result.at(-1);
    if (last?.role === "user") last.content = `${last.content}\n\n${text}`;
    else result.push({ role: "user", content: text });
  };

  /** Sends the tool lines gathered so far. Returns whether there were any. */
  const attachToolRecord = (): boolean => {
    if (pendingTools.length === 0) return false;
    addToUserSeat(toolRecordBlock(pendingTools));
    pendingTools.length = 0;
    return true;
  };

  const closeUnansweredRun = (): void => {
    if (!openUnanswered) return;
    openUnanswered = false;
    attachToolRecord();
    result.push({ role: "assistant", content: MODEL_COPY.messages.unansweredRun.notice });
  };

  for (const entry of entries) {
    if (entry.role === "tool") {
      if (entry.runId !== turnRunId) pendingTools.push(renderToolEntry(entry, view));
      continue;
    }
    // This turn's user line goes out as `AttemptInput.turn`, not in the history.
    if (entry.role === "user" && entry.runId === turnRunId) continue;

    closeUnansweredRun();

    if (entry.role === "user") {
      // Tool lines no assistant message followed belong to what came before, not to this message.
      attachToolRecord();
      const content = refused.has(entry.runId)
        ? MODEL_COPY.messages.refusedRun.notice
        : markOtherChannel(entry, view.ownChannel);
      result.push({ role: "user", content });
      openUnanswered = unanswered.has(entry.runId);
      continue;
    }

    if (entry.role === "assistant") {
      const recorded = recordedLineKind(entry.runId);
      if (recorded !== undefined) {
        // A line sponge recorded (T-1497, T-1665): tool lines left over belong to another run, so they go out before
        // it. The notice turn in front keeps the record apart from the answer before
        // it; without it the model read the two as one turn of its own and disowned the record.
        const attached = attachToolRecord();
        const notice =
          recorded === "scheduledResult" ? MODEL_COPY.messages.scheduledResultRecord.notice : MODEL_COPY.messages.spongeRecord.notice;
        if (attached || result.at(-1)?.role !== "user") addToUserSeat(notice);
        result.push({ role: "assistant", content: entry.text });
        continue;
      }
      // A run can end with no text: an empty or cut-off answer, or a refusal (T-2044). A provider may refuse an
      // empty message, and it would be in every later request of the conversation.
      const attached = attachToolRecord();
      const notice = attached ? MODEL_COPY.messages.toolRecord.noAnswer : MODEL_COPY.messages.emptyAnswer.notice;
      result.push({ role: "assistant", content: entry.text.trim() === "" ? notice : entry.text });
      continue;
    }
  }

  closeUnansweredRun();
  attachToolRecord();

  return result;
}

/**
 * `buildHistoryMessages` for compaction input: the same messages, with the leading compaction seed
 * pair flagged so the pruner keeps it. The pruner works on `{role, content}` and cannot see `runId`,
 * the seed's only marker, so the flag is set here where the transcript is still visible.
 * A seed pair holds no tool entries, so it maps one-to-one onto the first two messages.
 * A run's compaction path passes the attempt's `view`, since these messages are what that attempt then sends.
 */
export function buildContextEntries(
  entries: readonly HistoryLine[],
  activeRun: ActiveRun,
  view: HistoryView = {},
): ContextEntry[] {
  const messages: ContextEntry[] = buildHistoryMessages(entries, activeRun, view);
  const seedLength = leadingCompactionSeedLength(entries);
  for (let i = 0; i < seedLength; i++) {
    messages[i] = { ...messages[i]!, isCompactionSeed: true };
  }
  return messages;
}

/** Where each turn starts: the index of every user line after a leading compaction seed pair, which is not a turn. */
function turnStartsOf(entries: readonly HistoryLine[]): number[] {
  const starts: number[] = [];
  for (let i = leadingCompactionSeedLength(entries); i < entries.length; i++) {
    if (entries[i]?.role === "user") starts.push(i);
  }
  return starts;
}

/** `step` as a whole number within [1, limit]. */
function cutStepOf(step: number, limit: number): number {
  return Number.isFinite(step) ? Math.min(Math.max(1, Math.floor(step)), limit) : 1;
}

/** How many of the oldest of `count` fall before a boundary that keeps at most `limit` and moves `step` at a time. */
function droppedInSteps(count: number, limit: number, step: number): number {
  return count <= limit ? 0 : Math.ceil((count - limit) / step) * step;
}

/** The turn window one run reads: `limit` counts this run's own turn, `step` is how many turns a cut drops at once. */
export type HistoryWindow = { readonly limit: number | undefined; readonly step: number | undefined };

/**
 * The window of a run that may ask for fewer earlier runs than the conversation keeps (`pastRunLimit`, cron, T-2153).
 * Without it, the conversation's own window.
 *
 * The limit is one more than `pastRunLimit` because the window counts this run's turn; a smaller conversation limit
 * wins, and one that is unset or not positive (no limit) does not. The cut moves one turn at a time: with the
 * conversation's step, a window this small would shrink to a single earlier run right after each cut. The price is that
 * once the window is full every run starts a new claudecode CLI session and writes its history to the prompt cache
 * again, which a daily schedule does anyway because the cache has expired by then.
 */
export function historyWindowFor(conversation: HistoryWindow, pastRunLimit: number | undefined): HistoryWindow {
  if (pastRunLimit === undefined) return conversation;
  const own = pastRunLimit + 1;
  const { limit } = conversation;
  return { limit: limit !== undefined && limit > 0 ? Math.min(limit, own) : own, step: 1 };
}

/**
 * Keep only the most recent `limit` user turns of a transcript.
 *
 * A turn starts at a `role: "user"` entry and runs to the next one, so tool entries belong to the turn
 * they follow and are not counted. The window starts at the `limit`-th user entry from the end.
 * A complete compaction seed pair at the start is not a turn: it is not counted and is always kept in
 * front of the window, so the summary survives a long post-compaction conversation.
 * Returns the original array reference unchanged when there is nothing to cut (no limit, or the
 * transcript has at most `limit` turns).
 *
 * `step` cuts the oldest turns `step` at a time (T-1862): once the turns pass `limit`, the window drops
 * `ceil((turns - limit) / step) * step` of them, so it keeps between `limit - step + 1` and `limit` turns and its
 * start stays put until the next cut. Cutting one turn at a time moved the start on every turn, so the history's
 * earlier part changed each run and the claudecode CLI session could never be continued (`planCliSession` needs
 * the previous history unchanged and two entries longer); a provider's prompt-cache prefix broke the same way.
 * The cut is a function of the turn count alone, so a restarted Gateway computes the same window. `step` is
 * clamped to [1, limit] — above `limit` a cut could leave no turn. The default 1 is the plain recent-turns window.
 */
export function keepRecentTurns<L extends HistoryLine>(
  entries: readonly L[],
  limit: number | undefined,
  step = 1,
): readonly L[] {
  if (!limit || limit <= 0 || entries.length === 0) return entries;

  const seedLength = leadingCompactionSeedLength(entries);
  const turnStarts = turnStartsOf(entries);
  const dropped = droppedInSteps(turnStarts.length, limit, cutStepOf(step, limit));
  if (dropped === 0) return entries;

  const windowStart = turnStarts[dropped] ?? seedLength;
  return [...entries.slice(0, seedLength), ...entries.slice(windowStart)];
}

/**
 * The record with the tool lines of older turns as traces (T-2022): the most recent turns keep their tool lines as
 * they are, because follow-up questions are about them, and the turns before send only what was called, how long the
 * result was and how to read it. Tool results older than that were most of a tool-heavy conversation's window (207,000
 * of 230,000 characters in one measured Telegram request). Requests and answers are untouched.
 *
 * Give it the conversation before the window cuts it: the boundary is the window's own arithmetic (`keepRecentTurns`)
 * on the whole turn count, so it stays put for `step` turns and then moves once. Moving it every turn would change the
 * history's earlier part every turn — the prompt-cache prefix and the claudecode CLI session (`planCliSession`) both
 * need that part unchanged. `wholeTurns` is the least number of turns at the top of a step, this turn included; it is
 * raised until it differs from the window's `limit` by a whole number of steps, so the two boundaries move on the same
 * turns whatever `limit` the user set, instead of rewriting the cache twice as often. A window no longer than that
 * has nothing to trace. Returns the original array when no turn is old enough or `wholeTurns` is unset.
 */
export function olderToolLinesAsTraces(
  entries: readonly TranscriptEntry[],
  wholeTurns: number | undefined,
  window: HistoryWindow,
): readonly HistoryLine[] {
  if (!wholeTurns || wholeTurns <= 0) return entries;
  const limit = window.limit !== undefined && window.limit > 0 ? window.limit : undefined;
  const step = cutStepOf(window.step ?? 1, limit ?? wholeTurns);
  const whole = limit === undefined ? wholeTurns : wholeTurns + ((((limit - wholeTurns) % step) + step) % step);
  const turnStarts = turnStartsOf(entries);
  const boundary = turnStarts[droppedInSteps(turnStarts.length, whole, step)];
  if (boundary === undefined || boundary === turnStarts[0]) return entries;
  return entries.map((entry, index) => (index < boundary ? asTrace(entry) : entry));
}

/**
 * Keep only the most recent `limit` lines sponge recorded in the conversation (`recordedLineKind` — scheduled
 * results, alerts, notices, inbox items, skill changes), cut `step` at a time like `keepRecentTurns` (T-1934).
 *
 * Recorded lines are assistant lines, so the turn window does not count them: a conversation that receives scheduled
 * results every day carried all of them inside its 20 turns (a median of 18 per Telegram request, up to 32). They are
 * counted here on their own instead of as turns, so a busy schedule cannot grow the history while the user's turns
 * stay as they are. Every other line keeps its place. Once the recorded lines pass `limit`, the oldest
 * `ceil((count - limit) / step) * step` of them are left out, so between `limit - step + 1` and `limit` remain and the
 * history's earlier part stays put until the next cut — the CLI session can be continued and the prompt-cache prefix
 * holds, as with the turn window. The cut is a function of the lines alone, so a restarted Gateway computes the same
 * one. `step` is clamped to [1, limit]. Returns the original array when there is nothing to cut.
 */
export function keepRecentRecordedLines<L extends HistoryLine>(
  entries: readonly L[],
  limit: number | undefined,
  step = 1,
): readonly L[] {
  if (!limit || limit <= 0) return entries;
  const recorded: number[] = [];
  entries.forEach((entry, index) => {
    if (entry.role === "assistant" && recordedLineKind(entry.runId) !== undefined) recorded.push(index);
  });
  const droppedCount = droppedInSteps(recorded.length, limit, cutStepOf(step, limit));
  if (droppedCount === 0) return entries;
  const dropped = new Set(recorded.slice(0, droppedCount));
  return entries.filter((_, index) => !dropped.has(index));
}
