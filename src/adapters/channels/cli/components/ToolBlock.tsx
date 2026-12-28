import React, { useState, useEffect } from "react";
import { Box, Text } from "ink";
import stringWidth from "string-width";
import { COLOR } from "../theme.js";
import { isRecord } from "../../../../contracts/parse.js";

import { SPINNER_FRAMES } from "./spinner.js";
import { bashOutputPreview } from "../bash-output-preview.js";
import { MIN_VISIBLE_WIDTH, truncateToWidth } from "../truncate-to-width.js";

const OUTPUT_TAIL_LINES = 3;

type Props = {
  toolName: string;
  input?: unknown;
  status: "running" | "done" | "error";
  output?: string;
  /** Terminal width; the header line shows as much of the input as fits on one row. */
  columns?: number;
  /**
   * A short mark after the header (` · <note>`), drawn dim with the header: the block is past, not this answer's
   * work — an earlier attempt's tool after a failover (T-1350). Absent, the block is drawn as before.
   */
  note?: string;
  /** A running tool drawn without its spinner: the run-state face above the input is what moves (T-2085). */
  still?: boolean;
};

const DEFAULT_COLUMNS = 80;
// Output tail rows sit in a box indented by OUTPUT_INDENT and start with OUTPUT_MARK.
const OUTPUT_INDENT = 2;
const OUTPUT_MARK = "⎿  ";

/** `width` is the display cells left for the input on the header row. */
function formatInput(input: unknown, width: number): string | null {
  if (input === null || input === undefined) return null;
  if (typeof input === "string") return truncateToWidth(input.replace(/\n/g, " ").trim(), width) || null;
  if (isRecord(input)) {
    const obj = input;
    // Common patterns: command, query, url, path, prompt, skill
    const primary = obj["command"] ?? obj["query"] ?? obj["url"] ?? obj["path"] ?? obj["prompt"] ?? obj["skill"];
    if (typeof primary === "string") {
      return truncateToWidth(primary.replace(/\n/g, " ").trim(), width) || null;
    }
  }
  return null;
}

/** `name(input)` on one row, the input cut to what is left of `width`. */
export function toolHeader(toolName: string, input: unknown, width: number): string {
  const inputLabel = formatInput(input, Math.max(MIN_VISIBLE_WIDTH, width - stringWidth(`${toolName}()`)));
  return inputLabel ? `${toolName}(${inputLabel})` : toolName;
}

/**
 * The last lines of the output, each cut to `width` cells. Lines are counted as the output breaks them, so one long
 * unbroken line (a fetched JSON body) is one row here instead of being folded by the terminal over a whole screen.
 * A `bash` success shows the end of its stdout, not the exit code and cwd its result text ends with (T-2383).
 */
function outputTail(toolName: string, output: string, width: number): { lines: string[]; extra: number } {
  const preview = toolName === "bash" ? bashOutputPreview(output) : null;
  const lines = preview?.lines ?? output.trimEnd().split("\n").filter((l) => l.trim());
  const shown = lines.slice(-OUTPUT_TAIL_LINES).map((line) => truncateToWidth(line, width));
  const extra = Math.max(0, lines.length - OUTPUT_TAIL_LINES) + (preview?.otherLines ?? 0);
  return { lines: shown, extra };
}

export function ToolBlock({ toolName, input, status, output, columns = DEFAULT_COLUMNS, note, still = false }: Props): React.ReactElement {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    if (status !== "running" || still) return;
    const id = setInterval(() => setFrame((f) => (f + 1) % SPINNER_FRAMES.length), 80);
    return () => clearInterval(id);
  }, [status, still]);

  // Row layout: icon + space, then `name(` input `)`. One column stays free so the row never wraps.
  const suffix = note !== undefined ? ` · ${note}` : "";
  const color = status === "error" ? COLOR.danger : status === "running" ? COLOR.running : COLOR.success;
  const icon = status === "running" && !still ? SPINNER_FRAMES[frame] : "⏺";
  const header = toolHeader(toolName, input, columns - 1 - stringWidth(`⏺ ${suffix}`)) + suffix;

  if (status === "running") {
    return <Text color={color}>{icon} {header}</Text>;
  }

  // Same rule as the header: one column stays free so a tail row never wraps.
  const outputWidth = Math.max(MIN_VISIBLE_WIDTH, columns - 1 - OUTPUT_INDENT - stringWidth(OUTPUT_MARK));
  const tail = output ? outputTail(toolName, output, outputWidth) : null;

  return (
    <Box flexDirection="column">
      <Text color={color} dimColor={note !== undefined}>{icon} {header}</Text>
      {tail && tail.lines.length > 0 && (
        <Box flexDirection="column" marginLeft={OUTPUT_INDENT}>
          {tail.lines.map((line, i) => (
            <Text key={i} dimColor>{OUTPUT_MARK}{line}</Text>
          ))}
          {tail.extra > 0 && <Text dimColor>   … +{tail.extra} lines</Text>}
        </Box>
      )}
    </Box>
  );
}
