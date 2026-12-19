/**
 * contracts/providers/claude-stream.ts
 *
 * Lines of the `claude` CLI's stream-json output whose meaning sponge decides by shape: the `init` line, and the
 * `assistant` line the CLI writes itself for a failed model call (`claudeCliErrorText`).
 *
 * **`init`**: this is the one place that says what a valid one is.
 * Every run that starts `claude` (conversation, one-shot, web search) decides from this line whether its
 * tool isolation holds, so the shape is strict where that decision reads it.
 *
 * **Recognizing the line and checking its shape are separate on purpose.** One schema for both would turn a
 * malformed `init` into "not an `init` line", and the check it should have failed would be skipped.
 */
import { Type, type Static } from "@sinclair/typebox";
import { asRecord, parserFor } from "../parse.js";

/** Any `system/init` line, whatever its other fields look like. */
export const ClaudeInitMarkerSchema = Type.Object({
  type: Type.Literal("system"),
  subtype: Type.Literal("init"),
});

/**
 * A valid `init`: `tools` is there and every entry is a name. An entry of another type is not dropped — a tool
 * that cannot be named cannot be checked, so the whole line is invalid. `mcp_servers` stays open because each
 * run reads it by its own rule.
 */
export const ClaudeInitSchema = Type.Object({
  type: Type.Literal("system"),
  subtype: Type.Literal("init"),
  tools: Type.Array(Type.String()),
  mcp_servers: Type.Optional(Type.Unknown()),
});

export type ClaudeInit = Static<typeof ClaudeInitSchema>;

export const parseClaudeInitMarker = parserFor(ClaudeInitMarkerSchema);
export const parseClaudeInit = parserFor(ClaudeInitSchema);

/**
 * The `assistant` line the CLI writes in the model's place when a model call failed (T-1991). Both marks are required.
 * Measured 2026-12-13 (claude 2.1.346): every failure line carried both — HTTP errors, an over-long prompt, a refusal,
 * the output and context limits, a response cut midway. `<synthetic>` alone is not an error: the output of a local
 * command (`/cost`) carries that model name and is the run's answer. The text is not a mark either: the words change
 * with the CLI version, some do not start with "API Error", and a model can answer with the same ones.
 */
export const ClaudeCliErrorLineSchema = Type.Object({
  type: Type.Literal("assistant"),
  is_api_error_message: Type.Literal(true),
  message: Type.Object({
    model: Type.Literal("<synthetic>"),
    content: Type.Optional(Type.Unknown()),
  }),
});

const parseClaudeCliErrorLine = parserFor(ClaudeCliErrorLineSchema);

/** The text of an error line the CLI wrote itself (empty when it has none), or undefined for any other line. */
export function claudeCliErrorText(line: unknown): string | undefined {
  const parsed = parseClaudeCliErrorLine(line);
  if (!parsed.ok) return undefined;
  const { content } = parsed.value.message;
  if (!Array.isArray(content)) return "";
  return content
    .map((block: unknown) => {
      const record = asRecord(block);
      return record?.["type"] === "text" && typeof record["text"] === "string" ? record["text"] : "";
    })
    .filter(Boolean)
    .join("\n");
}
