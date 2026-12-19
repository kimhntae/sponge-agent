/**
 * app/projects/managed-file-restore.ts
 *
 * The one path that puts back a managed file's earlier content — used by the write guard's immediate
 * high-severity revert, by an owner-approved rollback, and by the after-command skeleton check when a command
 * removed or moved the file (`skeleton-guard.ts`).
 *
 * Which writer owns which file is a single piece of knowledge: personal-layer files (`memory.md`,
 * `todo.md`) go through the personal-layer writer, which audits the replacement, and the store refuses
 * them; the others go through the store. Keeping two copies would let one restore path bypass the
 * personal layer the next time a file moves between layers.
 */
import type { ManagedFile } from "../../core/projects/write-guard.js";
import { isPersonalFileName } from "../../core/projects/personal-layer.js";
import type { PersonalLayerWriter, PersonalWriteCaller } from "../../platform/projects/personal-layer-writer.js";
import type { ProjectStore } from "../../platform/projects/store.js";

export type RestoreManagedFile = (
  projectId: string,
  file: ManagedFile,
  content: string,
  caller: Extract<PersonalWriteCaller, "write-guard-restore" | "rollback-restore" | "skeleton-restore">,
) => void;

export function createManagedFileRestore(deps: {
  store: Pick<ProjectStore, "rewriteProjectFile">;
  writer: Pick<PersonalLayerWriter, "replaceFile">;
}): RestoreManagedFile {
  return (projectId, file, content, caller) => {
    if (isPersonalFileName(file)) deps.writer.replaceFile(projectId, file, content, caller);
    else deps.store.rewriteProjectFile(projectId, file, content);
  };
}
