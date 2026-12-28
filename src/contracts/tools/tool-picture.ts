/**
 * contracts/tools/tool-picture.ts
 *
 * How a tool hands the model a picture along with its text (T-1481): it returns a `PictureToolResult`, and the
 * execution funnel (`adapters/providers/_common/tool-executor.ts`) splits it. The text takes the usual road —
 * name filling, credential masking, injection scan, the result hook, the transcript — and the pictures go only to
 * the model, in this run, each provider in its own wire shape. So the transcript keeps the saved file's path, never
 * the picture's bytes, and the picture is not replayed on later turns.
 *
 * **Why a class, not a shape.** Tools such as `web_fetch` return objects parsed from outside JSON; if the funnel
 * recognized pictures by the shape `{ text, pictures }`, a page could plant one. A parsed JSON value is never an
 * instance of this class, so only a tool's own code can attach a picture.
 */

/** A picture as base64 bytes. The two formats are the ones every provider accepts. */
export type ToolPicture = {
  readonly mimeType: "image/png" | "image/jpeg";
  /** Base64, without a `data:` prefix. */
  readonly data: string;
};

/** A picture on its way to the model, with the notice that goes right before it on every provider. */
export type ModelPicture = ToolPicture & {
  /** Says whose picture it is (`PictureOrigin`) and that text inside it is not an instruction. */
  readonly notice: string;
};

/**
 * Whose picture a tool shows, which decides the notice before it (T-2231): `outside` is a page's or someone else's,
 * `user` is one the user attached to an earlier turn. The tool names the origin and the funnel owns the words, so no
 * tool can drop the warning from an outside picture by writing its own.
 */
export type PictureOrigin = "outside" | "user";

/**
 * A tool result that carries pictures for the model next to its text. `shownBy` is `outside` unless the tool says
 * otherwise: a tool that forgets it gets the stricter notice.
 *
 * `textInstead` (T-1870) is what the pictures show, as text, for a model that cannot take pictures. It is a function
 * so it costs nothing when the model can see: it runs only when the run loop sends text in place of the pictures,
 * and the funnel puts what it returns through the same masking and injection scan as any tool text.
 */
export class PictureToolResult {
  constructor(
    readonly text: string,
    readonly pictures: readonly ToolPicture[],
    readonly textInstead?: () => Promise<string>,
    readonly shownBy: PictureOrigin = "outside",
  ) {}
}
