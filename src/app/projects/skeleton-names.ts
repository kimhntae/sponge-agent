/**
 * app/projects/skeleton-names.ts
 *
 * Which skeleton names one project may use — the IO half of `core/projects/skeleton-names.ts`.
 *
 * Every question decides first: when the project has names it has not been checked for, the folder is listed,
 * the result is written to `project.json` (`skeletonNames`) and only then answered. So whichever caller asks
 * first — a feature about to make its name, the structure review — the answer is the same, and a name is never
 * judged after sponge has made it.
 *
 * A failure never lets a feature in. Holding a name for one more turn costs nothing; using a name that is the
 * user's folder could write into it. How a failure reaches the caller:
 * - The record cannot be used (`project.json` is missing, does not parse or fails validation) or cannot be
 *   written: logged; `held` answers `undefined` and `usable`, `release` and `hold` answer `false`. For
 *   `release` and `hold` this covers every failure to read or write the record.
 * - An IO error other than "not found" while `held` or `usable` reads `project.json` or lists the folder is
 *   thrown to the caller, not turned into an answer.
 */
import type { ManifestParseResult, ProjectManifest } from "../../contracts/projects/manifest.js";
import {
  decideSkeletonNames,
  heldSkeletonNames,
  holdSkeletonName,
  isSkeletonNameUsable,
  releaseSkeletonName,
} from "../../core/projects/skeleton-names.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";

export interface SkeletonNamesDeps {
  readonly manifests: {
    loadManifest(projectId: string): ManifestParseResult;
    updateManifest(
      projectId: string,
      mutate: (manifest: ProjectManifest) => ProjectManifest,
    ): { ok: true; manifest: ProjectManifest } | { ok: false; reason: string };
    listTopLevel(projectId: string): { dirs: string[]; files: string[] };
  };
  readonly logger?: StructuredLogger;
}

export class SkeletonNames {
  constructor(private readonly deps: SkeletonNamesDeps) {}

  /**
   * The names this project's user holds, after deciding the ones not checked yet; `undefined` when the record
   * cannot be used or written (logged). Throws on an IO error (see the file header).
   */
  held(projectId: string): readonly string[] | undefined {
    const manifest = this.decided(projectId);
    if (manifest === undefined) return undefined;
    return heldSkeletonNames(manifest, []);
  }

  /**
   * Whether sponge may use this skeleton name in the project. `false` also when the record cannot be used or
   * written (logged). Throws on an IO error (see the file header).
   */
  usable(projectId: string, name: string): boolean {
    const manifest = this.decided(projectId);
    return manifest !== undefined && isSkeletonNameUsable(manifest, name);
  }

  /** Records that the user's entry with this name was moved away: sponge may use the name from now on. */
  release(projectId: string, name: string): boolean {
    return this.change(projectId, (manifest) =>
      manifest.skeletonNames?.held.includes(name)
        ? { ...manifest, skeletonNames: releaseSkeletonName(manifest.skeletonNames, name) }
        : manifest,
    );
  }

  /** Records that the user's entry is back under this name (an undone move): sponge stops using it again. */
  hold(projectId: string, name: string): boolean {
    return this.change(projectId, (manifest) =>
      manifest.skeletonNames === undefined || manifest.skeletonNames.held.includes(name)
        ? manifest
        : { ...manifest, skeletonNames: holdSkeletonName(manifest.skeletonNames, name) },
    );
  }

  /**
   * The manifest with every name decided, or `undefined` when the record cannot be used or the decision cannot
   * be written. An IO error from the read or the folder listing is not caught.
   */
  private decided(projectId: string): ProjectManifest | undefined {
    const loaded = this.deps.manifests.loadManifest(projectId);
    if (!loaded.ok) {
      this.warn(projectId, "load");
      return undefined;
    }
    const { dirs, files } = this.deps.manifests.listTopLevel(projectId);
    if (decideSkeletonNames(loaded.value, [...dirs, ...files]) === undefined) {
      return loaded.value;
    }
    // Decided again inside the write, on the manifest as it is then.
    const saved = this.deps.manifests.updateManifest(projectId, (manifest) => {
      const record = decideSkeletonNames(manifest, [...dirs, ...files]);
      return record === undefined ? manifest : { ...manifest, skeletonNames: record };
    });
    if (!saved.ok) {
      this.warn(projectId, "write");
      return undefined;
    }
    this.deps.logger?.info("project.skeleton_names.decided", {
      projectId,
      held: saved.manifest.skeletonNames?.held.length ?? 0,
    });
    return saved.manifest;
  }

  private change(projectId: string, mutate: (manifest: ProjectManifest) => ProjectManifest): boolean {
    const saved = this.deps.manifests.updateManifest(projectId, mutate);
    if (!saved.ok) this.warn(projectId, "write");
    return saved.ok;
  }

  private warn(projectId: string, step: "load" | "write"): void {
    this.deps.logger?.warn("project.skeleton_names.failed", { projectId, step });
  }
}
