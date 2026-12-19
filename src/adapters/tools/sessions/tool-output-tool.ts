/**
 * adapters/tools/sessions/tool-output-tool.ts
 *
 * `tool_output` — the full text of a tool input or result that the conversation history cut (T-1152). The
 * history the model gets keeps only the start of a long tool line and writes a reference after it
 * (`core/sessions/tool-output-ref.ts`); this tool resolves the reference against the session record, which
 * holds every line whole. The record sits in the sealed data folder that file tools and the shell cannot
 * open (PM-06), so sponge hands the line over itself instead of opening a path.
 *
 * Scope: the conversation is the current run's, read through a getter the assembly code fills — never a
 * model argument — so a reference to another conversation or project resolves to nothing (PM-10). Every
 * session trust sees the tool: a scheduled run or a third-party conversation reads only lines it was
 * already shown.
 *
 * On claudecode the call arrives over the sponge MCP server, which lists this tool unchanged, and runs
 * here in the Gateway like any other sponge tool. Nothing here throws for a bad reference or an unreadable
 * record: each becomes a result the model can act on.
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import type { TranscriptEntryShape } from "../../../contracts/runtime.js";
import {
  parseToolOutputInput,
  TOOL_OUTPUT_MAX_CHARS,
  TOOL_OUTPUT_TOOL_NAME,
  ToolOutputInputSchema,
} from "../../../contracts/sessions/tool-output.js";
import type { Tool } from "../../../contracts/tools/registry.js";
import { defineTool, implementTool, toolFailure } from "../define-tool.js";
import { errorMessage } from "../../../contracts/errors.js";
import { findToolEntry, parseToolOutputRef, sliceChars, toolEntryText } from "../../../core/sessions/tool-output-ref.js";
import { fillTemplate } from "../../../core/text/template.js";

export { TOOL_OUTPUT_TOOL_NAME };

export const TOOL_OUTPUT_TOOL = defineTool(
  TOOL_OUTPUT_TOOL_NAME,
  fillTemplate(MODEL_COPY.tools.tool_output, { maxChars: TOOL_OUTPUT_MAX_CHARS }),
  ToolOutputInputSchema,
  {
    mutates: false,
    shapesLaterSessions: false,
    schedules: false,
    readsOwnerRecords: false,
    administersProjects: false,
    opensSites: false,
    ingestsExternal: false,
    declaresPaths: false,
    probeRunsReal: false,
    sendsFiles: false,
    onlyOnChannel: null,
  },
  parseToolOutputInput,
);

/** The conversation a call reads: the seat's key and the current run's conversation id. */
export type ToolOutputConversation = { readonly sessionKey: string; readonly sessionId: string };

export type ToolOutputToolDeps = {
  /** Every record of one conversation, rotated backups included, oldest first (`TranscriptWriter.loadAll`). */
  readonly load: (sessionKey: string, sessionId: string) => Promise<readonly TranscriptEntryShape[]>;
  /** The current run's conversation; undefined before this session's first run. */
  readonly getConversation: () => ToolOutputConversation | undefined;
};

const copy = MODEL_COPY.results.toolOutput;

export function createToolOutputTool(deps: ToolOutputToolDeps): Tool {
  return implementTool(TOOL_OUTPUT_TOOL, {
    async execute(input): Promise<unknown> {
      const { ref, part, offset, limit } = input;
      const target = parseToolOutputRef(ref);
      if (!target) throw toolFailure(fillTemplate(copy.invalidRef, { ref }));
      const conversation = deps.getConversation();
      if (!conversation) throw toolFailure(copy.noConversation);

      let entries: readonly TranscriptEntryShape[];
      try {
        entries = await deps.load(conversation.sessionKey, conversation.sessionId);
      } catch (error) {
        throw toolFailure(fillTemplate(copy.readFailed, { detail: errorMessage(error) }));
      }
      const entry = findToolEntry(entries, target);
      if (!entry) throw toolFailure(fillTemplate(copy.notFound, { ref: ref.trim() }));

      const text = toolEntryText(entry, part);
      const piece = sliceChars(text, offset, limit);
      const header = fillTemplate(copy.header, {
        ref: ref.trim(),
        tool: entry.toolName,
        part,
        start: piece.start,
        end: piece.end,
        total: text.length,
      });
      const lines = [header, piece.text];
      if (piece.end < text.length) {
        lines.push(fillTemplate(copy.more, { remaining: text.length - piece.end, next: piece.end }));
      }
      return lines.join("\n");
    },
  });
}
