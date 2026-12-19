/**
 * app/projects/command-originals.ts
 *
 * The content of a project's managed files right before a bash command — the one source of it for both layers that
 * look at them after the command (T-1769): the write watch, which checks what the command changed
 * (`write-guard-recorder.ts`), and the skeleton check, which puts back what it removed (`skeleton-guard.ts`). The
 * Gateway makes one instance and hands it to both.
 *
 * It is taken at two moments into one slot per run. The write watch takes it in its `on_tool_call` hook. That hook
 * runs before the bash tool asks for approval, which can wait for minutes while sponge or the user writes one of
 * these files. So the skeleton check takes it again after the approval, right before the command; otherwise putting
 * a file back would undo those writes. A write made during the wait is therefore not seen by the watch, like any
 * write between two commands.
 *
 * A slot is never changed once taken: taking again puts a new one in its place. The skeleton check keeps the slot it
 * took, so another call of the same run that takes or clears the slot cannot change what this command puts back.
 * The write watch reads the run's one slot, so a run's bash calls must not overlap: the API providers run a turn's
 * calls one at a time, and for the claudecode CLI the sponge MCP server runs a run's bash calls one at a time.
 */
import { MANAGED_FILE_NAMES } from "../../core/projects/file-contracts.js";
import { holdsSkeletonName } from "../../core/projects/skeleton-names.js";
import type { ManagedFile } from "../../core/projects/write-guard.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { ProjectStore } from "../../platform/projects/store.js";

export type CommandOriginalsSlot = {
  readonly projectId: string;
  /**
   * Each managed file the user does not hold, with its content or `null` when it did not exist. A file whose read
   * failed has no entry: with no known original it must not be taken for a new file.
   */
  readonly files: ReadonlyMap<ManagedFile, string | null>;
};

export class CommandOriginals {
  private readonly store: Pick<ProjectStore, "readProjectFile">;
  private readonly logger: StructuredLogger;
  private readonly slots = new Map<string, CommandOriginalsSlot>();

  constructor(options: { store: Pick<ProjectStore, "readProjectFile">; logger: StructuredLogger }) {
    this.store = options.store;
    this.logger = options.logger;
  }

  /**
   * Takes the run's slot anew from the files as they are now, and returns it. `held` is the names this project's
   * user holds; a caller that could not read them does not call this. Never throws on a file that cannot be read.
   */
  capture(runId: string, projectId: string, held: readonly string[]): CommandOriginalsSlot {
    const files = new Map<ManagedFile, string | null>();
    for (const file of MANAGED_FILE_NAMES) {
      if (holdsSkeletonName(held, file)) continue;
      try {
        files.set(file, this.store.readProjectFile(projectId, file) ?? null);
      } catch (error) {
        this.logger.warn("project.write_guard.copy_failed", {
          projectId,
          file,
          // The name only — a message can carry a path.
          error: error instanceof Error ? error.name : "unknown",
        });
      }
    }
    const slot: CommandOriginalsSlot = { projectId, files };
    this.slots.set(runId, slot);
    return slot;
  }

  /** The slot taken last for this run. */
  get(runId: string): CommandOriginalsSlot | undefined {
    return this.slots.get(runId);
  }

  clear(runId: string): void {
    this.slots.delete(runId);
  }
}
