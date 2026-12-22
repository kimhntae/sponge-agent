import React from "react";
import { Box, Text } from "ink";
import { useTerminalStdout } from "./use-terminal-stdout.js";
import stringWidth from "string-width";
import { ToolBlock } from "./ToolBlock.js";
import { AssistantText } from "./MarkdownText.js";
import { COLOR } from "../theme.js";

export type ChatEntry =
  | { id: string; type: "user"; text: string }
  | { id: string; type: "assistant"; text: string }
  | {
      id: string;
      type: "system";
      text: string;
      /**
       * Severity of the system message.
       *
       * Why it is needed: this entry carries everything from `/help` hints to policy warnings,
       * but it had only one color, so warnings were buried under hints. Emoji does not fix this;
       * the cause is that severity does **not** exist.
       * Unspecified renders as `"info"` (keeps the existing behavior).
       */
      severity?: "info" | "warning";
      /**
       * The lines of a running tool's result that state the same fact as this message. Never rendered:
       * the tool block reads it to leave those lines out, so the fact appears once (as this message).
       */
      toolResultText?: string;
    }
  | {
      id: string;
      type: "tool";
      toolUseId: string;
      toolName: string;
      input?: unknown;
      status: "running" | "done" | "error";
      output?: string;
      /**
       * Ran in an earlier attempt of its run, one a failover replaced (T-1350). The tool stays on screen because it
       * ran and may have had side effects; the mark says its attempt did not give the answer. Absent otherwise.
       */
      earlierAttempt?: true;
    };

// Static is position:absolute, so Box width="100%" does not stretch it to the terminal width.
// To paint a full-line background, the line must be padded to the real terminal width. Ink's text layout
// trims regular spaces (U+0020) at the end of a line, which removes the padding, so NBSP is used instead.
const PAD_CHAR = " ";

function padLineToWidth(line: string, width: number): string {
  const visible = stringWidth(line);
  return visible < width ? line + PAD_CHAR.repeat(width - visible) : line;
}

function UserEntryRow({ id, text }: { id: string; text: string }): React.ReactElement {
  const stdout = useTerminalStdout();
  const width = stdout.columns ?? 80;
  const padded = `❯ ${text}`
    .split("\n")
    .map((line) => padLineToWidth(line, width))
    .join("\n");
  return (
    <Box key={id} marginBottom={1}>
      <Text backgroundColor={COLOR.userBubble}>{padded}</Text>
    </Box>
  );
}

function ToolEntryRow({ entry, earlierAttemptLabel }: { entry: Extract<ChatEntry, { type: "tool" }>; earlierAttemptLabel: string }): React.ReactElement {
  const stdout = useTerminalStdout();
  return (
    <Box>
      <ToolBlock
        toolName={entry.toolName}
        input={entry.input}
        status={entry.status}
        output={entry.output}
        {...(entry.earlierAttempt ? { note: earlierAttemptLabel } : {})}
        columns={stdout.columns ?? 80}
      />
    </Box>
  );
}

/** A finished answer, drawn from its Markdown in the same layout as while it streamed (T-1963). */
function AssistantEntryRow({ text }: { text: string }): React.ReactElement {
  const stdout = useTerminalStdout();
  return (
    <Box marginBottom={1}>
      <AssistantText text={text} columns={stdout.columns ?? 80} mark={<Text>🧽</Text>} />
    </Box>
  );
}

/** `earlierAttemptLabel` is the mark drawn on a tool block an earlier attempt ran, in the screen's language. */
export function ChatEntryRow({ entry, earlierAttemptLabel }: { entry: ChatEntry; earlierAttemptLabel: string }): React.ReactElement | null {
  if (entry.type === "user") {
    return <UserEntryRow id={entry.id} text={entry.text} />;
  }
  if (entry.type === "assistant") {
    return <AssistantEntryRow key={entry.id} text={entry.text} />;
  }
  if (entry.type === "system") {
    // Only the color changes: no bold or dimColor is added, and the palette is not extended.
    // Red and cyan are distinct enough; a new color would force yet another color for the next request.
    const color = entry.severity === "warning" ? COLOR.warning : COLOR.info;
    return (
      <Box key={entry.id} marginBottom={1}>
        <Text color={color}>{entry.text}</Text>
      </Box>
    );
  }
  if (entry.type === "tool") {
    return <ToolEntryRow key={entry.id} entry={entry} earlierAttemptLabel={earlierAttemptLabel} />;
  }
  return null;
}
