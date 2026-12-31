/**
 * adapters/tools/fs/glob-tool.ts
 *
 * Finds files by path pattern. No side effects (read-only).
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import path from "node:path";
import type { Tool } from "../../../contracts/tools/registry.js";
import { GlobInputSchema, parseGlobInput } from "../../../contracts/tools/fs-input.js";
import type { PathAccess, PathDeclarer } from "../../../contracts/security/path-access.js";
import {
  DEFAULT_RESULT_LIMIT,
  MAX_SCANNED_ENTRIES,
  personalLayerExclusion,
  judgedPath,
  toAbsolute,
  walkFiles,
  lexicalPath,
  type WalkToolOptions,
} from "./shared.js";
import { defineTool, implementTool } from "../define-tool.js";
import { anchoredPatternError, compileGlob, splitAnchoredGlob } from "./glob-pattern.js";

export const GLOB_TOOL = defineTool(
  "glob",
  MODEL_COPY.tools.glob,
  GlobInputSchema,
  {
    mutates: false,
    shapesLaterSessions: false,
    schedules: false,
    readsOwnerRecords: false,
    administersProjects: false,
    opensSites: false,
    ingestsExternal: false,
    declaresPaths: true,
    probeRunsReal: true,
    sendsFiles: false,
    onlyOnChannel: null,
  },
);

/**
 * Declares the paths this tool touches: the single search root, as a read.
 *
 * Why the root is declared rather than each matched result: the policy must decide **before** execution,
 * and at that point there are no matching results yet. What lies below an allowed root can still be
 * sealed (the user's home holds credentials), so the walk judges it again (`walkFiles`). A full-path pattern names its root itself
 * (`splitAnchoredGlob`); one that cannot be split is refused by execution without walking.
 */
export const declareGlobPaths =
  (workingDir: string): PathDeclarer =>
  (input: unknown): readonly PathAccess[] => {
    const parsed = parseGlobInput(input);
    if (!parsed.ok) return [];
    const split = splitAnchoredGlob(parsed.value.pattern, parsed.value.path);
    const target = split.kind === "split" ? split.folder : (parsed.value.path ?? ".");
    return [{ path: toAbsolute(workingDir, target), mode: "read", asWritten: lexicalPath(workingDir, target) }];
  };

export function createGlobTool(options: WalkToolOptions): Tool {
  const { workingDir, logger, getTrust, getBoundary } = options;
  return implementTool(GLOB_TOOL, {
    async execute(parsed, _signal, hooks): Promise<unknown> {
      const split = splitAnchoredGlob(parsed.pattern, parsed.path);
      if (split.kind === "unsplittable") throw anchoredPatternError("pattern");
      const root = judgedPath(hooks, "read", () =>
        toAbsolute(workingDir, split.kind === "split" ? split.folder : (parsed.path ?? ".")),
      );
      const limit = parsed.limit ?? DEFAULT_RESULT_LIMIT;

      // Compile once before the walk — a pattern over the limit is rejected before any file is read.
      const matcher =
        split.kind === "split" ? compileGlob(split.pattern, { literalStart: true }) : compileGlob(parsed.pattern);
      const exclude = personalLayerExclusion(getTrust);
      let sealedSkipped = 0;
      const files = await walkFiles({
        root,
        maxEntries: MAX_SCANNED_ENTRIES,
        boundary: getBoundary(),
        onSealed: () => { sealedSkipped++; },
        ...(exclude ? { exclude } : {}),
      });
      const matched = files.filter((file) => matcher.match(path.relative(root, file))).sort();

      logger?.info("tool.glob.completed", {
        scanned: files.length,
        matched: matched.length,
        truncated: matched.length > limit,
        sealedSkipped,
      });

      const shown = matched.slice(0, limit);
      if (shown.length === 0) return "No files matched.";
      const suffix = matched.length > limit ? `\n… ${matched.length - limit} more (limit ${limit})` : "";
      return shown.join("\n") + suffix;
    },
  });
}
