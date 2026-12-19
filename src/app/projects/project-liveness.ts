/**
 * app/projects/project-liveness.ts
 *
 * Whether a project may still get files written: the one predicate behind the session store's and the
 * transcript writer's `liveProject`, and behind the run entry RPCs' deleted-project answer
 * (`adapters/gateway/handlers/run-admission.ts`). One function, so the writers and the answer never disagree.
 *
 * - A project in the registry is live.
 * - A project not in the registry is not: it was deleted (or never made), and writing its files would bring
 *   back a state folder that blocks creating a project under the name (`ProjectStore.leftoverDirs`).
 *   There is no exception by key kind: the quick-start project is put in the registry before anything is
 *   written for it, and a key outside the `project:` namespace belongs to `daily` only while `daily` is
 *   registered — writing for an unregistered `daily` is exactly the leftover that refuses the quick start.
 * - A registry that cannot be read is not a deletion: answering "not live" then would drop every
 *   conversation record until the file is fixed, and that loss cannot be undone. It is not silent either: the
 *   read goes through `loadRegistry`, which logs it and tells the owner once per incident (T-1520).
 *
 * The registry is read on every call so a deletion takes effect at once.
 */
import type { RegistryParseResult } from "../../contracts/projects/registry.js";

export function createProjectLiveness(registry: { loadRegistry(): RegistryParseResult }): (projectId: string) => boolean {
  return (projectId) => {
    const read = registry.loadRegistry();
    return !read.ok || Object.hasOwn(read.value.projects, projectId);
  };
}
