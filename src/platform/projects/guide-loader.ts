/**
 * platform/projects/guide-loader.ts
 *
 * Finds the guide folder and builds the `<sponge_guide>` block that points at its index (`README.md`). The
 * block format is owned by `core/projects/guide-toc.ts`; this file only finds and reads. The entry point calls
 * this once at startup, because the guide changes only when sponge is upgraded (restarted).
 *
 * ## Location
 *
 * The guide is `docs` under the install location (`GUIDE_DIR_SEGMENTS`), with one folder per language
 * (the `ko` folder is the source, `en` its translation; a repository test keeps the two in step).
 * A language folder counts as a guide only when it contains `01-installation.md`.
 * The development repository and a distribution have the same shape — the repository's internal documents live
 * under `dev`, not under `docs` — so there is no second candidate to try.
 *
 * ## Which language
 *
 * The caller passes the display locale. That language's folder is used when it is a guide, otherwise the
 * folder of `FALLBACK_LOCALE` (English — the same fallback every other language choice uses), then any other
 * registered language's folder, so a locale without a translation still gets a guide. An install with no
 * language folder starts without a guide and logs `guide.not_found`. The loader does not read settings.
 *
 * ## Two folders in the result
 *
 * `dir` is the `docs` root and is what the path boundary protects and allows reading (`guideDir`), so it covers
 * every language folder and the router README. `langDir` is the chosen language folder; the block points at its index.
 *
 * ## The Gateway starts without it
 *
 * **Does not throw.** When the folder is not found or its index cannot be read, it logs one warning line
 * (`guide.not_found`) and returns `undefined`. This differs from the base instruction file: losing the guide
 * only loses usage instructions; the agent still runs knowing its rules. An index whose `Contents` table has
 * no rows still goes into the block, with a `guide.index_empty` warning — the agent would find no document
 * to open from it.
 *
 * ## The returned folder is a realpath
 *
 * The `<index>` in the block and the path boundary (`guideDir` in `sandbox-resolver.ts`) must spell the path
 * the same way. If a path reached through a symlink, such as macOS `/var` → `/private/var`, went into the
 * block, the path the agent reads would not match the boundary.
 */
import fs from "node:fs";
import path from "node:path";
import { parseGuideIndex, renderGuideIndex } from "../../core/projects/guide-toc.js";
import { FALLBACK_LOCALE, LOCALE_CODES, type Locale } from "../../contracts/config/locale.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import { errorMessage } from "../../contracts/errors.js";

/** The folder that contains this file is the guide folder. */
export const GUIDE_ANCHOR_FILE_NAME = "01-installation.md";
export const GUIDE_INDEX_FILE_NAME = "README.md";

const GUIDE_DIR_SEGMENTS: readonly string[] = ["docs"];

export interface LoadedGuide {
  /** The realpath of the `docs` root — the boundary input; it holds every language folder. */
  readonly dir: string;
  /** The realpath of the language folder the TOC lists. */
  readonly langDir: string;
  /** The `<sponge_guide>` block — the index file's location, not the document list. */
  readonly toc: string;
}

/** The language folder of the guide for `locale` (falling back to the source language), or `undefined` if none. */
export function resolveGuideLangDir(installRoot: string, locale: Locale = FALLBACK_LOCALE): string | undefined {
  const root = path.join(installRoot, ...GUIDE_DIR_SEGMENTS);
  // The requested language, then the fallback, then any other registered language: a guide in some
  // language is better than none.
  for (const language of new Set([locale, FALLBACK_LOCALE, ...LOCALE_CODES])) {
    const dir = path.join(root, language);
    if (fs.existsSync(path.join(dir, GUIDE_ANCHOR_FILE_NAME))) return dir;
  }
  return undefined;
}

/** `usage` is the fixed sentence of the `<sponge_guide>` block, read from `prompts/guide-usage.md`. */
export function loadGuide(
  installRoot: string,
  logger: StructuredLogger,
  usage: string,
  locale?: Locale,
): LoadedGuide | undefined {
  const foundLang = resolveGuideLangDir(installRoot, locale);
  if (!foundLang) {
    logger.warn("guide.not_found", { installRoot, reason: "no_dir" });
    return undefined;
  }
  const langDir = fs.realpathSync.native(foundLang);
  const dir = fs.realpathSync.native(path.join(installRoot, ...GUIDE_DIR_SEGMENTS));

  const indexPath = path.join(langDir, GUIDE_INDEX_FILE_NAME);
  let readme: string;
  try {
    readme = fs.readFileSync(indexPath, "utf-8");
  } catch (cause) {
    logger.warn("guide.not_found", { installRoot, reason: "no_index", error: errorMessage(cause) });
    return undefined;
  }
  // The agent picks a document from this table; an index without rows would point it at nothing.
  if (parseGuideIndex(readme).size === 0) {
    logger.warn("guide.index_empty", { indexPath });
  }
  return { dir, langDir, toc: renderGuideIndex(indexPath, usage) };
}
