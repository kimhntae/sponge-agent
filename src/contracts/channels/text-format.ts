/**
 * contracts/channels/text-format.ts
 *
 * Who wrote a text decides how it is read: the model writes Markdown, sponge writes plain sentences in which `*`,
 * `_` and `<` mean themselves. The place that knows the writer says so, and no one later guesses it from the
 * characters (T-2014). A message can hold both, so what a channel sends is a list of segments.
 */

export type TextFormat = "markdown" | "plain";

/** A stretch of a message in one format. The message is its segments' texts joined with nothing between them. */
export type TextSegment = { readonly text: string; readonly format: TextFormat };
