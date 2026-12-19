import { describe, it, expect } from "vitest";
import { sanitizeGeminiSchema } from "../../../../src/adapters/providers/gemini/schema-sanitize.js";
import { UserProfileUpdateInputSchema } from "../../../../src/contracts/projects/user-profile.js";
import { ReactInputSchema } from "../../../../src/contracts/channels/message-tool-input.js";
import { WebFetchInputSchema } from "../../../../src/contracts/tools/web-input.js";

describe("sanitizeGeminiSchema", () => {
  it("removes top-level additionalProperties", () => {
    const schema = { type: "object", properties: {}, additionalProperties: false };
    expect(sanitizeGeminiSchema(schema)).toEqual({ type: "object", properties: {} });
  });

  it("removes additionalProperties from nested object schemas", () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      properties: {
        nested: { type: "object", additionalProperties: false, properties: { x: { type: "string" } } },
      },
    };
    expect(sanitizeGeminiSchema(schema)).toEqual({
      type: "object",
      properties: {
        nested: { type: "object", properties: { x: { type: "string" } } },
      },
    });
  });

  it("removes additionalProperties inside array items", () => {
    const schema = {
      type: "array",
      items: { type: "object", additionalProperties: false, properties: {} },
    };
    expect(sanitizeGeminiSchema(schema)).toEqual({
      type: "array",
      items: { type: "object", properties: {} },
    });
  });

  it("leaves schemas without additionalProperties untouched", () => {
    const schema = { type: "string", enum: ["a", "b"] };
    expect(sanitizeGeminiSchema(schema)).toEqual(schema);
  });

  it("handles primitives and null", () => {
    expect(sanitizeGeminiSchema("x")).toBe("x");
    expect(sanitizeGeminiSchema(null)).toBe(null);
    expect(sanitizeGeminiSchema(undefined)).toBe(undefined);
  });
});


describe("sanitizeGeminiSchema — literal unions (Google rejects `const`)", () => {
  const lit = (v: string | number | boolean) => ({ const: v, type: typeof v });

  it("C1 folds a string literal union into type+enum", () => {
    const out = sanitizeGeminiSchema({ anyOf: [lit("a"), lit("b")] });
    expect(out).toEqual({ type: "string", enum: ["a", "b"] });
  });

  it("C2 folds number and boolean literal unions, keeping member order", () => {
    expect(sanitizeGeminiSchema({ anyOf: [lit(1), lit(2)] })).toEqual({ type: "number", enum: [1, 2] });
    expect(sanitizeGeminiSchema({ anyOf: [lit(true), lit(false)] })).toEqual({ type: "boolean", enum: [true, false] });
  });

  it("C3 keeps sibling keys such as description", () => {
    const out = sanitizeGeminiSchema({ description: "d", anyOf: [lit("a"), lit("b")] });
    expect(out).toEqual({ description: "d", type: "string", enum: ["a", "b"] });
  });

  it("C4 folds nested occurrences (properties and array items)", () => {
    const out = sanitizeGeminiSchema({
      type: "object",
      properties: {
        slot: { anyOf: [lit("a"), lit("b")] },
        list: { type: "array", items: { anyOf: [lit("x"), lit("y")] } },
      },
    });
    const text = JSON.stringify(out);
    expect(text).not.toContain('"const"');
    expect(text).not.toContain('"anyOf"');
    expect(out).toEqual({
      type: "object",
      properties: {
        slot: { type: "string", enum: ["a", "b"] },
        list: { type: "array", items: { type: "string", enum: ["x", "y"] } },
      },
    });
  });

  it("C5 turns a lone const into a single-value enum", () => {
    expect(sanitizeGeminiSchema({ const: "x", type: "string" })).toEqual({ type: "string", enum: ["x"] });
  });

  it("C6 leaves a mixed-type const union untouched", () => {
    const schema = { anyOf: [lit("a"), lit(1)] };
    expect(sanitizeGeminiSchema(schema)).toEqual(schema);
  });

  it("C7 leaves an anyOf with a non-const member (and an empty anyOf) untouched", () => {
    const mixed = { anyOf: [lit("a"), { type: "string" }] };
    expect(sanitizeGeminiSchema(mixed)).toEqual(mixed);
    expect(sanitizeGeminiSchema({ anyOf: [] })).toEqual({ anyOf: [] });
  });

  it("T-1580 anyOf members that are null, primitives or arrays are not literals — the union stays", () => {
    for (const odd of [null, "a", 1, ["a"]]) {
      const schema = { anyOf: [lit("a"), odd] };
      expect(sanitizeGeminiSchema(schema)).toEqual(schema);
    }
  });

  it("C8 leaves an object union structure intact", () => {
    const schema = {
      anyOf: [
        { type: "object", properties: { a: { type: "string" } } },
        { type: "object", properties: { b: { type: "string" } } },
      ],
    };
    expect(sanitizeGeminiSchema(schema)).toEqual(schema);
  });

  it("C9 does not mutate its input", () => {
    const schema = { type: "object", additionalProperties: false, properties: { s: { anyOf: [lit("a"), lit("b")] } } };
    const before = JSON.stringify(schema);
    sanitizeGeminiSchema(schema);
    expect(JSON.stringify(schema)).toBe(before);
  });

  it("C10 still strips additionalProperties next to a folded union", () => {
    const out = sanitizeGeminiSchema({
      type: "object",
      additionalProperties: false,
      properties: { s: { anyOf: [lit("a"), lit("b")], additionalProperties: false } },
    });
    expect(out).toEqual({ type: "object", properties: { s: { type: "string", enum: ["a", "b"] } } });
  });

  it("emits no `const` for real tool input schemas that use literal unions", () => {
    for (const schema of [UserProfileUpdateInputSchema, ReactInputSchema, WebFetchInputSchema]) {
      expect(JSON.stringify(sanitizeGeminiSchema(schema))).not.toContain('"const"');
    }
  });
});
