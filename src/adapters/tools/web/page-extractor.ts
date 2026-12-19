/**
 * Runs the HTML conversion in a child process that can be stopped.
 *
 * A page is written by anybody, and the libraries that read one take time that its size does not tell: 2,400 characters
 * of nested `<div>` held Readability for ten seconds, a million of them the parser for 47 (T-2067). On the gateway's own
 * thread that stops every conversation. Counting depth or tags first would copy each library's slow shapes into our
 * code and still miss the next one, so the limit is on what matters: the time, and the memory. A page over either comes
 * back as tag-stripped plain text, like one that is too large to parse.
 *
 * A process, not a worker thread: a thread shares the gateway's process, and V8 ends the whole process when a heap runs
 * out. Node gives a thread over its `resourceLimits` a small allowance and asks it to stop, but one allocation larger
 * than that allowance before the stop takes effect is fatal for every thread: a 512 MB thread building a 100 MB string
 * ended its parent with "Reached heap limit", and the test that drove a thread out of memory took down the test runner.
 * A child process over `--max-old-space-size` ends alone. Starting one costs about what starting the thread did
 * (around 0.6 s on a development machine, most of it loading the libraries).
 *
 * The time starts when the process has loaded the libraries, so a busy machine's slow start is not held against the
 * page. On a busy machine a heavy page can still be stopped that would pass on an idle one; `skipped` says so and
 * web_fetch logs it.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { errorMessage } from "../../../contracts/errors.js";
import { realTimeTimer, type AwakeTimer } from "../../../platform/clock/wake-signal.js";
import { htmlToPlainText, type ExtractHtmlParams, type HtmlExtraction } from "./fetch-utils.js";

export type ExtractPageParams = ExtractHtmlParams & {
  /**
   * How much of the text the caller shows. One character more is kept, enough to tell that there was more: the rest
   * would only be copied between the processes, and a page's text can be far longer than the page.
   */
  readonly maxChars: number;
  readonly signal: AbortSignal;
};

/** Rejects only when `signal` aborts, with its reason. */
export type PageExtractor = (params: ExtractPageParams) => Promise<HtmlExtraction>;

export type ExtractJob = ExtractHtmlParams & { readonly keepChars: number };
export type WorkerAnswer = "ready" | { readonly extraction: HtmlExtraction };

/** A usual page takes well under a second. */
const PAGE_LIMIT_MS = 5_000;
/** Loading the libraries: never the page's doing, so generous. */
const START_LIMIT_MS = 30_000;
const HEAP_LIMIT_MB = 512;
/** Enough of the child's error output to hold V8's fatal line. */
const ERROR_TAIL_CHARS = 4_096;

/** The child's file, and the loader it needs while the package runs its TypeScript sources (`bin/sponge.js`). */
function childFile(): { path: string; execArgv: string[] } {
  if (!import.meta.url.endsWith(".ts")) return { path: fileURLToPath(new URL("./extract-worker.js", import.meta.url)), execArgv: [] };
  const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  return { path: fileURLToPath(new URL("./extract-worker.ts", import.meta.url)), execArgv: ["--import", loader] };
}

/** Why a child gave no result. */
type Stopped = Required<Pick<HtmlExtraction, "skipped">> & Pick<HtmlExtraction, "workerError">;

function endedBy(code: number | null, signal: NodeJS.Signals | null, errorOutput: string): Stopped {
  const lines = errorOutput.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  // V8's fatal line, else the thrown error's (Node ends its report with its own version line).
  const fatal = lines.find((line) => line.startsWith("FATAL ERROR")) ?? lines.find((line) => /^\w*Error\b/.test(line)) ?? lines.at(-1);
  const how = signal === null ? `code ${String(code)}` : `signal ${signal}`;
  const workerError = `the process ended with ${how}${fatal === undefined ? "" : `: ${fatal}`}`;
  return { skipped: /heap out of memory/.test(errorOutput) ? "out-of-memory" : "worker-failed", workerError };
}

/**
 * `timer` counts awake time in the gateway (T-1236). The limits and `onStart` are parameters for tests only.
 * The child gets an empty environment: converting a page needs nothing from it, and the gateway's keys stay out.
 */
export function createPageExtractor(
  options: { timer?: AwakeTimer; limitMs?: number; heapMb?: number; onStart?: (child: ChildProcess) => void } = {},
): PageExtractor {
  const { timer = realTimeTimer, limitMs = PAGE_LIMIT_MS, heapMb = HEAP_LIMIT_MB, onStart } = options;

  return async ({ maxChars, signal, ...page }) => {
    signal.throwIfAborted();
    const job: ExtractJob = { ...page, keepChars: maxChars + 1 };
    const { path, execArgv } = childFile();
    // This same Node binary, by its path; the "ipc" slot gives both sides `send` and `message`, as `fork` would.
    const child = spawn(process.execPath, [...execArgv, `--max-old-space-size=${String(heapMb)}`, path], {
      env: {},
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      serialization: "advanced",
    });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    onStart?.(child);
    let errorOutput = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      errorOutput = (errorOutput + chunk).slice(-ERROR_TAIL_CHARS);
    });
    let stopTimer = (): void => {};
    let stopListening = (): void => {};
    try {
      const outcome = await new Promise<HtmlExtraction | Stopped>((resolve, reject) => {
        const tooSlow = (): void => resolve({ skipped: "too-slow" });
        const aborted = (): void => reject(signal.reason);
        signal.addEventListener("abort", aborted, { once: true });
        stopListening = () => signal.removeEventListener("abort", aborted);
        stopTimer = timer.awakeTimeout(START_LIMIT_MS, tooSlow);
        child.on("message", (answer: WorkerAnswer) => {
          if (answer !== "ready") return resolve(answer.extraction);
          stopTimer();
          stopTimer = timer.awakeTimeout(limitMs, tooSlow);
          child.send(job);
        });
        child.on("error", (error) => resolve({ skipped: "worker-failed", workerError: errorMessage(error) }));
        // After `exit`, once its error output has been read.
        child.on("close", (code, endSignal) => resolve(endedBy(code, endSignal, errorOutput)));
      });
      return "text" in outcome ? outcome : { text: htmlToPlainText(page.html), extractor: "plain", ...outcome };
    } finally {
      stopTimer();
      stopListening();
      if (child.pid !== undefined) {
        child.kill("SIGKILL");
        await exited;
      }
    }
  };
}
