/**
 * platform/fs/empty-folder-watch.ts
 *
 * Watches a folder that is meant to stay empty and says so once when it is not.
 *
 * The Claude Code CLI calls that have no project (claudecode one-shot calls, the claude-native web search) start in a
 * fixed, empty working folder the assembly made (T-1884). Nothing they run writes there — their tools are off or
 * WebSearch only — so an entry in the folder means that assumption broke. The folder is not cleaned: whatever wrote
 * there is evidence for a person to look at, and removing it would hide it. One warning per watch is enough to show it;
 * repeating it on every call would bury other warnings.
 */
import { readdir } from "node:fs/promises";
import { errorMessage } from "../../contracts/errors.js";
import { isNotFound } from "./errors.js";
import type { StructuredLogger } from "../observability/structured-logger.js";

export class EmptyFolderWatch {
  private warned = false;

  /**
   * `dir` is the folder the CLI starts in; the user of the watch reads it from here, so the folder and its watch come
   * as one value. `event` is the warning's log event; the record carries `path` and `entries` (or `error`). The
   * assembly makes one per folder and injects it (principle 7 — long-lived things are made by the assembly).
   */
  constructor(
    readonly dir: string,
    readonly event: string,
  ) {}

  /**
   * Looks at the folder after a call. Never rejects. A missing folder is not warned about here: the next call that
   * starts in it fails and says so. Any other read failure is warned once, under the same event.
   */
  async check(logger: StructuredLogger | undefined): Promise<void> {
    if (this.warned) return;
    let entries: string[];
    try {
      entries = await readdir(this.dir);
    } catch (err) {
      if (isNotFound(err)) return;
      this.warned = true;
      logger?.warn(this.event, { path: this.dir, error: errorMessage(err) });
      return;
    }
    if (entries.length === 0) return;
    this.warned = true;
    logger?.warn(this.event, {
      path: this.dir,
      entries: entries.length,
      message: "A working folder that should stay empty has entries; sponge leaves them for a person to look at.",
    });
  }
}
