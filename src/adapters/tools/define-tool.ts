/**
 * adapters/tools/define-tool.ts
 *
 * The one way a tool with a TypeBox input schema is defined, the one door its body is reached through, and the
 * one sentence for an input that does not match it.
 *
 * `defineTool` fills `inputSchema` (what the model is shown) and `parseInput` (what the execution funnel
 * checks a call against) from the same schema object, so the two cannot drift. A TypeBox schema is itself
 * JSON Schema, so no conversion is needed. A tool whose input needs more than the schema (defaults filled,
 * rules across fields) passes its own parser: then the funnel refuses what the body would refuse, instead of
 * letting it through to a second, different check.
 *
 * `implementTool` is where a body receives its input: it runs the definition's parser and hands the checked,
 * typed value over, so no body parses its input again (T-1548 — before, about thirty bodies re-parsed and
 * worded the failure their own way). The funnel (`_common/tool-executor.ts`) runs the same parser earlier,
 * before path declaration and policy, so a call through it never fails here; the door's check is what a
 * direct call (a test, a probe) meets, with the same sentence (`invalidInputText`).
 */
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import { parserFor, type InputOf, type InputSchema, type Parser, type SchemaIssue } from "../../contracts/parse.js";
import type { Tool, ToolCallHooks, ToolDefinition, ToolSecurity } from "../../contracts/tools/registry.js";
import { fillTemplate } from "../../core/text/template.js";

/**
 * The error a tool throws when it cannot do what was asked (bad arguments, an unknown target, a feature
 * that is off, a read or write that failed). Throwing is the only way a tool reports failure: the funnel
 * marks a thrown call failed (the CLI tool block, claudecode's `is_error`) and never reads the shape of a
 * returned value (T-1255). The message is the text the model reads — a string as is, an object as the
 * funnel would have written it (`JSON.stringify`) — so moving a returned error here does not change it.
 *
 * Refusals decided by a person or a trust boundary (approval denied, no approval window, not the owner's
 * conversation) are not failures and stay returned results, like the funnel's own policy denials.
 */
export function toolFailure(text: string | object): Error {
  return new Error(typeof text === "string" ? text : JSON.stringify(text));
}

/**
 * `security` is required: a tool cannot be defined without stating what it does, and the security tables are
 * derived from these facts (T-1516). `parse` replaces the plain schema check only for an input that needs more
 * than the advertised schema (defaults, rules across fields, `web_search`'s full set of extras); it must refuse
 * everything the advertised schema refuses, so the shape the model is shown still bounds what passes.
 */
export function defineTool<S extends InputSchema>(
  name: string,
  description: string,
  schema: S,
  security: ToolSecurity,
): ToolDefinition<InputOf<S>>;
export function defineTool<I>(
  name: string,
  description: string,
  schema: InputSchema,
  security: ToolSecurity,
  parse: Parser<I>,
): ToolDefinition<I>;
export function defineTool(
  name: string,
  description: string,
  schema: InputSchema,
  security: ToolSecurity,
  parse?: Parser<unknown>,
): ToolDefinition {
  return { name, description, inputSchema: schema, parseInput: parse ?? parserFor(schema), security };
}

/** The checked input a definition hands its body — how a body names its parameter type. */
export type ToolInput<D> = D extends ToolDefinition<infer I> ? I : never;

/** What runs a tool once its input is checked. `executeProbe` follows the `Tool.executeProbe` contract. */
export type ToolBody<I> = {
  execute(input: I, signal: AbortSignal, hooks?: ToolCallHooks): Promise<unknown>;
  executeProbe?(input: I, signal: AbortSignal, hooks?: ToolCallHooks): Promise<unknown>;
  /**
   * A refusal that does not depend on the arguments (the tool is switched off in config), thrown before the input
   * is checked: an off tool says it is off whatever it was asked, instead of correcting arguments it will not use.
   */
  refuseFirst?(): void;
};

/**
 * A `Tool` whose body receives the definition's parsed value. The probe is present only when the body has one,
 * so a tool without a probe still gets the registry's marker rather than a run. A mismatching input is a
 * `TypeError` (the kind bash threw before; still an `Error` for every other caller) and the body is not called.
 * Every failure is a rejected promise, never a synchronous throw, as the `Tool` contract returns a promise.
 */
export function implementTool<I>(definition: ToolDefinition<I>, body: ToolBody<I>): Tool {
  const checked = (input: unknown): I => {
    body.refuseFirst?.();
    const parsed = definition.parseInput(input);
    if (!parsed.ok) throw new TypeError(invalidInputText(definition.name, parsed.issues));
    return parsed.value;
  };
  const probe = body.executeProbe?.bind(body);
  return {
    definition,
    execute: async (input, signal, hooks) => body.execute(checked(input), signal, hooks),
    ...(probe
      ? { executeProbe: async (input: unknown, signal: AbortSignal, hooks?: ToolCallHooks) => probe(checked(input), signal, hooks) }
      : {}),
  };
}

/**
 * `<tool>: invalid input — <field>: <reason>; …` plus what to do next. A root-level issue has an empty
 * path; it is shown as `/` so every entry reads the same. Identical entries (a union reports one per
 * branch) appear once.
 */
export function invalidInputText(toolName: string, issues: readonly SchemaIssue[]): string {
  const described = [...new Set(issues.map((issue) => `${issue.path === "" ? "/" : issue.path}: ${issue.message}`))];
  return fillTemplate(MODEL_COPY.results.toolCall.invalidInput, {
    tool: toolName,
    issues: described.length > 0 ? described.join("; ") : "/: does not match the input schema",
  });
}
