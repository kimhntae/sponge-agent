/**
 * platform/pdf/pdf-worker.ts
 *
 * The child process `pdf-reader.ts` starts for one read: loads the PDF library, says it is ready, opens the file it is
 * given and sends its pages one by one. The parent decides when to stop and ends this process.
 *
 * Each message is awaited until it is written. Drawing a page never yields, so a message still in the queue would wait
 * for the next page — and be lost when that page is the one that takes too long.
 */
import { createEngine, PdfError, type PdfDocument, type PdfPage } from "clawpdf";
import { MAX_TURN_PICTURE_BYTES } from "../../contracts/sessions/turn-picture.js";
import { MAX_PDF_TEXT_CHARS } from "../../core/tools/pdf-pages.js";
import type { PdfJob, PdfWorkerMessage } from "./pdf-reader.js";

/** At 700 a model read wrong numbers, and 1400 costs twice the tokens (measured 2026-12-28, T-2397). */
const PICTURE_WIDTH = 1_000;
/** Providers refuse a larger side when a request carries many pictures. Also what bounds a page that is mostly height. */
const PICTURE_MAX_HEIGHT = 2_000;

const channel = process.send?.bind(process);
if (channel === undefined) throw new Error("pdf-worker runs only as a child process with a channel to its parent");
const send = (message: PdfWorkerMessage): Promise<void> =>
  new Promise((resolve, reject) => {
    channel(message, undefined, undefined, (error) => (error ? reject(error) : resolve()));
  });

/** PDFium marks a line-end hyphen with U+FFFE; it and control characters say nothing to a reader. */
const cleaned = (text: string): string =>
  text
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F\uFFFE\uFFFF]/g, "")
    // One character more than a read returns is enough to tell that there was more.
    .slice(0, MAX_PDF_TEXT_CHARS + 1);

/** `undefined` when the page is damaged. Any other failure is the library's own and ends the process. */
async function unlessDamaged<T>(read: () => T | Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof PdfError) return undefined;
    throw error;
  }
}

function draw(page: PdfPage): Promise<Uint8Array> {
  const tall = (page.height / page.width) * PICTURE_WIDTH > PICTURE_MAX_HEIGHT;
  return page.png(tall ? { height: PICTURE_MAX_HEIGHT } : { width: PICTURE_WIDTH });
}

async function sendPage(document: PdfDocument, number: number, textOnly: boolean): Promise<void> {
  const page = document.page(number);
  const text = await unlessDamaged(() => cleaned(page.text()));
  const damaged = text === undefined;
  await send({ kind: "text", number, text: text ?? "", damaged, last: damaged || textOnly });
  if (damaged || textOnly) return;
  const png = await unlessDamaged(() => draw(page));
  await send({ kind: "picture", number, png: png === undefined ? "damaged" : png.byteLength > MAX_TURN_PICTURE_BYTES ? "too-large" : png });
}

async function run(job: PdfJob): Promise<void> {
  let document: PdfDocument;
  try {
    document = await engine.open(job.bytes);
  } catch (error) {
    if (!(error instanceof PdfError)) throw error;
    return send({ kind: "refused", reason: error.code === "password" || error.code === "security" ? "locked" : "damaged" });
  }
  await send({ kind: "opened", pageCount: document.pageCount });
  for (let number = job.from; number <= Math.min(job.to, document.pageCount); number += 1) await sendPage(document, number, job.textOnly);
}

// A rejection here ends the process with an error, which the parent reports.
process.once("message", (job: PdfJob) => void run(job));
// The parent is gone: nobody will read the pages.
process.once("disconnect", () => process.exit(0));
const engine = await createEngine();
await send({ kind: "ready" });
