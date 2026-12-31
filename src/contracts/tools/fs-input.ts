/**
 * contracts/tools/fs-input.ts
 *
 * Input contract for file tools (`glob`, `grep`, `read_file`, `write_file`, `edit_file`, `delete_file`,
 * `move_file`).
 *
 * Tool input from the model is external input. The schema and validation live here; tools use only the
 * result of `parse*Input`. The schema object goes to the model as the tool definition's `inputSchema`
 * (JSON Schema), so `description` is text the model reads.
 */
import { Type, type Static } from "@sinclair/typebox";
import { parserFor } from "../parse.js";
import { MODEL_COPY } from "../model-copy/catalog.js";

export const GlobInputSchema = Type.Object(
  {
    pattern: Type.String({
      description: MODEL_COPY.fields.glob.pattern,
    }),
    path: Type.Optional(
      Type.String({ description: MODEL_COPY.fields.glob.path }),
    ),
    limit: Type.Optional(
      Type.Number({ description: MODEL_COPY.fields.glob.limit, minimum: 1, maximum: 1000 }),
    ),
  },
  { additionalProperties: false },
);

export const parseGlobInput = parserFor(GlobInputSchema);

export const GrepInputSchema = Type.Object(
  {
    pattern: Type.String({ description: MODEL_COPY.fields.grep.pattern }),
    path: Type.Optional(
      Type.String({ description: MODEL_COPY.fields.grep.path }),
    ),
    glob: Type.Optional(
      Type.String({ description: MODEL_COPY.fields.grep.glob }),
    ),
    ignore_case: Type.Optional(Type.Boolean({ description: MODEL_COPY.fields.grep.ignore_case })),
    limit: Type.Optional(
      Type.Number({ description: MODEL_COPY.fields.grep.limit, minimum: 1, maximum: 1000 }),
    ),
  },
  { additionalProperties: false },
);

export const parseGrepInput = parserFor(GrepInputSchema);

/** Which part of a file to show — the same for every tool that shows one (`adapters/tools/fs/file-content.ts`). */
export const READ_RANGE_FIELDS = {
  offset: Type.Optional(
    Type.Number({ description: MODEL_COPY.fields.read_file.offset, minimum: 1 }),
  ),
  limit: Type.Optional(
    Type.Number({ description: MODEL_COPY.fields.read_file.limit, minimum: 1, maximum: 10_000 }),
  ),
  pages: Type.Optional(
    Type.String({ description: MODEL_COPY.fields.read_file.pages, pattern: "^[1-9]\\d{0,5}(-[1-9]\\d{0,5})?$" }),
  ),
  text_only: Type.Optional(Type.Boolean({ description: MODEL_COPY.fields.read_file.text_only })),
};

const ReadRangeSchema = Type.Object(READ_RANGE_FIELDS);
export type ReadRange = Static<typeof ReadRangeSchema>;

export const ReadFileInputSchema = Type.Object(
  {
    path: Type.String({ description: MODEL_COPY.fields.read_file.path }),
    ...READ_RANGE_FIELDS,
  },
  { additionalProperties: false },
);

export const parseReadFileInput = parserFor(ReadFileInputSchema);

export const WriteFileInputSchema = Type.Object(
  {
    path: Type.String({
      description: MODEL_COPY.fields.write_file.path,
    }),
    content: Type.String({ description: MODEL_COPY.fields.write_file.content }),
  },
  { additionalProperties: false },
);

export const parseWriteFileInput = parserFor(WriteFileInputSchema);

export const EditFileInputSchema = Type.Object(
  {
    path: Type.String({
      description: MODEL_COPY.fields.edit_file.path,
    }),
    old_string: Type.String({
      description: MODEL_COPY.fields.edit_file.old_string,
    }),
    new_string: Type.String({ description: MODEL_COPY.fields.edit_file.new_string }),
    replace_all: Type.Optional(
      Type.Boolean({ description: MODEL_COPY.fields.edit_file.replace_all }),
    ),
  },
  { additionalProperties: false },
);

export const parseEditFileInput = parserFor(EditFileInputSchema);

export const DeleteFileInputSchema = Type.Object(
  {
    path: Type.String({
      description: MODEL_COPY.fields.delete_file.path,
    }),
    recursive: Type.Optional(
      Type.Boolean({ description: MODEL_COPY.fields.delete_file.recursive }),
    ),
  },
  { additionalProperties: false },
);

export const parseDeleteFileInput = parserFor(DeleteFileInputSchema);

export const MoveFileInputSchema = Type.Object(
  {
    from: Type.String({ minLength: 1, description: MODEL_COPY.fields.move_file.from }),
    to: Type.String({ minLength: 1, description: MODEL_COPY.fields.move_file.to }),
  },
  { additionalProperties: false },
);

export const parseMoveFileInput = parserFor(MoveFileInputSchema);
