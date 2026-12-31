/**
 * contracts/sessions/turn-picture.ts
 *
 * A picture the user attached to a turn (T-2229), whatever channel it came in on. The channel saves the bytes in a
 * `TurnPictureStore` and hands the run references only; the transcript's user line keeps those references, never the
 * bytes, and the runtime reads the bytes back once per run for the model. Later turns send the earlier conversation as
 * text only, so a picture is seen by the model in the turn that carried it.
 *
 * What a picture may be — how many, how large, which formats — is decided here for every channel: Telegram's download,
 * the `chat.send` parser and the CLI must refuse the same ones (T-2394).
 *
 * Not `ToolPicture` with a notice: a tool's picture is outside material, this one is what the user showed.
 */
import { Type, type Static } from "@sinclair/typebox";
import type { StoreSessionKey } from "../routing/store-session-key.js";
import type { ToolPicture } from "../tools/tool-picture.js";

/** How many pictures one message may bring. Telegram's own album limit. */
export const MAX_TURN_PICTURES = 10;
/** The size one picture may have, decoded; the Anthropic API's own limit for an image. */
export const MAX_TURN_PICTURE_BYTES = 5 * 1024 * 1024;

const JPEG_START = [0xff, 0xd8, 0xff];
const PNG_START = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** What the bytes are by how they start, whatever a file name or a sender calls them; `undefined` for any other format. */
export function pictureTypeOf(bytes: Uint8Array): ToolPicture["mimeType"] | undefined {
  const startsWith = (start: readonly number[]): boolean => start.every((byte, i) => bytes[i] === byte);
  if (startsWith(JPEG_START)) return "image/jpeg";
  if (startsWith(PNG_START)) return "image/png";
  return undefined;
}

/**
 * Where a saved picture is, as the transcript keeps it. An object, so a later build can add optional fields. `id` is
 * read back from the jsonl, so the store checks its shape before it touches a file (`core/sessions/turn-picture-id.ts`).
 */
export const TurnPictureRefSchema = Type.Object({ id: Type.String() });
export type TurnPictureRef = Static<typeof TurnPictureRefSchema>;

/** A picture ready for a model, with the reference it was read from. */
export type TurnPicture = ToolPicture & { readonly ref: TurnPictureRef };

/** Saved pictures of the project a session belongs to. */
export interface TurnPictureStore {
  /** Rejects when the picture could not be written. */
  save(sessionKey: StoreSessionKey, picture: ToolPicture): Promise<TurnPictureRef>;
  /** `undefined` when there is no such picture: removed, another project's, or a malformed reference. */
  read(sessionKey: StoreSessionKey, ref: TurnPictureRef): Promise<ToolPicture | undefined>;
}
