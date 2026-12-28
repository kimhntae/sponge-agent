/**
 * adapters/providers/gemini/schema-sanitize.ts
 *
 * Sanitizes sponge tool schemas (TypeBox, including `additionalProperties: false`) before they are
 * passed to Gemini as a function declaration's `parameters`.
 *
 * **Why this is needed**: `parameters` takes the `Schema` type of the Gemini API, a closed subset of OpenAPI.
 * It has no `additionalProperties`, and the Google server rejects it as an unknown field with
 * `400 Bad Request`.
 * All sponge tool schemas are defined with `Type.Object(..., { additionalProperties: false })`, so
 * passing them through as-is makes every request with at least one registered tool fail.
 *
 * **`const` literals**: TypeBox emits `Type.Union([Type.Literal("a"), Type.Literal("b")])` as
 * `anyOf: [{ const: "a", type: "string" }, ...]`, and Google rejects the unknown field `const` the same
 * way (`Unknown name "const"`). A union whose members are all `const` of one primitive type is folded
 * into `{ type, enum }`; a lone `const` becomes a one-value `enum`. Any other `anyOf` is left as-is so
 * its meaning is never changed silently.
 *
 * **Limit**: the SDK (`@google/genai`) converts this schema once more and throws, before any request, on a node with
 * both `type` and `anyOf`. No sponge tool has one; `executor-wire.test.ts` sends every built-in tool through the SDK.
 */
import { isRecord } from "../../../contracts/parse.js";

type Primitive = string | number | boolean;

function isPrimitive(value: unknown): value is Primitive {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

/** The `{ const, type? }` member shape TypeBox emits for a literal, or undefined when it is anything else. */
function literalOf(member: unknown): { value: Primitive; type: string } | undefined {
  if (!isRecord(member)) return undefined;
  const record = member;
  const value = record["const"];
  if (!isPrimitive(value)) return undefined;
  const type = record["type"] ?? typeof value;
  if (type !== typeof value) return undefined;
  const extraKeys = Object.keys(record).filter((key) => key !== "const" && key !== "type");
  return extraKeys.length === 0 ? { value, type: typeof value } : undefined;
}

/** Folds `anyOf` of same-typed literals into `{ type, enum }`; undefined when the shape does not qualify. */
function foldLiteralUnion(members: unknown[]): { type: string; enum: Primitive[] } | undefined {
  if (members.length === 0) return undefined;
  const literals = members.map(literalOf);
  const first = literals[0];
  if (first === undefined) return undefined;
  const values: Primitive[] = [];
  for (const literal of literals) {
    if (literal === undefined || literal.type !== first.type) return undefined;
    values.push(literal.value);
  }
  return { type: first.type, enum: values };
}

export function sanitizeGeminiSchema(schema: unknown): unknown {
  return sanitizeNode(schema, false);
}

/** `inUnfoldableUnion`: a direct member of an `anyOf` that could not be folded keeps its own `const`. */
function sanitizeNode(schema: unknown, inUnfoldableUnion: boolean): unknown {
  if (Array.isArray(schema)) {
    return schema.map((item) => sanitizeNode(item, false));
  }
  if (schema !== null && typeof schema === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(schema)) {
      if (key === "additionalProperties") continue;
      if (key === "anyOf" && Array.isArray(value)) {
        const folded = foldLiteralUnion(value);
        if (folded !== undefined) {
          result["type"] = folded.type;
          result["enum"] = folded.enum;
        } else {
          result[key] = value.map((member) => sanitizeNode(member, true));
        }
        continue;
      }
      if (key === "const" && isPrimitive(value) && !inUnfoldableUnion) {
        result["enum"] = [value];
        if (result["type"] === undefined) result["type"] = typeof value;
        continue;
      }
      result[key] = sanitizeNode(value, false);
    }
    return result;
  }
  return schema;
}
