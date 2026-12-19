/**
 * adapters/tools/fs/write-file-tool.ts
 *
 * Writes the whole file with new contents. **Has side effects.**
 *
 * Path control is not done here. `PathBoundaryPolicy` decides against the write allowlist
 * **before** execution, and `InjectionWritePolicy` blocks contamination of managed files
 * **before** execution. The tool only reports the path and content honestly.
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import fs from "node:fs";
import path from "node:path";
import type { Tool } from "../../../contracts/tools/registry.js";
import { WriteFileInputSchema, parseWriteFileInput } from "../../../contracts/tools/fs-input.js";
import type { PathAccess, PathDeclarer } from "../../../contracts/security/path-access.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { errorCode } from "../../../contracts/errors.js";
import { toAbsolute, lexicalPath } from "./shared.js";
import { defineTool, implementTool } from "../define-tool.js";

export const WRITE_FILE_TOOL = defineTool(
  "write_file",
  MODEL_COPY.tools.write_file,
  WriteFileInputSchema,
  {
    mutates: true,
    shapesLaterSessions: false,
    schedules: false,
    readsOwnerRecords: false,
    administersProjects: false,
    opensSites: false,
    ingestsExternal: false,
    declaresPaths: true,
    probeRunsReal: false,
    sendsFiles: false,
    onlyOnChannel: null,
  },
);

/**
 * Declares the target file as a **write** and passes along the incoming content.
 * The `PathAccess` union requires `content`, so it cannot be omitted.
 */
export const declareWriteFilePaths =
  (workingDir: string): PathDeclarer =>
  (input: unknown): readonly PathAccess[] => {
    const parsed = parseWriteFileInput(input);
    if (!parsed.ok) return [];
    return [
      {
        path: toAbsolute(workingDir, parsed.value.path),
        mode: "write",
        content: parsed.value.content,
        asWritten: lexicalPath(workingDir, parsed.value.path),
      },
    ];
  };

export function createWriteFileTool(workingDir: string, logger?: StructuredLogger): Tool {
  return implementTool(WRITE_FILE_TOOL, {
    async execute(parsed): Promise<unknown> {
      const target = toAbsolute(workingDir, parsed.path);

      try {
        // The policy decision is already made, so this path is inside the write allowance.
        // If the order were reversed, only directories would remain at a rejected path.
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await fs.promises.writeFile(target, parsed.content, "utf-8");
      } catch (err) {
        throw new Error(
          `write_file: cannot write file — ${errorCode(err) ?? "unknown error"}`,
        );
      }

      const bytes = Buffer.byteLength(parsed.content, "utf8");
      logger?.info("tool.write_file.completed", { bytes });
      // Does not echo the content back: the model just sent it, so echoing wastes tokens.
      return `Wrote ${String(bytes)} bytes to ${target}`;
    },
  });
}
