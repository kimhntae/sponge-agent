/**
 * core/security/web-address.ts
 *
 * Reading web addresses out of text, and when two of them are the same one (spec PM-33). Pure.
 *
 * ## The same address
 *
 * Compared by `key`, the URL parser's serialisation without the fragment. The parser already folds what cannot carry
 * a value or does not reach the server: the case of the scheme and host, the default port, an empty path and `/`.
 * Everything else makes a different address, so it is asked about: a trailing `/`, the case of the path, tracking
 * values, `http` against `https`, `www.`. A part that is ignored is a part a page could have a value put in.
 *
 * ## Reading the user's words
 *
 * `addressKeysIn` is generous about where an address ends — a Korean particle or closing punctuation stands right
 * after it — and gives every ending it could have. That only ever adds a shorter piece of what the user wrote.
 * An address written without a scheme (`example.com/a`) is both the `http` and the `https` one.
 */
import { normalizeBrowserHost } from "./browser-url.js";

export type WebAddress = { readonly url: string; readonly site: string; readonly key: string };

/** `raw` as a web address, or undefined when it is not one. `site` is the host the request goes to, never `user@`. */
export function readWebAddress(raw: string): WebAddress | undefined {
  const parsed = URL.parse(raw.trim());
  if (parsed === null || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return undefined;
  const site = normalizeBrowserHost(parsed.hostname);
  if (site === "") return undefined;
  const url = parsed.href;
  parsed.hash = "";
  return { url, site, key: parsed.href };
}

/** An address written with a scheme. Any number of slashes: both the URL parser and curl accept `https:/host`. */
const WITH_SCHEME = /https?:\/+[^\s<>"'`\\]+/gi;
/**
 * A dotted name with a path, query or port after it, or the bare name. Not the tail of a path, an e-mail address or
 * an address with a scheme (the characters before it).
 */
const WITHOUT_SCHEME = /(?<![\p{L}\p{N}@/:._%+-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9](?::\d{1,5})?(?:[/?][^\s<>"'`\\]*)?/giu;
const CLOSING = /[.,;:!?)\]}*_|>~]+$/;

/** Every ending `raw` could have: as it stands, without closing punctuation, and cut at what may follow an address. */
function endingsOf(raw: string): Set<string> {
  const endings = new Set<string>();
  for (const cut of [raw, raw.split(/[)\]}|*]/, 1)[0] ?? "", raw.replace(/[^\x21-\x7e].*$/u, ""), raw.replace(/\p{Script=Hangul}+$/u, "")]) {
    endings.add(cut);
    endings.add(cut.replace(CLOSING, ""));
  }
  return endings;
}

function addKeys(keys: Set<string>, raw: string): void {
  for (const ending of endingsOf(raw)) {
    const address = readWebAddress(ending);
    if (address !== undefined) keys.add(address.key);
  }
}

/** The keys of the addresses written in `text`; with `schemeless`, also of the ones written without a scheme. */
export function addressKeysIn(text: string, options: { readonly schemeless?: true } = {}): Set<string> {
  const keys = new Set<string>();
  // Each spelling once: a page repeats its links, and parsing is the cost of reading a long record back.
  for (const raw of new Set(text.match(WITH_SCHEME))) addKeys(keys, raw);
  if (options.schemeless) {
    for (const raw of new Set(text.match(WITHOUT_SCHEME))) {
      addKeys(keys, `http://${raw}`);
      addKeys(keys, `https://${raw}`);
    }
  }
  return keys;
}

/**
 * Last labels that are far more often a file name's ending than a top-level domain (`report.md`, `run.sh`). A bare
 * name ending in one is read as a file; with a path after it (`evil.sh/x`) it is an address again.
 */
const FILE_ENDINGS: ReadonlySet<string> = new Set([
  "md", "txt", "json", "jsonl", "csv", "tsv", "yaml", "yml", "toml", "xml", "html", "htm", "pdf", "log", "js", "ts",
  "jsx", "tsx", "mjs", "cjs", "css", "py", "sh", "rb", "rs", "go", "java", "png", "jpg", "jpeg", "gif", "svg", "webp",
  "zip", "gz", "tar", "db", "sqlite", "xlsx", "docx", "pptx", "ini", "env", "lock", "bak",
]);

/** One address as it would be opened: where the trailing punctuation or the words after it are cut off. */
function cleanAddress(raw: string): WebAddress | undefined {
  const ascii = raw.replace(/[^\x21-\x7e].*$/u, "").replace(CLOSING, "");
  return readWebAddress(ascii) ?? readWebAddress(raw.replace(CLOSING, ""));
}

/**
 * The addresses in an instruction that will be followed later (a schedule), each once: the ones with a scheme, and
 * the names without one that read as an address. Read the wide way — an instruction is prose, and an address missed
 * here is opened with no one to ask.
 */
export function addressesInInstruction(text: string): WebAddress[] {
  const found = new Map<string, WebAddress>();
  const add = (address: WebAddress | undefined): void => {
    if (address !== undefined && !found.has(address.key)) found.set(address.key, address);
  };
  for (const [raw] of text.matchAll(WITH_SCHEME)) add(cleanAddress(raw));
  for (const [raw] of text.replace(WITH_SCHEME, " ").matchAll(WITHOUT_SCHEME)) {
    const address = cleanAddress(`https://${raw}`);
    if (address === undefined) continue;
    const bare = !/[/?:]/.test(raw);
    if (bare && FILE_ENDINGS.has(address.site.split(".").at(-1) ?? "")) continue;
    add(address);
  }
  return [...found.values()];
}
