/**
 * contracts/projects/skeleton-guard.ts
 *
 * The port the bash tool calls around each command to keep the project skeleton in place (T-1741). The tool sits
 * in `adapters` and the guard in `app`, so the shape lives here. What it checks and why: the header of
 * `core/projects/skeleton-restore.ts`.
 */

/** One command's check, taken right before the command runs. */
export type SkeletonCheck = {
  /**
   * Puts back what the command removed or moved, and returns the line for the end of the tool result (empty when
   * nothing was gone). Called once, on every way the command ends. Never throws.
   */
  readonly afterCommand: () => string;
};

export type SkeletonGuard = {
  /**
   * Brings the restore point up to the folder as it is now and takes the managed files' content. Called once the
   * command passed the gate, right before it runs. `runId` is the run the command belongs to, the one its hooks
   * carry; without it the content is not taken and the managed files come back from the restore point. Never throws.
   */
  readonly beforeCommand: (runId?: string) => SkeletonCheck;
};
