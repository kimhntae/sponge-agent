/**
 * adapters/channels/cli/input/dropped-pictures.ts
 *
 * Decides whether a pasted chunk is nothing but image files — what a terminal inserts when files are dragged onto it,
 * or a copied path — and reads them (T-2395). Anything else is text: every part of the chunk has to name an existing
 * regular file with an image name, by an absolute or `~/` path. A path to a file that is not there is left as typed.
 *
 * Synchronous on purpose: an Enter in the same stdin chunk as the paste has to find the pictures already attached.
 * The most one paste reads is `MAX_TURN_PICTURES` files of `MAX_TURN_PICTURE_BYTES` each.
 */
import { readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { MAX_TURN_PICTURE_BYTES, MAX_TURN_PICTURES, pictureTypeOf } from "../../../../contracts/sessions/turn-picture.js";
import type { ToolPicture } from "../../../../contracts/tools/tool-picture.js";

export type AttachedPicture = { readonly name: string; readonly picture: ToolPicture };

export type PictureRejectionReason = "format" | "size" | "count" | "unreadable";

export type DroppedPictures = {
  readonly attached: readonly AttachedPicture[];
  readonly rejected: readonly { readonly name: string; readonly reason: PictureRejectionReason }[];
};

/** `attachedCount`: how many the message holds already. `undefined`: the chunk is text. */
export type DroppedPictureReader = (pasted: string, attachedCount: number) => DroppedPictures | undefined;

/** Names that mean "a picture" to the person dropping the file. Which of them can be sent is decided by the bytes. */
const IMAGE_NAME = /\.(png|jpe?g|gif|webp|heic|heif|bmp|tiff?)$/i;
/** Only these separate paths: macOS puts other space characters inside file names (screenshot times). */
const SEPARATOR = /[ \t\r\n]/;
const EDGES = /^[ \t\r\n]+|[ \t\r\n]+$/g;

/** `size` is absent when the system refused to look at the file. */
type ImageFile = { readonly path: string; readonly size?: number };

/** The words of a line as a POSIX shell would cut them; `undefined` when a quote or a backslash is left open. */
function shellWords(line: string): string[] | undefined {
  const words: string[] = [];
  let word: string | undefined;
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < line.length; i++) {
    const char = line.charAt(i);
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else if (quote === '"' && char === "\\" && /["\\$`]/.test(line.charAt(i + 1))) word += line.charAt(++i);
      else word += char;
    } else if (char === "\\") {
      if (i + 1 === line.length) return undefined;
      word = (word ?? "") + line.charAt(++i);
    } else if (char === "'" || char === '"') {
      quote = char;
      word ??= "";
    } else if (SEPARATOR.test(char)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else {
      word = (word ?? "") + char;
    }
  }
  if (quote !== undefined) return undefined;
  if (word !== undefined) words.push(word);
  return words;
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

export function createDroppedPictureReader(deps: { readonly homeDir: string }): DroppedPictureReader {
  const imageFile = (word: string): ImageFile | undefined => {
    const path = word.startsWith("~/") ? join(deps.homeDir, word.slice(2)) : word;
    if (!isAbsolute(path) || !IMAGE_NAME.test(path)) return undefined;
    try {
      const stat = statSync(path);
      return stat.isFile() ? { path, size: stat.size } : undefined;
    } catch (error) {
      // No such file (or nothing a file could be called): the chunk stays text, which the user sees in the box.
      const code = errorCode(error);
      return code === "EACCES" || code === "EPERM" ? { path } : undefined;
    }
  };

  const imageFiles = (words: readonly string[] | undefined): ImageFile[] | undefined => {
    if (words === undefined || words.length === 0) return undefined;
    const files: ImageFile[] = [];
    for (const word of words) {
      const file = imageFile(word);
      if (file === undefined) return undefined;
      files.push(file);
    }
    return files;
  };

  const read = (file: ImageFile): ToolPicture | PictureRejectionReason => {
    if (file.size === undefined) return "unreadable";
    if (file.size > MAX_TURN_PICTURE_BYTES) return "size";
    let bytes: Buffer;
    try {
      bytes = readFileSync(file.path);
    } catch (error) {
      if (errorCode(error) === undefined) throw error;
      return "unreadable";
    }
    if (bytes.byteLength > MAX_TURN_PICTURE_BYTES) return "size";
    const mimeType = pictureTypeOf(bytes);
    return mimeType === undefined ? "format" : { mimeType, data: bytes.toString("base64") };
  };

  return (pasted, attachedCount) => {
    const chunk = pasted.replace(EDGES, "");
    // The whole chunk as one path first (a copied path keeps its spaces bare), then a path per line, then shell words.
    const files = imageFiles(chunk === "" ? undefined : [chunk])
      ?? imageFiles(chunk.split(/\r\n|\r|\n/).map((line) => line.replace(EDGES, "")).filter((line) => line !== ""))
      ?? imageFiles(shellWords(chunk));
    if (files === undefined) return undefined;
    const attached: AttachedPicture[] = [];
    const rejected: { name: string; reason: PictureRejectionReason }[] = [];
    for (const file of files) {
      const name = basename(file.path);
      const result = attachedCount + attached.length >= MAX_TURN_PICTURES ? "count" : read(file);
      if (typeof result === "string") rejected.push({ name, reason: result });
      else attached.push({ name, picture: result });
    }
    return { attached, rejected };
  };
}
