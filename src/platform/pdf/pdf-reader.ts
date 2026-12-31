/**
 * platform/pdf/pdf-reader.ts
 *
 * Reads pages of a PDF in a child process that can be stopped (T-2397).
 *
 * A PDF is written by anybody, and its size does not tell how long a page takes: one page that draws 300,000 lines
 * (9.5 MB) was still drawing after 100 seconds. PDFium runs as WebAssembly and never yields, so on the Gateway's own
 * thread that stops every conversation. A process and not a worker thread, for the reason the web page extractor has one
 * (`adapters/tools/web/page-extractor.ts`): the memory a page takes — PDFium alone may ask for 2 GB — is then not the
 * Gateway's, and running out of it ends the child alone.
 *
 * The child (`pdf-worker.ts`) sends each page as it is done, so a page that takes too long costs that page and the ones
 * after it, not the pages already read. The time limit is per page and starts when the previous page has come.
 *
 * The child runs outside the kernel sandbox, so it must not take code from a folder the agent can write (spec PM-35):
 * it is started with `tsLaunch`, works in `/`, and gets nothing of the Gateway's environment.
 *
 * Accepted limit: a child in the middle of a heavy page does not see that the Gateway was killed; it ends when that page
 * is done.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { PdfPage, PdfPicture, PdfReader, PdfReading, PdfRefusal, PdfRequest } from "../../contracts/tools/pdf.js";
import { MAX_PDF_BYTES, pagesPerRead } from "../../core/tools/pdf-pages.js";
import { realTimeTimer, type AwakeTimer } from "../clock/wake-signal.js";
import { tsLaunch } from "../process/ts-launch.js";

export type PdfJob = { readonly bytes: Uint8Array; readonly from: number; readonly to: number; readonly textOnly: boolean };

/** What the child sends, in this order: `ready`; then `refused`, or `opened` and for each page its text and its picture. */
export type PdfWorkerMessage =
  | { readonly kind: "ready" }
  | { readonly kind: "refused"; readonly reason: "locked" | "damaged" }
  | { readonly kind: "opened"; readonly pageCount: number }
  /** `last`: nothing more comes for this page — it is damaged, or no picture was asked for. */
  | { readonly kind: "text"; readonly number: number; readonly text: string; readonly damaged: boolean; readonly last: boolean }
  | { readonly kind: "picture"; readonly number: number; readonly png: Uint8Array | "too-large" | "damaged" };

export type PdfLimits = {
  /** Loading the library: never the file's doing, so generous. */
  readonly startMs: number;
  readonly openMs: number;
  /** The slowest page of the measured documents took 2.2 s on a busy machine. */
  readonly pageMs: number;
  /**
   * All pictures of one read, decoded. Ten usual pages are about 2 MB, ten full of text about 3 MB. As base64 this is
   * about 14 MB of the 128 MB one Anthropic request may have (measured 2026-12-29).
   */
  readonly pictureBytes: number;
};

const LIMITS: PdfLimits = { startMs: 30_000, openMs: 10_000, pageMs: 10_000, pictureBytes: 10 * 1024 * 1024 };
const HEAP_LIMIT_MB = 512;
const ERROR_TAIL_CHARS = 2_048;

export function startPdfWorker(): ChildProcess {
  const file = import.meta.url.endsWith(".ts") ? "./pdf-worker.ts" : "./pdf-worker.js";
  const launch = tsLaunch(fileURLToPath(new URL(file, import.meta.url)), { NODE_OPTIONS: `--max-old-space-size=${String(HEAP_LIMIT_MB)}` });
  return spawn(process.execPath, launch.args, {
    cwd: "/",
    env: launch.env,
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    serialization: "advanced",
  });
}

/** The worker's own PNG, so its first chunk (IHDR) is where the format puts it: width and height at bytes 16 and 20. */
function pictureOf(bytes: Uint8Array): PdfPicture {
  const png = Buffer.from(bytes);
  return { mimeType: "image/png", data: png.toString("base64"), width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/** Reads with one child; settles when the pages are in, the file is refused, a limit is over, or the child fails. */
function converse(child: ChildProcess, request: PdfRequest, limits: PdfLimits, timer: AwakeTimer): { reading: Promise<PdfReading>; release: () => void } {
  let stopTimer = (): void => {};
  let stopListening = (): void => {};
  const reading = new Promise<PdfReading>((resolve, reject) => {
    const { bytes, from, textOnly, signal } = request;
    const to = Math.min(request.to ?? Infinity, from + pagesPerRead(textOnly) - 1);
    const pages: PdfPage[] = [];
    let pageCount = 0;
    let pictureBytes = 0;
    /** The page whose text is here and whose picture is not. */
    let open: PdfPage | undefined;

    const refuse = (reason: Exclude<PdfRefusal["reason"], "outside">): void => resolve({ ok: false, reason });
    const finish = (): void => resolve({ ok: true, pageCount, pages });
    const within = (ms: number, over: () => void): void => {
      stopTimer();
      stopTimer = timer.awakeTimeout(ms, over);
    };
    const nextPage = (): void => {
      if (from + pages.length > Math.min(to, pageCount)) return finish();
      within(limits.pageMs, () => {
        pages.push({ ...(open ?? { number: from + pages.length, text: "" }), trouble: "too-slow" });
        finish();
      });
    };
    const add = (page: PdfPage): void => {
      open = undefined;
      pages.push(page);
      nextPage();
    };

    const aborted = (): void => reject(signal.reason);
    signal.addEventListener("abort", aborted, { once: true });
    stopListening = () => signal.removeEventListener("abort", aborted);
    within(limits.startMs, () => reject(new Error("the PDF reader process did not start in time")));

    child.on("message", (message: PdfWorkerMessage) => {
      switch (message.kind) {
        case "ready":
          within(limits.openMs, () => refuse("too-slow"));
          child.send({ bytes, from, to, textOnly } satisfies PdfJob);
          return;
        case "refused":
          return refuse(message.reason);
        case "opened":
          pageCount = message.pageCount;
          if (from > pageCount) return resolve({ ok: false, reason: "outside", pageCount });
          return nextPage();
        case "text": {
          const page: PdfPage = { number: message.number, text: message.text, ...(message.damaged ? { trouble: "damaged" as const } : {}) };
          if (message.last) return add(page);
          open = page;
          return;
        }
        case "picture": {
          const page = open ?? { number: message.number, text: "" };
          if (message.png === "too-large") return add({ ...page, trouble: "picture-too-large" });
          if (message.png === "damaged") return add({ ...page, trouble: "damaged" });
          pictureBytes += message.png.byteLength;
          // The page goes whole to the next read: its text without its picture would look like all there is.
          if (pictureBytes > limits.pictureBytes && pages.length > 0) return finish();
          return add({ ...page, picture: pictureOf(message.png) });
        }
      }
    });
    let errorTail = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      errorTail = (errorTail + chunk).slice(-ERROR_TAIL_CHARS);
    });
    child.on("error", reject);
    // After `exit`, once its error output has been read.
    child.on("close", (code, endSignal) => {
      const how = endSignal === null ? `code ${String(code)}` : `signal ${endSignal}`;
      const why = errorTail.split("\n").find((line) => /^(FATAL ERROR|\w*Error\b)/.test(line.trim()))?.trim();
      reject(new Error(`the PDF reader process ended with ${how}${why === undefined ? "" : `: ${why}`}`));
    });
  });
  const release = (): void => {
    stopTimer();
    stopListening();
  };
  return { reading, release };
}

/** `timer` counts awake time in the Gateway (T-1236). `limits` and `start` are parameters for tests only. */
export function createPdfReader(options: { timer?: AwakeTimer; limits?: Partial<PdfLimits>; start?: () => ChildProcess } = {}): PdfReader {
  const { timer = realTimeTimer, start = startPdfWorker } = options;
  const limits = { ...LIMITS, ...options.limits };
  return async (request) => {
    request.signal.throwIfAborted();
    if (request.bytes.byteLength > MAX_PDF_BYTES) return { ok: false, reason: "too-large" };
    const child = start();
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const { reading, release } = converse(child, request, limits, timer);
    try {
      return await reading;
    } finally {
      release();
      // No pid: it never started, and no `exit` comes.
      if (child.pid !== undefined) {
        child.kill("SIGKILL");
        await exited;
      }
    }
  };
}
