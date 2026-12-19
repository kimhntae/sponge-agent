/**
 * contracts/parse.ts
 *
 * Builds a "parse function" from a schema. It takes external input (`unknown`) and, if the input passes,
 * returns the typed value; otherwise it returns the list of mismatched locations.
 *
 * External input is validated only in `contracts` (principle 2). Other layers never call the schema
 * library; they use only the results of these functions, so a validated value flows as a type, not a cast.
 * `issues` carries the `path` and `message` exactly as the schema library reports them. Wording shown
 * to users or the model is decided by the caller.
 */
import type { Static, TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

export type SchemaIssue = { readonly path: string; readonly message: string };

export type ParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly SchemaIssue[] };

export type Parser<T> = (input: unknown) => ParseResult<T>;

/**
 * A schema object as `parserFor` takes it. Layers outside `contracts` name it through this alias, so they
 * can hold a schema (a tool definition built from one) without importing the schema library.
 */
export type InputSchema = TSchema;

/** The value a schema accepts, named without the schema library (as `InputSchema` is). */
export type InputOf<S extends InputSchema> = Static<S>;

/**
 * Whether `value` is a plain key-value object: not `null` and not an array (`typeof [] === "object"`
 * would let an array through a shallow check). The one record guard inside `contracts`.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `value` itself when it is a record (same reference, no copy), otherwise `undefined` — for optional-chained reads. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

export type JsonRecordParse =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly reason: "not-json" | "not-record" };

/**
 * One received frame or stream line read as a record. **Never throws** for bad input: text that is not
 * JSON is `not-json`, JSON that is not a record (`null`, an array, a primitive) is `not-record`. The
 * caller drops that frame with a warning and keeps the connection (T-712). Only a `SyntaxError` is read
 * as `not-json` — any other error is a bug, not a bad frame, so it is rethrown.
 */
export function parseJsonRecord(text: string): JsonRecordParse {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return { ok: false, reason: "not-json" };
    throw error;
  }
  return isRecord(value) ? { ok: true, value } : { ok: false, reason: "not-record" };
}

export function parserFor<S extends TSchema>(schema: S): Parser<Static<S>> {
  return (input) => {
    if (Value.Check(schema, input)) return { ok: true, value: input };
    const issues = [...Value.Errors(schema, input)].map((e) => ({ path: e.path, message: e.message }));
    return { ok: false, issues };
  };
}
