/**
 * adapters/channels/cli/components/printed-answer.ts — The rows of a long streaming answer that are already in the
 * scrollback, and how the finished answer goes on from them (T-2187). Pure: `ReplApp` measures and draws.
 *
 * Why: a row that scrolled off the terminal cannot be taken back, and clearing the scrollback to draw the answer again
 * takes the shell history from before `sponge chat` with it. So only rows no later text can change
 * (`finalMarkdownPrefix`) are printed. When the answer is done, the rest is printed below them and nothing is cleared.
 * What is not final yet — a growing table, a paragraph still being written — is held back, even if its top is cut off.
 *
 * **A printed row is never drawn a second time.** The live area leaves the printed rows out for as long as the answer
 * is the one they came from, whatever happened to the list around them. A line that settles above the answer (a
 * warning) breaks the order on the screen, which only a redraw from the top can repair; until that redraw the list
 * stays what it was and the live area still leaves the rows out.
 */

/** Rows of an answer, printed as they are drawn in its place. `to: null` is up to its end: the answer is done. */
export type AnswerRowsItem = {
  readonly id: string;
  readonly type: "answer-rows";
  readonly text: string;
  readonly from: number;
  readonly to: number | null;
};

/** One answer some rows of which were printed before it was done. */
export type PrintedAnswer = {
  /** Its place in the list of settled items. The items in front of it were all printed before it. */
  readonly at: number;
  /** The final text its printed rows were drawn from; the answer starts with it. */
  readonly text: string;
  readonly rows: number;
  /** The terminal height they were printed at. Another height moves rows between the screen and the scrollback. */
  readonly terminalRows: number;
  readonly parts: readonly AnswerRowsItem[];
};

type ListedItem = { readonly id: string; readonly type: string; readonly text?: string };

export type PlacedAnswers<T> = {
  /** What `<Static>` prints. It only grows, until a redraw starts it over. */
  readonly items: readonly (T | AnswerRowsItem)[];
  /** Rows of the live answer that are already printed. */
  readonly liveRows: number;
  /** False when what is printed no longer leads to what should be on the screen: redraw it from the top. */
  readonly continues: boolean;
};

/**
 * Puts the printed rows in the answers' places in `items`. `previous` is the list this returned last; `live` is
 * the answer streaming now (`text` is empty when there is none) and the terminal height it is drawn at.
 */
export function placeAnswers<T extends ListedItem>(
  items: readonly T[],
  printed: readonly PrintedAnswer[],
  live: { readonly text: string; readonly terminalRows: number },
  previous: readonly (T | AnswerRowsItem)[],
): PlacedAnswers<T> {
  const last = printed.at(-1);
  if (last === undefined) return { items, liveRows: 0, continues: true };

  const isDone = (answer: PrintedAnswer): boolean => {
    const item = items[answer.at];
    return item?.type === "assistant" && item.text !== undefined && item.text.startsWith(answer.text);
  };
  const isLive = !isDone(last) && live.text.startsWith(last.text);
  const continues =
    printed.slice(0, -1).every(isDone) &&
    (isDone(last) || (isLive && last.at === items.length && last.terminalRows === live.terminalRows));
  const liveRows = isLive ? last.rows : 0;
  if (!continues) return { items: previous, liveRows, continues };

  const byPlace = new Map(printed.map((answer) => [answer.at, answer]));
  const placed = items.flatMap((item, i): (T | AnswerRowsItem)[] => {
    const answer = byPlace.get(i);
    if (answer === undefined) return [item];
    return [...answer.parts, { id: item.id, type: "answer-rows", text: item.text ?? "", from: answer.rows, to: null }];
  });
  return { items: isLive ? [...placed, ...last.parts] : placed, liveRows, continues };
}

/** The part of a streaming answer no later text can change, and the rows it takes. */
export type FinalAnswer = { readonly text: string; readonly rows: number };

/**
 * Reads the final part of a streaming answer, remembering the last reading (T-2218). It is asked on every drawing of
 * an answer that does not fit, and reading a long answer costs more the longer it is. `prefixOf` (`finalMarkdownPrefix`)
 * does not look past the last line break, so it runs again only when a line was completed; `rowsOf` runs again only
 * when the final text or the width changed. The memory belongs to the caller: one reader per screen.
 */
export function finalAnswerReader(read: {
  readonly prefixOf: (markdown: string) => string;
  readonly rowsOf: (text: string, columns: number) => number;
}): (markdown: string, columns: number) => FinalAnswer {
  let prefix: { readonly completed: string; readonly text: string } | undefined;
  let final: (FinalAnswer & { readonly columns: number }) | undefined;
  return (markdown, columns) => {
    const completed = markdown.slice(0, markdown.lastIndexOf("\n") + 1);
    if (prefix?.completed !== completed) prefix = { completed, text: read.prefixOf(completed) };
    const { text } = prefix;
    if (final?.text !== text || final.columns !== columns) {
      final = { text, columns, rows: text === "" ? 0 : read.rowsOf(text, columns) };
    }
    return { text: final.text, rows: final.rows };
  };
}

/** The answer rows to print now: those that do not fit (`overflowRows`), as far as they are final. */
export function nextAnswerRows(rows: {
  readonly overflowRows: number;
  readonly finalRows: number;
  readonly printedRows: number;
}): { readonly from: number; readonly to: number } | null {
  const to = Math.min(rows.finalRows, rows.printedRows + rows.overflowRows);
  return to > rows.printedRows ? { from: rows.printedRows, to } : null;
}

/** `printed` with one more part of the answer that will settle at place `at`. */
export function printAnswerRows(
  printed: readonly PrintedAnswer[],
  part: { readonly at: number; readonly text: string; readonly from: number; readonly to: number; readonly terminalRows: number },
): PrintedAnswer[] {
  const { at, text, from, to, terminalRows } = part;
  const last = printed.at(-1);
  const current = last?.at === at ? last : undefined;
  const item: AnswerRowsItem = { id: `answer:${at}:${from}`, type: "answer-rows", text, from, to };
  const done = current === undefined ? printed : printed.slice(0, -1);
  return [...done, { at, text, rows: to, terminalRows, parts: [...(current?.parts ?? []), item] }];
}
