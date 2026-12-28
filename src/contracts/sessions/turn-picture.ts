/**
 * contracts/sessions/turn-picture.ts
 *
 * A picture the user attached to a turn (T-2229), whatever channel it came in on. The channel saves the bytes in a
 * `TurnPictureStore` and hands the run references only; the transcript's user line keeps those references, never the
 * bytes, and the runtime reads the bytes back once per run for the model. Later turns send the earlier conversation as
 * text only, so a picture is seen by the model in the turn that carried it.
 *
 * Not `ToolPicture` with a notice: a tool's picture is outside material, this one is what the user showed.
 */
import { Type, type Static } from "@sinclair/typebox";
import type { StoreSessionKey } from "../routing/store-session-key.js";
import type { ToolPicture } from "../tools/tool-picture.js";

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
