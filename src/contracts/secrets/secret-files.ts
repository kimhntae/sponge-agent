/**
 * contracts/secrets/secret-files.ts
 *
 * The two files behind the stored secrets, both under `state/` (sealed from the agent):
 *
 * - `secrets.json`, the list: which secrets were stored, where, and when. Never a value. A name that is not listed is
 *   not looked up, so a user who stored nothing never has the keychain asked. The place is kept per item, so an old
 *   config file put back does not make a stored value disappear.
 * - `secret-values.json`, the values kept in a file instead of the keychain, in plain text and owner-only.
 *
 * Two files, so that a keychain user has no file with a place for values.
 */
import { Type, type Static } from "@sinclair/typebox";
import { persistedFormat } from "../persisted-format.js";

export const SECRET_LIST_VERSION = 1;

export const SecretListEntrySchema = Type.Object(
  {
    name: Type.String({ minLength: 1 }),
    alias: Type.String({ minLength: 1 }),
    place: Type.Union([Type.Literal("keychain"), Type.Literal("file")]),
    /** ISO time of the last write. A running Gateway reads the value again when this changes. */
    savedAt: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
export type SecretListEntry = Static<typeof SecretListEntrySchema>;

export const SecretListFileSchema = Type.Object(
  { version: Type.Literal(SECRET_LIST_VERSION), secrets: Type.Array(SecretListEntrySchema) },
  { additionalProperties: false },
);
export const secretListFileFormat = persistedFormat(SecretListFileSchema);

export const SECRET_VALUES_VERSION = 1;

export const SecretValuesFileSchema = Type.Object(
  {
    version: Type.Literal(SECRET_VALUES_VERSION),
    values: Type.Array(
      Type.Object(
        {
          name: Type.String({ minLength: 1 }),
          alias: Type.String({ minLength: 1 }),
          value: Type.String({ minLength: 1 }),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type SecretValuesFile = Static<typeof SecretValuesFileSchema>;
export const secretValuesFileFormat = persistedFormat(SecretValuesFileSchema);
