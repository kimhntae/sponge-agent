/**
 * core/tools/binary-kind.ts
 *
 * What kind of file these bytes are, by how they start: to name a file that cannot be shown (T-2396), to tell that a
 * received file is a PDF the model can be sent (T-2410; a wrong one is refused by the provider and left out), and to know
 * a PDF that `read_file` opens (T-2397; a wrong one is found damaged). Nothing is allowed or refused by the answer. For
 * the short starts such as `BM`, which a sentence may begin with too, ask it only about bytes already known not to be
 * text. PNG and JPEG are not here; they are shown as pictures
 * (`contracts/sessions/turn-picture.ts`).
 *
 * A new kind is one entry here and its name in the model copy (`results.readFile.kinds`).
 */
import type { MODEL_COPY } from "../../contracts/model-copy/catalog.js";

export type BinaryKind = keyof (typeof MODEL_COPY)["results"]["readFile"]["kinds"];

/** Each start as text with one character per byte (latin1); `.` stands for any byte (`s` flag). */
const STARTS: ReadonlyArray<readonly [BinaryKind, RegExp]> = [
  ["gif", /^GIF8[79]a/],
  ["webp", /^RIFF.{4}WEBP/s],
  ["heif", /^.{4}ftyp(?:hei[cxms]|hev[cxms]|mif1|msf1)/s],
  ["avif", /^.{4}ftypavi[fs]/s],
  ["mp4", /^.{4}ftyp(?:iso[m2-9]|mp4[12]|avc1|dash|M4[AVB] |3g[p2].|qt {2})/s],
  // The four bytes after the size are reserved and zero.
  ["bmp", /^BM.{4}\0{4}/s],
  ["tiff", /^(?:II\*\0|MM\0\*)/],
  ["pdf", /^%PDF-/],
  ["zip", /^PK(?:\x03\x04|\x05\x06)/],
  ["gzip", /^\x1f\x8b/],
];
/** Enough bytes for the longest start above. */
const START_BYTES = 16;

/** `undefined` when the start matches none of the known kinds. */
export function binaryKindOf(bytes: Uint8Array): BinaryKind | undefined {
  const start = String.fromCharCode(...bytes.subarray(0, START_BYTES));
  return STARTS.find(([, pattern]) => pattern.test(start))?.[0];
}
