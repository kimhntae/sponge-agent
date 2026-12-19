/**
 * adapters/tools/fs/move-file-tool.ts
 *
 * Moves one regular file to a path that does not exist yet (T-1771). **Has side effects.**
 *
 * The call declares what it moves and where, which a shell command's result cannot tell: it is the only way a file
 * leaves `archive/` (user decision D61; what a shell command takes out is put back, `core/projects/skeleton-restore.ts`).
 *
 * Path control is not done here. Each side is judged **before** execution by the rules the other file tools meet:
 *   - the source as a **read** (its content goes elsewhere) and as a **delete** marked `moved` (`DeleteGuardPolicy`
 *     lets that out of `archive/` and refuses everything else it refuses for a delete);
 *   - the destination as a **write** marked `movedFile`. Its content cannot be scanned in advance, so the workspace
 *     rules refuse a destination whose content is scanned (`move-into-watched`).
 *
 * A skeleton check of a command that is running would still put the file back, so a move that succeeded is told to
 * the checks (`DeclaredFileMoves`, T-1776). A failed one is not.
 *
 * One regular file only. A folder is declared as one path, so the rules could not see where the files inside it
 * land. A symlink could point anywhere from its new place.
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import fs from "node:fs";
import path from "node:path";
import type { Tool } from "../../../contracts/tools/registry.js";
import { MoveFileInputSchema, parseMoveFileInput } from "../../../contracts/tools/fs-input.js";
import type { PathAccess, PathDeclarer } from "../../../contracts/security/path-access.js";
import type { DeclaredFileMoves } from "../../../contracts/projects/declared-moves.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { MovedFileLeftBehindError, moveFileWithoutOverwrite } from "../../../platform/fs/move-file.js";
import { isNotFound } from "../../../platform/fs/errors.js";
import { errorCode, hasErrorCode } from "../../../contracts/errors.js";
import { fillTemplate } from "../../../core/text/template.js";
import { toAbsolute, toDeletionTarget, lexicalPath } from "./shared.js";
import { defineTool, implementTool } from "../define-tool.js";

export const MOVE_FILE_TOOL = defineTool(
  "move_file",
  MODEL_COPY.tools.move_file,
  MoveFileInputSchema,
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
 * The two paths of a move. The declaration and the execution both use this one function, so the judged paths are
 * the moved ones. The source is resolved like a deletion target: its name is what goes away, so a symlink there is
 * not followed.
 */
function movePaths(workingDir: string, input: { from: string; to: string }): { from: string; to: string } {
  return { from: toDeletionTarget(workingDir, input.from), to: toAbsolute(workingDir, input.to) };
}

export const declareMoveFilePaths =
  (workingDir: string): PathDeclarer =>
  (input: unknown): readonly PathAccess[] => {
    const parsed = parseMoveFileInput(input);
    if (!parsed.ok) return [];
    const { from, to } = movePaths(workingDir, parsed.value);
    const fromAsWritten = lexicalPath(workingDir, parsed.value.from);
    return [
      { path: from, mode: "read", asWritten: fromAsWritten },
      { path: from, mode: "delete", moved: true, asWritten: fromAsWritten },
      { path: to, mode: "write", movedFile: true, asWritten: lexicalPath(workingDir, parsed.value.to) },
    ];
  };

/** Whether anything is at the path, a symlink itself included. Throws when that cannot be told. */
async function isOccupied(target: string): Promise<boolean> {
  try {
    await fs.promises.lstat(target);
    return true;
  } catch (err) {
    if (isNotFound(err)) return false;
    throw err;
  }
}

/** The error a failed move throws; every one leaves the source in place. */
function moveFailure(err: unknown): Error {
  if (err instanceof MovedFileLeftBehindError) {
    return new Error(
      fillTemplate(MODEL_COPY.results.fsErrors.moveLeftBehind, { code: err.code ?? "unknown error" }),
    );
  }
  if (hasErrorCode(err, "EEXIST")) return new Error(MODEL_COPY.results.fsErrors.moveExists);
  return new Error(`move_file: cannot move file — ${errorCode(err) ?? "unknown error"}`);
}

export function createMoveFileTool(
  workingDir: string,
  logger?: StructuredLogger,
  declaredMoves?: DeclaredFileMoves,
): Tool {
  return implementTool(MOVE_FILE_TOOL, {
    async execute(parsed): Promise<unknown> {
      const { from, to } = movePaths(workingDir, parsed);

      let stat: fs.Stats;
      try {
        stat = await fs.promises.lstat(from);
      } catch (err) {
        if (isNotFound(err)) throw new Error("move_file: the source does not exist");
        throw new Error(`move_file: cannot inspect the source — ${errorCode(err) ?? "unknown error"}`);
      }
      if (!stat.isFile()) throw new Error(MODEL_COPY.results.fsErrors.moveNotAFile);

      let occupied: boolean;
      try {
        // Only so that a refused move makes no folders; the move itself never overwrites.
        occupied = await isOccupied(to);
        if (!occupied) await fs.promises.mkdir(path.dirname(to), { recursive: true });
      } catch (err) {
        // `EEXIST` here is a file where a parent folder should be, not an occupied destination.
        throw new Error(`move_file: cannot make the destination folder — ${errorCode(err) ?? "unknown error"}`);
      }
      if (occupied) throw new Error(MODEL_COPY.results.fsErrors.moveExists);

      try {
        await moveFileWithoutOverwrite(from, to);
      } catch (err) {
        throw moveFailure(err);
      }
      // Right after the move, nothing awaited in between: a check that runs first puts the file back.
      declaredMoves?.fileMoved(from, to);

      // Paths are not logged: they leak personal paths.
      logger?.info("tool.move_file.completed", { bytes: stat.size });
      return `Moved ${from} to ${to}`;
    },
  });
}
