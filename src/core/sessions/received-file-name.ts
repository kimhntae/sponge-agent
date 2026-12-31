/**
 * core/sessions/received-file-name.ts
 *
 * The name a received file is kept under (T-2398). It starts from the name the sender gave, which is outside input: it
 * must come out as one plain file name, on one line, that says what is shown. Pure; applying it twice changes nothing.
 */
const MAX_NAME_BYTES = 200;
const FALLBACK = "file";
/** Extensions for a file that came without a name. */
const EXTENSION_OF_TYPE: Readonly<Record<string, string>> = {
  "application/pdf": ".pdf",
  "application/zip": ".zip",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "text/plain": ".txt",
};

/** Control, format, private and unpaired characters and line separators, except the joiners that emoji and some scripts need. */
const UNSEEN = /(?![\u200c\u200d])[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}]/gu;

/** `sent` as a safe file name; one made from the `type` when nothing of it is left. */
export function receivedFileName(sent: string | undefined, type: string): string {
  const cleaned = (sent ?? "").replace(UNSEEN, "").normalize("NFC").replace(/[/\\]/g, "_").replace(/\.{2,}/g, ".");
  const name = fit(trimmed(cleaned), "");
  return name === "" ? FALLBACK + (EXTENSION_OF_TYPE[type] ?? "") : name;
}

/** `name` for the `n`th file of that name: the number goes before the extension. */
export function numberedFileName(name: string, n: number): string {
  return fit(name, `-${n}`);
}

/** Without a leading dot (a hidden file) and without what is easy to miss at either end: dots, spaces and joiners that join nothing. */
function trimmed(name: string): string {
  return name.replace(/^[.\s\u200c\u200d]+|[.\s\u200c\u200d]+$/g, "");
}

/** `name` with `suffix` before its extension, the front part cut so that the whole stays within `MAX_NAME_BYTES`. */
function fit(name: string, suffix: string): string {
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot) : "";
  // An extension this long is no extension: keeping it whole would leave no room for the name.
  const kept = bytes(extension) <= MAX_NAME_BYTES / 4 ? extension : "";
  const front = cut(name.slice(0, name.length - kept.length), MAX_NAME_BYTES - bytes(suffix + kept));
  return front + suffix + kept;
}

function cut(text: string, maxBytes: number): string {
  if (bytes(text) <= maxBytes) return text;
  let out = "";
  let used = 0;
  for (const char of text) {
    used += bytes(char);
    if (used > maxBytes) break;
    out += char;
  }
  // The cut may leave one of these at the end.
  return trimmed(out);
}

function bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}
