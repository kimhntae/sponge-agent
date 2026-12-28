/**
 * platform/projects/user-profile-store.ts
 *
 * File IO of the user profile (`USER.md` in the shared zone, spec PM-20). The path comes from
 * `core/config/data-layout.ts`; what the file may hold is decided in `core/projects/user-profile.ts`.
 *
 * It is not part of `ProjectStore`: that store changes with one project, and this file belongs to
 * none of them.
 *
 * This process writes the file directly, outside the agent's sandbox. That is the point: file tools
 * and the shell cannot write it (the kernel and the path tiers refuse), so the dedicated tool that
 * calls `write` is the only route.
 */
import fs from "node:fs";
import path from "node:path";
import type { UserProfileStorePort } from "../../contracts/projects/user-profile.js";
import { writeFileAtomic } from "../fs/atomic.js";
import { isNotFound } from "../fs/errors.js";
import { hasErrorCode, errorMessage } from "../../contracts/errors.js";

export class UserProfileStore implements UserProfileStorePort {
  constructor(private readonly file: string) {}

  /** The file body, or `undefined` when there is no file. Any other read failure throws. */
  read(): string | undefined {
    try {
      return fs.readFileSync(this.file, "utf-8");
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }

  /** Replaces the whole file through a temp file and a rename; makes the shared zone if it is missing. */
  write(content: string): { ok: true } | { ok: false; reason: string } {
    try {
      writeFileAtomic(this.file, content);
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: errorMessage(error) };
    }
  }

  /**
   * Creates the file with `initial` **only when there is none**. An existing file is never touched,
   * an empty one included: the user may have emptied it on purpose. Returns whether it was created.
   *
   * The `wx` flag makes "create if absent" one step, so a file that appears between a check and the
   * write is not overwritten.
   */
  ensureInitial(initial: string): boolean {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(this.file, initial, { encoding: "utf-8", flag: "wx" });
      return true;
    } catch (error) {
      if (hasErrorCode(error, "EEXIST")) return false;
      throw error;
    }
  }
}
