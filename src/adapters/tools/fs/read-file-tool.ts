/**
 * adapters/tools/fs/read-file-tool.ts
 *
 * Reads file contents. No side effects (read-only). What the model is shown of the bytes — text, a picture (T-2396), the
 * pages of a PDF (T-2397) — is `file-content.ts`, shared with `received_file`.
 *
 * Unlike `bash cat`, offset/limit control the result size — this closes the path where one large file
 * consumes the entire context.
 *
 * The result passes through the `sanitizeToolResult` funnel in `_common/tool-executor.ts`, so the
 * injection scan applies without separate wiring.
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import fs from "node:fs";
import { fillTemplate } from "../../../core/text/template.js";
import type { Tool } from "../../../contracts/tools/registry.js";
import { ReadFileInputSchema, parseReadFileInput } from "../../../contracts/tools/fs-input.js";
import type { PathAccess, PathDeclarer } from "../../../contracts/security/path-access.js";
import type { PdfReader } from "../../../contracts/tools/pdf.js";
import { createPdfReader } from "../../../platform/pdf/pdf-reader.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { errorCode } from "../../../contracts/errors.js";
import { fileContent } from "./file-content.js";
import { READ_NO_LINK, linkFreeAccess } from "../../../platform/fs/link-free-path.js";
import { judgedPath, toAbsolute, lexicalPath } from "./shared.js";
import { defineTool, implementTool } from "../define-tool.js";

const copy = MODEL_COPY.results.readFile;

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

/** `readPdf`: without one, a reader whose time limits count wall time. */
export function createReadFileTool(workingDir: string, logger?: StructuredLogger, readPdf: PdfReader = createPdfReader()): Tool {
  return implementTool(READ_FILE_TOOL, {
    async execute(parsed, signal, hooks): Promise<unknown> {
      const target = judgedPath(hooks, "read", () => toAbsolute(workingDir, parsed.path));

      let bytes: Buffer;
      try {
        const links = await linkFreeAccess();
        bytes = await links.atPath(target, (opened) => fs.promises.readFile(opened, { flag: READ_NO_LINK }));
      } catch (err) {
        // Path and permission errors tell the model what to do next — report them as-is.
        throw new Error(`read_file: cannot read file — ${errorCode(err) ?? "unknown error"}`);
      }
      const content = await fileContent(bytes, parsed, { tool: "read_file", readPdf, signal, logger });
      if (content.kind === "shown") {
        hooks?.onUnmarkedResult?.(content.unmarked);
        return content.result;
      }
      const { binary } = content;
      const text = binary === undefined ? copy.binaryUnknown : fillTemplate(copy.binary, { kind: copy.kinds[binary] });
      hooks?.onUnmarkedResult?.(text);
      return text;
    },
  });
}
