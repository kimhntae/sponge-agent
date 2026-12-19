/**
 * contracts/projects/declared-moves.ts
 *
 * The port a file tool tells about a move it made (T-1776), so a skeleton check running meanwhile does not undo it.
 * The tool sits in `adapters` and what it tells in `app` (`app/projects/declared-moves.ts`), so the shape lives
 * here. What a check does with it: the header of `core/projects/skeleton-restore.ts`.
 */
export type DeclaredFileMoves = {
  /**
   * One regular file was moved. Called only after the move succeeded, with nothing awaited in between. Both paths
   * are absolute with their links resolved. Never throws.
   */
  readonly fileMoved: (from: string, to: string) => void;
};
