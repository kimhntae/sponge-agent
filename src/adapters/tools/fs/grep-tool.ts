/**
 * adapters/tools/fs/grep-tool.ts
 *
 * Searches file contents by regular expression. No side effects (read-only).
 *
 * Does not depend on the ripgrep binary — implemented in pure Node with no new runtime dependency,
 * and instead bounds the cost with walk and result limits.
 *
 * The `path:line:` in front of each match is ours, so the matches are also reported without it, in the same order
 * (`onUnmarkedResult`): the model reads them one after another, and so does the injection scan.
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import fs from "node:fs";
import path from "node:path";
import type { Tool } from "../../../contracts/tools/registry.js";
import { GrepInputSchema, parseGrepInput } from "../../../contracts/tools/fs-input.js";
import type { PathAccess, PathDeclarer } from "../../../contracts/security/path-access.js";
import { errorMessage } from "../../../contracts/errors.js";
import {
  DEFAULT_RESULT_LIMIT,
  MAX_SCANNED_ENTRIES,
  looksBinary,
  personalLayerExclusion,
  judgedPath,
  toAbsolute,
  walkFiles,
  lexicalPath,
  type WalkToolOptions,
} from "./shared.js";
import { READ_NO_LINK, linkFreeAccess } from "../../../platform/fs/link-free-path.js";
import { defineTool, implementTool } from "../define-tool.js";
import { anchoredPatternError, compileGlob, splitAnchoredGlob, type AnchoredGlob } from "./glob-pattern.js";

/** Per-file read limit — keeps one huge file from consuming the whole search. */
const MAX_FILE_BYTES = 2_000_000;

export const GREP_TOOL = { ...defineTool(
  "grep",
  MODEL_COPY.tools.grep,
  GrepInputSchema,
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
), attachesLineMarks: true as const };

/** A `glob` filter that names a full path also names the search root (`splitAnchoredGlob`). */
const splitFilter = (input: { readonly glob?: string; readonly path?: string }): AnchoredGlob =>
  input.glob ? splitAnchoredGlob(input.glob, input.path) : { kind: "relative" };

const searchTarget = (split: AnchoredGlob, path: string | undefined): string =>
  split.kind === "split" ? split.folder : (path ?? ".");

/** Declares the search root as read (same reason as glob-tool — decided before execution). */
export const declareGrepPaths =
  (workingDir: string): PathDeclarer =>
  (input: unknown): readonly PathAccess[] => {
    const parsed = parseGrepInput(input);
    if (!parsed.ok) return [];
    const target = searchTarget(splitFilter(parsed.value), parsed.value.path);
    return [{ path: toAbsolute(workingDir, target), mode: "read", asWritten: lexicalPath(workingDir, target) }];
  };

/** The file's text, or `undefined` when it is over the size limit. */
async function readSearchable(opened: string): Promise<string | undefined> {
  const handle = await fs.promises.open(opened, READ_NO_LINK);
  try {
    const { size } = await handle.stat();
    return size > MAX_FILE_BYTES ? undefined : await handle.readFile("utf-8");
  } finally {
    await handle.close();
  }
}

export function createGrepTool(options: WalkToolOptions): Tool {
  const { workingDir, logger, getTrust, getBoundary } = options;
  return implementTool(GREP_TOOL, {
    async execute(parsed, _signal, hooks): Promise<unknown> {
      let regex: RegExp;
      try {
        regex = new RegExp(parsed.pattern, parsed.ignore_case ? "i" : undefined);
      } catch (err) {
        // An invalid regex is a user (model) input error — report it as-is instead of swallowing it.
        throw new Error(`grep: invalid regular expression — ${errorMessage(err)}`);
      }

      // Compile the glob filter once, before the walk — an over-limit pattern is rejected before any file
      // is read.
      const split = splitFilter(parsed);
      if (split.kind === "unsplittable") throw anchoredPatternError("glob");
      const globMatcher =
        split.kind === "split"
          ? compileGlob(split.pattern, { literalStart: true })
          : parsed.glob
            ? compileGlob(parsed.glob)
            : undefined;

      const root = judgedPath(hooks, "read", () => toAbsolute(workingDir, searchTarget(split, parsed.path)));
      const limit = parsed.limit ?? DEFAULT_RESULT_LIMIT;
      const exclude = personalLayerExclusion(getTrust);
      let sealedSkipped = 0;
      const files = await walkFiles({
        root,
        maxEntries: MAX_SCANNED_ENTRIES,
        boundary: getBoundary(),
        onSealed: () => { sealedSkipped++; },
        ...(exclude ? { exclude } : {}),
      });

      const matches: Array<{ readonly mark: string; readonly line: string }> = [];
      let scannedFiles = 0;
      const links = await linkFreeAccess();
      for (const file of files) {
        if (matches.length >= limit) break;
        const relative = path.relative(root, file);
        if (globMatcher && !globMatcher.match(relative)) continue;

        let content: string | undefined;
        try {
          content = await links.atPath(file, readSearchable);
        } catch {
          // No permission, or the file vanished or became a link in a race — skip only this file.
          continue;
        }
        if (content === undefined) continue;
        if (looksBinary(content.slice(0, 4096))) continue;
        scannedFiles++;

        const lines = content.split("\n");
        for (let i = 0; i < lines.length && matches.length < limit; i++) {
          const line = lines[i]!;
          if (regex.test(line)) {
            matches.push({ mark: `${file}:${String(i + 1)}: `, line: line.trim().slice(0, 300) });
          }
        }
      }

      logger?.info("tool.grep.completed", {
        scannedFiles,
        matched: matches.length,
        truncated: matches.length >= limit,
        sealedSkipped,
      });

      const result = (textOf: (match: (typeof matches)[number]) => string): string =>
        matches.length === 0 ? "No matches found." : matches.map(textOf).join("\n");
      hooks?.onUnmarkedResult?.(result(({ line }) => line));
      return result(({ mark, line }) => mark + line);
    },
  });
}
