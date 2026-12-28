/**
 * core/security/folded-path.ts
 *
 * Path names as a volume that ignores letter case compares them (T-2344). Pure: whether a volume does is asked of the
 * file system by `ignoresLetterCase` (`platform/sandbox/normalize.ts`), and the resolver lists only paths on such ones.
 *
 * Realpath gives an existing path its spelling on disk, but two kinds of path keep the letters they were written with:
 * the part that does not exist yet, and the last entry of a deletion or a move source (it is not resolved, because the
 * entry itself goes away). Compared letter by letter, those miss the listed path they open. Here such a target is
 * rewritten to the listed spelling, so the path tier's rules keep one plain comparison.
 */
import path from "node:path";
import { isWithin, pathDepth } from "./path-boundary.js";
import type { FoldedPath } from "../../contracts/security/path-tier.js";

/**
 * The comparable form of a path: two spellings of one file have the same form. Never shown, never opened.
 *
 * Upper case and back joins what plain lower case leaves apart (long s, sharp s, ligatures); the first lower case is
 * for the capital sharp s, which has no upper case of its own. Compared with APFS over 35,591 names on 2026-12-26: no
 * two names it opens as one file differ here. Joining more than the volume does would only refuse more.
 */
export function foldPathName(target: string): string {
  return target.normalize("NFD").toLowerCase().toUpperCase().toLowerCase().normalize("NFD");
}

/**
 * The comparable form of an approved path (T-2347). Narrower than `foldPathName` on purpose: there joining too much
 * only refuses more, here it would open a file nobody approved, and that form joins the dotless i with `I`, which APFS
 * keeps apart. This one joined 1,935 pairs of names on 2026-12-26 and APFS opens every pair as one file. A same-file
 * pair it leaves apart (sharp s and `ss`) is only asked about again. For paths `everyLetterCaseOpens` confirmed.
 */
export function approvedPathKey(target: string): string {
  return target.normalize("NFD").toLowerCase().normalize("NFD");
}

/** Pairs a path with its comparable form, so judging many targets folds each listed path once. */
export function foldedPath(target: string): FoldedPath {
  return { path: target, key: foldPathName(target) };
}

/**
 * `target` with the part it shares with a listed path in that path's spelling: the listed path itself, a path below it
 * (the rest keeps its own letters) or a folder that holds it. The listed path sharing the most levels wins. A target
 * related to none is returned as is.
 */
export function withListedSpelling(target: string, listed: readonly FoldedPath[]): string {
  if (listed.length === 0) return target;
  const key = foldPathName(target);
  let best: { path: string; levels: number } | undefined;
  for (const entry of listed) {
    if (!isWithin(key, entry.key) && !isWithin(entry.key, key)) continue;
    const levels = Math.min(pathDepth(key), pathDepth(entry.key));
    if (best === undefined || levels > best.levels) best = { path: entry.path, levels };
  }
  if (best === undefined) return target;
  const [from, own] = [segments(best.path), segments(target)];
  return path.sep + [...from.slice(0, best.levels), ...own.slice(best.levels)].join(path.sep);
}

/** Folding never adds or removes a separator, so level N of a path and of its comparable form are the same entry. */
const segments = (target: string): string[] => target.split(path.sep).filter((segment) => segment.length > 0);
