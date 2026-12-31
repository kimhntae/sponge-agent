/**
 * contracts/sessions/received-file-view.ts
 *
 * Input of the `received_file` tool (T-2409): the id of a file the user sent, or nothing for the list, and a path to copy
 * it to. As with `picture_view`, the file itself is never named by a path and there is no project or conversation: those
 * are the current run's. An id of any shape passes here and gets the same answer when the conversation does not hold it.
 */
import { Type } from "@sinclair/typebox";
import { MODEL_COPY } from "../model-copy/catalog.js";
import { parserFor } from "../parse.js";
import { READ_RANGE_FIELDS } from "../tools/fs-input.js";

export const RECEIVED_FILE_TOOL_NAME = "received_file";

export const ReceivedFileInputSchema = Type.Object(
  {
    id: Type.Optional(Type.String({ maxLength: 128, description: MODEL_COPY.fields.received_file.id })),
    copy_to: Type.Optional(Type.String({ pattern: "\\S", description: MODEL_COPY.fields.received_file.copy_to })),
    ...READ_RANGE_FIELDS,
  },
  { additionalProperties: false },
);

export const parseReceivedFileInput = parserFor(ReceivedFileInputSchema);
