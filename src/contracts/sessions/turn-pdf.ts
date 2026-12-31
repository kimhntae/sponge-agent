/**
 * contracts/sessions/turn-pdf.ts
 *
 * A PDF the user sent with a turn, on its way to the model as it is (T-2410): the provider reads each page as text and
 * picture, and sponge does not open it. Kept apart from `TurnPicture`, because what goes wrong with it is about the one
 * file (a password, damage, its length), never a sign that the model sees no pictures.
 *
 * Only that turn carries it. The file stays with the received files (`received-file.ts`) and the transcript keeps a mark.
 */
export const PDF_MIME_TYPE = "application/pdf";

export type TurnPdf = {
  /** Base64, without a `data:` prefix. */
  readonly data: string;
  /** Bytes of the file itself, not of `data`. */
  readonly size: number;
};
