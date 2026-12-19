/**
 * providers/_common/turn-join.ts
 *
 * How the texts of consecutive tool turns become one answer (T-1995). A model that uses tools writes a piece of text
 * per turn; put end to end they run together, and a heading, table or list that opens the next piece stops being one.
 * So a blank line goes between them — only between turns, only when both sides have text, and only when neither
 * side already breaks the line there.
 *
 * The answer exists twice: streamed to the screen piece by piece and returned whole for the transcript. Both
 * functions here use the same rule, so for any way of cutting a turn into deltas the streamed pieces add up to the
 * joined text. What the model is sent back is neither: each executor resends the turn's own text, untouched, so the
 * cached prefix stays the same.
 *
 * Where the last turn's text starts in the joined answer is counted here too (T-2002), so every executor reports the
 * same place.
 */

const TURN_BREAK = "\n\n";

const isBlank = (text: string): boolean => text.trim() === "";

/** What goes between the answer so far and the next turn's text; both hold more than whitespace. */
function breakBetween(before: string, turn: string): string {
  const trailing = before.slice(before.trimEnd().length);
  const leading = turn.slice(0, turn.length - turn.trimStart().length);
  return trailing.includes("\n") || leading.includes("\n") ? "" : TURN_BREAK;
}

/** The answer so far with one more turn's text. A turn without text adds nothing. */
export function joinTurnText(before: string, turn: string): string {
  if (isBlank(before)) return before + turn;
  if (isBlank(turn)) return before;
  return before + breakBetween(before, turn) + turn;
}

/**
 * Where the last text starts after one more turn: `joined` is the answer with that turn, `turnStart` its length before
 * it, `previous` the place known until then. It is the first visible character of the turn. A turn without text keeps
 * `previous`; the answer's first text has no place of its own (`undefined`), since the answer is then one piece.
 */
export function lastTextStart(joined: string, turnStart: number, previous: number | undefined): number | undefined {
  const turn = joined.slice(turnStart);
  if (isBlank(turn)) return previous;
  if (isBlank(joined.slice(0, turnStart))) return undefined;
  return turnStart + (turn.length - turn.trimStart().length);
}

/**
 * The same join for a turn that arrives as deltas: returns the function to pass each delta to. After earlier text, a
 * turn's leading whitespace is held until its first visible character, because only then is it known whether the turn
 * has text and whether it brings its own line break. With no earlier text nothing is held.
 */
export function streamTurnText(before: string, emit: (text: string) => void): (delta: string) => void {
  let opened = isBlank(before);
  let held = "";
  return (delta) => {
    if (opened) {
      emit(delta);
      return;
    }
    held += delta;
    if (isBlank(held)) return;
    opened = true;
    emit(breakBetween(before, held) + held);
  };
}
