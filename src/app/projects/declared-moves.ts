/**
 * app/projects/declared-moves.ts
 *
 * Tells the skeleton checks that are running about the moves sponge itself makes meanwhile (T-1776, user decision
 * D76): `move_file` and the structure review. A check compares only the folder before and after its command, so
 * without this it would put back what they took out of `archive/`. The Gateway makes one instance and hands it to
 * the checks, the tool and the review. What a check leaves alone because of it is decided in
 * `core/projects/skeleton-restore.ts`; this file only collects.
 *
 * - **Per project, not per session.** Each session has its own restore point, but a move concerns every check
 *   running on that project.
 * - **Only while a check runs.** A check collects from `begin` to `end`. A move made before needs no telling: the
 *   point taken after `begin` does not hold what it took out. Nothing is kept on disk.
 * - **Only after a move succeeded**, told by the side that made it. Told before, a move that then fails would keep
 *   a check from putting back what the command removed.
 * - **Absolute paths** (the tool does not know projects) are matched against each project folder with its links
 *   resolved, once at `begin`. When it cannot be resolved, that check gets no absolute-path moves and puts the file
 *   back: a copy is left, nothing is lost.
 */
import fs from "node:fs";
import path from "node:path";
import { errorCode } from "../../contracts/errors.js";
import type { DeclaredFileMoves } from "../../contracts/projects/declared-moves.js";
import type { DeclaredMove } from "../../core/projects/skeleton-restore.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";

/** What one running check has been told since it began. */
export type DeclaredMovesWatch = {
  /** The moves so far, in the order they were made. */
  readonly moves: () => readonly DeclaredMove[];
  /** Ends the collecting. Calling it again does nothing. */
  readonly end: () => void;
};

type Watch = {
  readonly projectId: string;
  /** The project folder with its links resolved; `undefined` when that failed. */
  readonly home: string | undefined;
  readonly moves: DeclaredMove[];
};

export class DeclaredMoves implements DeclaredFileMoves {
  private readonly homeOf: (projectId: string) => string;
  private readonly logger: StructuredLogger;
  private readonly watches = new Set<Watch>();

  constructor(options: { homeOf: (projectId: string) => string; logger: StructuredLogger }) {
    this.homeOf = options.homeOf;
    this.logger = options.logger;
  }

  /** How many checks are collecting now. */
  get watching(): number {
    return this.watches.size;
  }

  /** Starts collecting for one check. The caller must call `end` however the check ends. Never throws. */
  begin(projectId: string): DeclaredMovesWatch {
    const watch: Watch = { projectId, home: this.resolveHome(projectId), moves: [] };
    this.watches.add(watch);
    return {
      moves: () => watch.moves,
      end: () => {
        this.watches.delete(watch);
      },
    };
  }

  fileMoved(from: string, to: string): void {
    for (const watch of this.watches) {
      if (watch.home === undefined) continue;
      const left = relativeInside(watch.home, from);
      const entered = relativeInside(watch.home, to);
      if (left !== undefined) watch.moves.push({ kind: "out", path: left, covers: "self" });
      if (entered !== undefined) watch.moves.push({ kind: "in", path: entered });
    }
  }

  /** The structure review moved an entry; a folder went with everything in it. Paths are relative to the project folder. */
  entryMoved(projectId: string, from: string, to: string, kind: "file" | "dir"): void {
    this.tell(projectId, { kind: "out", path: from, covers: kind === "dir" ? "tree" : "self" }, { kind: "in", path: to });
  }

  /**
   * The structure review removed a folder that was empty. Only the folder is told, not what was under it: the
   * command may have emptied it, and what it removed must still be put back.
   */
  emptyFolderRemoved(projectId: string, folder: string): void {
    this.tell(projectId, { kind: "out", path: folder, covers: "self" });
  }

  private tell(projectId: string, ...moves: readonly DeclaredMove[]): void {
    for (const watch of this.watches) {
      if (watch.projectId === projectId) watch.moves.push(...moves);
    }
  }

  private resolveHome(projectId: string): string | undefined {
    try {
      // `native`, like the paths the file tools resolve (`platform/sandbox/normalize.ts`).
      return fs.realpathSync.native(this.homeOf(projectId));
    } catch (error) {
      this.logger.warn("project.declared_moves.home_unresolved", {
        projectId,
        // The code only — a message can carry a path.
        error: errorCode(error) ?? "unknown",
      });
      return undefined;
    }
  }
}

/** `target` relative to `home` with `/` separators; `undefined` when it is not inside. */
function relativeInside(home: string, target: string): string | undefined {
  const segments = path.relative(home, target).split(path.sep);
  if (segments[0] === "" || segments[0] === "..") return undefined;
  return segments.join("/");
}
