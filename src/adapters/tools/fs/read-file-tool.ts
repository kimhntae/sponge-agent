/**
 * adapters/tools/fs/read-file-tool.ts
 *
 * Reads file contents. No side effects (read-only).
 *
 * Unlike `bash cat`, offset/limit control the result size — this closes the path where one large file
 * consumes the entire context.
 *
 * The result passes through the `sanitizeToolResult` funnel in `_common/tool-executor.ts`, so the
 * injection scan applies without separate wiring. The line numbers are ours, so the shown lines are also
 * reported without them (`onUnmarkedResult`): a number between two lines would hide a phrase split over them.
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import fs from "node:fs";
import type { Tool } from "../../../contracts/tools/registry.js";
import { ReadFileInputSchema, parseReadFileInput } from "../../../contracts/tools/fs-input.js";
import type { PathAccess, PathDeclarer } from "../../../contracts/security/path-access.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { errorCode } from "../../../contracts/errors.js";
import { looksBinary, toAbsolute, lexicalPath } from "./shared.js";
import { defineTool, implementTool } from "../define-tool.js";

/** Default number of lines returned at once. */
const DEFAULT_LINE_LIMIT = 2000;
/** Per-line length limit — prevents one minified line from filling the entire result. */
const MAX_LINE_LENGTH = 2000;

export const READ_FILE_TOOL = { ...defineTool(
  "read_file",
  MODEL_COPY.tools.read_file,
  ReadFileInputSchema,
  {
    mutates: false,
    shapesLaterSessions: false,
    schedules: false,
    readsOwnerRecords: false,
    administersProjects: false,
    opensSites: false,
    ingestsExternal: false,
    declaresPaths: true,
    probeRunsReal: true,
    sendsFiles: false,
    onlyOnChannel: null,
  },
), attachesLineMarks: true as const };

/** Declares the target file as read. */
export const declareReadFilePaths =
  (workingDir: string): PathDeclarer =>
  (input: unknown): readonly PathAccess[] => {
    const parsed = parseReadFileInput(input);
    if (!parsed.ok) return [];
    return [{ path: toAbsolute(workingDir, parsed.value.path), mode: "read", asWritten: lexicalPath(workingDir, parsed.value.path) }];
  };

export function createReadFileTool(workingDir: string, logger?: StructuredLogger): Tool {
  return implementTool(READ_FILE_TOOL, {
    async execute(parsed, _signal, hooks): Promise<unknown> {
      const unmarkedAs = (result: string): string => {
        hooks?.onUnmarkedResult?.(result);
        return result;
      };
      const target = toAbsolute(workingDir, parsed.path);

      let content: string;
      try {
        content = await fs.promises.readFile(target, "utf-8");
      } catch (err) {
        // Path and permission errors tell the model what to do next — report them as-is.
        throw new Error(`read_file: cannot read file — ${errorCode(err) ?? "unknown error"}`);
      }
      if (looksBinary(content.slice(0, 4096))) {
        return unmarkedAs("[binary file — not shown]");
      }

      const lines = content.split("\n");
      const start = (parsed.offset ?? 1) - 1;
      const limit = parsed.limit ?? DEFAULT_LINE_LIMIT;
      const slice = lines.slice(start, start + limit);

      logger?.info("tool.read_file.completed", {
        totalLines: lines.length,
        returnedLines: slice.length,
        truncated: start + limit < lines.length,
      });

      if (slice.length === 0) return unmarkedAs("[no lines in the requested range]");

      const shown = slice.map((line) => line.slice(0, MAX_LINE_LENGTH));
      const remaining = lines.length - (start + slice.length);
      const rest = remaining > 0 ? `\n… ${String(remaining)} more lines` : "";
      hooks?.onUnmarkedResult?.(shown.join("\n") + rest);
      return shown.map((line, i) => `${String(start + i + 1)}\t${line}`).join("\n") + rest;
    },
  });
}
