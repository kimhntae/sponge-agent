/**
 * contracts/providers/google-error.ts
 *
 * The error Google's Gemini API answers with, as far as sponge reads it: the machine-readable `reason` of each entry
 * in `details`. Extra fields are allowed, and an entry without a `reason` (a localized message) is a valid one.
 */
import { Type } from "@sinclair/typebox";
import { parserFor } from "../parse.js";

export const parseGoogleErrorDetails = parserFor(Type.Array(Type.Object({ reason: Type.Optional(Type.String()) })));
