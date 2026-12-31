/**
 * adapters/tools/fs/edit-file-tool.ts
 *
 * Replaces part of a file by exact match. **Has side effects.**
 *
 * **Why exact match, not line numbers**: a line-based replacement **silently overwrites the wrong lines**
 * if the file has changed in the meantime. That is the worst failure mode for a write tool.
 * With exact match, zero or multiple matches **surface as errors**,
 * and the file is left untouched in every case.
 *
 * Uniqueness depends on file contents, so the tool checks it, not the policy (pure, runs before execution).
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import fs from "node:fs";
import type { Tool } from "../../../contracts/tools/registry.js";
import { EditFileInputSchema, parseEditFileInput } from "../../../contracts/tools/fs-input.js";
import type { PathAccess, PathDeclarer } from "../../../contracts/security/path-access.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { errorCode } from "../../../contracts/errors.js";
import { fillTemplate } from "../../../core/text/template.js";
import { READ_NO_LINK, WRITE_NO_LINK, linkFreeAccess } from "../../../platform/fs/link-free-path.js";
import { judgedPath, toAbsolute, lexicalPath } from "./shared.js";
import { defineTool, implementTool } from "../define-tool.js";

export const EDIT_FILE_TOOL = defineTool(
  "edit_file",
  MODEL_COPY.tools.edit_file,
  EditFileInputSchema,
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
 * Only **`new_string`** is reported, because it is the only fragment newly introduced into the file.
 * Reporting the whole file would rescan content from earlier turns on every edit.
 */
export const declareEditFilePaths =
  (workingDir: string): PathDeclarer =>
  (input: unknown): readonly PathAccess[] => {
    const parsed = parseEditFileInput(input);
    if (!parsed.ok) return [];
    return [
      {
        path: toAbsolute(workingDir, parsed.value.path),
        mode: "write",
        content: parsed.value.new_string,
        asWritten: lexicalPath(workingDir, parsed.value.path),
      },
    ];
  };

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count++;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

export function createEditFileTool(workingDir: string, logger?: StructuredLogger): Tool {
  return implementTool(EDIT_FILE_TOOL, {
    async execute(parsed, _signal, hooks): Promise<unknown> {
      if (parsed.old_string === parsed.new_string) {
        throw new Error("edit_file: old_string and new_string are identical — nothing to do.");
      }
      const target = judgedPath(hooks, "write", () => toAbsolute(workingDir, parsed.path));
      const links = await linkFreeAccess();

      let content: string;
      try {
        content = await links.atPath(target, (opened) =>
          fs.promises.readFile(opened, { encoding: "utf-8", flag: READ_NO_LINK }),
        );
      } catch (err) {
        throw new Error(
          `edit_file: cannot read file — ${errorCode(err) ?? "unknown error"}`,
        );
      }

      // ── Check: file untouched on early exit ──
      const occurrences = countOccurrences(content, parsed.old_string);
      if (occurrences === 0) {
        throw new Error("edit_file: old_string not found — file unchanged.");
      }
      if (occurrences > 1 && parsed.replace_all !== true) {
        throw new Error(fillTemplate(MODEL_COPY.results.fsErrors.editManyMatches, { count: occurrences }));
      }

      const updated =
        parsed.replace_all === true
          ? content.split(parsed.old_string).join(parsed.new_string)
          : content.replace(parsed.old_string, parsed.new_string);

      try {
        await links.atPath(target, (opened) =>
          fs.promises.writeFile(opened, updated, { encoding: "utf-8", flag: WRITE_NO_LINK }),
        );
      } catch (err) {
        throw new Error(
          `edit_file: cannot write file — ${errorCode(err) ?? "unknown error"}`,
        );
      }

      logger?.info("tool.edit_file.completed", { occurrences, replaceAll: parsed.replace_all === true });
      return `Replaced ${String(occurrences)} occurrence(s) in ${target}`;
    },
  });
}
