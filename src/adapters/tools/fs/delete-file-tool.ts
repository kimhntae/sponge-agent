/**
 * adapters/tools/fs/delete-file-tool.ts
 *
 * Deletes a file, symlink, or directory. **Has side effects and is irreversible.**
 *
 * Path control does not happen here. `PathBoundaryPolicy` rejects targets **outside** the boundary, and
 * `DeleteGuardPolicy` rejects protected targets **inside** the boundary (working root, managed files,
 * skills, `.git`, repo documents) **before** execution. The tool only reports, truthfully, the target
 * and whether deletion is recursive.
 *
 * `ElevatedExecPolicy` keeps blocking bash `rm -f`/`-r`, because the target path cannot be reliably
 * extracted from shell text (variables and substitutions). Deletion is handled by this tool, which takes
 * the path as an argument.
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import fs from "node:fs";
import type { Tool } from "../../../contracts/tools/registry.js";
import { DeleteFileInputSchema, parseDeleteFileInput } from "../../../contracts/tools/fs-input.js";
import type { PathAccess, PathDeclarer } from "../../../contracts/security/path-access.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { isNotFound } from "../../../platform/fs/errors.js";
import { errorCode } from "../../../contracts/errors.js";
import { asRecord } from "../../../contracts/parse.js";
import { linkFreeAccess } from "../../../platform/fs/link-free-path.js";
import { judgedPath, toDeletionTarget, lexicalPath } from "./shared.js";
import { defineTool, implementTool } from "../define-tool.js";

export const DELETE_FILE_TOOL = defineTool(
  "delete_file",
  MODEL_COPY.tools.delete_file,
  DeleteFileInputSchema,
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
 * Reports the deletion target as **delete**.
 *
 * The path is computed by `toDeletionTarget` (only the parent is realpath-resolved), and the tool deletes this path
 * (`judgedPath`).
 */
export const declareDeleteFilePaths =
  (workingDir: string): PathDeclarer =>
  (input: unknown): readonly PathAccess[] => {
    const parsed = parseDeleteFileInput(input);
    if (!parsed.ok) return [];
    return [
      {
        path: toDeletionTarget(workingDir, parsed.value.path),
        mode: "delete",
        asWritten: lexicalPath(workingDir, parsed.value.path),
      },
    ];
  };

export function createDeleteFileTool(workingDir: string, logger?: StructuredLogger): Tool {
  return implementTool(DELETE_FILE_TOOL, {
    async execute(parsed, _signal, hooks): Promise<unknown> {
      const target = judgedPath(hooks, "delete", () => toDeletionTarget(workingDir, parsed.path));
      const links = await linkFreeAccess();
      const recursive = parsed.recursive === true;

      // lstat — does not follow links. A link pointing to a directory is also unlinked as a link.
      let stat: fs.Stats;
      try {
        stat = await links.atPath(target, (opened) => fs.promises.lstat(opened));
      } catch (err) {
        if (isNotFound(err)) throw new Error("delete_file: path does not exist");
        const code = errorCode(err);
        throw new Error(`delete_file: cannot inspect path — ${code ?? "unknown error"}`);
      }

      const isDirectory = stat.isDirectory();
      if (isDirectory && !recursive) {
        throw new Error(MODEL_COPY.results.fsErrors.deleteDirectory);
      }

      try {
        // Policy checks have already completed, so this path is inside the boundary and is not protected.
        // The recursive delete does not follow nested symlinks; it removes only the links themselves.
        if (isDirectory) await links.removeTree(target);
        else await links.atPath(target, (opened) => fs.promises.unlink(opened));
      } catch (err) {
        // Recursive delete does not roll back a mid-way failure; the error names where it stopped.
        const stoppedAt = asRecord(err)?.["path"];
        const at = typeof stoppedAt === "string" && stoppedAt && stoppedAt !== target ? ` at ${stoppedAt}` : "";
        throw new Error(`delete_file: cannot delete — ${errorCode(err) ?? "unknown error"}${at}`);
      }

      const kind = isDirectory ? "directory" : stat.isSymbolicLink() ? "symlink" : "file";
      // Paths are not logged: they leak personal paths.
      logger?.info("tool.delete_file.completed", { recursive, kind });
      return isDirectory ? `Deleted directory ${target}` : `Deleted ${target}`;
    },
  });
}
