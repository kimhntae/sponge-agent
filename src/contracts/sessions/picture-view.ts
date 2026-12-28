/**
 * contracts/sessions/picture-view.ts
 *
 * Input of the `picture_view` tool (T-2231): the id of a picture the user sent, or nothing for the list. There is no
 * path, project or conversation — those are the current run's, fixed by the assembly code, so an id can never name a
 * picture of another conversation or project (PM-10). An id of any shape passes here: which ids exist is the
 * conversation record's to say, and one that is not there gets the same answer whatever it looks like.
 */
import { Type } from "@sinclair/typebox";
import { MODEL_COPY } from "../model-copy/catalog.js";

export const PICTURE_VIEW_TOOL_NAME = "picture_view";

export const PictureViewInputSchema = Type.Object(
  { id: Type.Optional(Type.String({ maxLength: 128, description: MODEL_COPY.fields.picture_view.id })) },
  { additionalProperties: false },
);
