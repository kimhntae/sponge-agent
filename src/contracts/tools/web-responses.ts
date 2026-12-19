/**
 * contracts/tools/web-responses.ts
 *
 * Shapes of the external responses the web search backends read: the Brave Search API body and
 * the `claude` CLI's stream-json lines. Both come from outside the process, so they are checked
 * here and the backends work with typed values.
 *
 * Every field the backends do not need is left out, and extra fields are allowed: the shapes are
 * deliberately looser than the providers' full formats, so a provider adding a field does not turn
 * a good response into an error. The `claude` CLI's `init` line is not here: the tool isolation check reads it,
 * so its shape is strict and shared with the other `claude` runs (`contracts/providers/claude-stream.ts`).
 */
import { Type } from "@sinclair/typebox";
import { parserFor } from "../parse.js";

export const BraveSearchResponseSchema = Type.Object({
  web: Type.Optional(
    Type.Object({
      results: Type.Optional(
        Type.Array(
          Type.Object({
            title: Type.Optional(Type.String()),
            url: Type.Optional(Type.String()),
            description: Type.Optional(Type.String()),
            age: Type.Optional(Type.String()),
          }),
        ),
      ),
    }),
  ),
});

export const parseBraveSearchResponse = parserFor(BraveSearchResponseSchema);

/** A `user` line; when its content holds a `tool_result` block it carries the WebSearch links. */
export const ClaudeUserLineSchema = Type.Object({
  type: Type.Literal("user"),
  message: Type.Optional(Type.Object({ content: Type.Optional(Type.Array(Type.Unknown())) })),
  tool_use_result: Type.Optional(Type.Unknown()),
});

export const ClaudeToolResultBlockSchema = Type.Object({ type: Type.Literal("tool_result") });

/** `tool_use_result` of a WebSearch call: `results[].content[].url` are the links the search returned. */
export const ClaudeWebSearchResultSchema = Type.Object({
  results: Type.Array(Type.Unknown()),
});
export const ClaudeWebSearchEntrySchema = Type.Object({ content: Type.Array(Type.Unknown()) });
export const ClaudeWebSearchLinkSchema = Type.Object({ url: Type.String() });

/** The final `result` line. `is_error`·`subtype` are read loosely: anything but a clean success fails. */
export const ClaudeResultLineSchema = Type.Object({
  type: Type.Literal("result"),
  subtype: Type.Optional(Type.Unknown()),
  is_error: Type.Optional(Type.Unknown()),
  result: Type.Optional(Type.Unknown()),
  structured_output: Type.Optional(Type.Unknown()),
});

export const ClaudeStructuredResultsSchema = Type.Object({ results: Type.Array(Type.Unknown()) });
export const ClaudeSearchHitSchema = Type.Object({ title: Type.String(), url: Type.String() });

export const parseClaudeUserLine = parserFor(ClaudeUserLineSchema);
export const parseClaudeToolResultBlock = parserFor(ClaudeToolResultBlockSchema);
export const parseClaudeWebSearchResult = parserFor(ClaudeWebSearchResultSchema);
export const parseClaudeWebSearchEntry = parserFor(ClaudeWebSearchEntrySchema);
export const parseClaudeWebSearchLink = parserFor(ClaudeWebSearchLinkSchema);
export const parseClaudeResultLine = parserFor(ClaudeResultLineSchema);
export const parseClaudeStructuredResults = parserFor(ClaudeStructuredResultsSchema);
export const parseClaudeSearchHit = parserFor(ClaudeSearchHitSchema);
