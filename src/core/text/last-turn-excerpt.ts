/**
 * core/text/last-turn-excerpt.ts
 *
 * The last piece of an answer written over several tool turns (T-2002). Where it starts is told by the executor
 * (`AttemptOutput.lastTextStart`) and never guessed from the text: one turn's own text can hold blank lines too.
 */

/** The answer from `start` on; the whole answer when no start was given. */
export function lastTextOf(text: string, start: number | undefined): string {
  return start === undefined ? text : text.slice(start);
}
