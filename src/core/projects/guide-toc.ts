/**
 * core/projects/guide-toc.ts
 *
 * Guide index — the `<sponge_guide>` block in the base prompt that points the agent at the user docs (guide
 * folder). Pure functions, no IO. The folder is read by `platform/projects/guide-loader.ts`; the block is
 * placed in the sponge usage section of `base-prompt.ts`.
 *
 * ## Only the index file, read when needed
 *
 * The block names one file: the language folder's `README.md`, whose `Contents` table lists every doc with a
 * one-line description. The agent reads it when a question is about sponge and then opens the doc it names.
 * The prompt used to carry that table's rows itself (title, description, absolute path per doc); they were a
 * copy of the README's table sent every turn, and most turns never ask about sponge (T-1151 measured 3,759
 * characters, half of them the same folder path repeated). One read on the turns that need it replaces that.
 *
 * ## The table is the source
 *
 * `parseGuideIndex` reads the table as `file name → one-line description`. The loader uses it to warn when the
 * table is empty, and `test/tooling/docs-layout.test.ts` uses it to keep the table and the folder 1:1 — the
 * index the agent reads always lists every doc.
 */
import { xmlEscape } from "../text/xml-escape.js";

const INDEX_HEADING_RE = /^#{1,6}\s+Contents\s*$/;
const HEADING_RE = /^#{1,6}\s/;
const TABLE_SEPARATOR_CELL_RE = /^:?-+:?$/;
const LINK_RE = /^\[([^\]]*)\]\(([^)]*)\)$/;

/**
 * Reads the README index table as a `file name → one-line description` map. Does not throw;
 * returns an empty map if there is no table.
 *
 * Only table rows from the index heading up to the next heading are read, so rows of other tables are
 * not mixed in. The first cell is a link (`[01-x.md](01-x.md)`, where the target's file name is used)
 * or the bare file name. A first cell that does not end in `.md` (header row, separator line) is skipped.
 */
export function parseGuideIndex(readme: string): Map<string, string> {
  const index = new Map<string, string>();
  let inIndex = false;
  for (const line of readme.split(/\r?\n/)) {
    if (HEADING_RE.test(line)) {
      inIndex = INDEX_HEADING_RE.test(line);
      continue;
    }
    if (!inIndex) continue;
    const cells = splitTableRow(line);
    if (!cells || cells.length < 2) continue;
    if (cells.every((cell) => TABLE_SEPARATOR_CELL_RE.test(cell))) continue;
    const fileName = indexFileName(cells[0] ?? "");
    if (!fileName || index.has(fileName)) continue;
    index.set(fileName, cells[1] ?? "");
  }
  return index;
}

function splitTableRow(line: string): string[] | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|")) return undefined;
  const inner = trimmed.endsWith("|") ? trimmed.slice(1, -1) : trimmed.slice(1);
  return inner.split("|").map((cell) => cell.trim());
}

function indexFileName(cell: string): string | undefined {
  const link = LINK_RE.exec(cell);
  const raw = (link ? (link[2] ?? "") : cell).replace(/^`|`$/g, "");
  const name = raw.slice(raw.lastIndexOf("/") + 1);
  return name.endsWith(".md") ? name : undefined;
}

/**
 * The `<sponge_guide>` block: the fixed sentence and the index file's absolute path. `usage` is read from
 * `prompts/guide-usage.md` and inserted as is. The same path always gives the same string (the block sits in
 * the cached part of the prompt).
 */
export function renderGuideIndex(indexPath: string, usage: string): string {
  return `<sponge_guide>\n  <usage>${usage}</usage>\n  <index>${xmlEscape(indexPath)}</index>\n</sponge_guide>`;
}
