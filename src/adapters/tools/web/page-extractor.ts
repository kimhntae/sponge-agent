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
 *
 * The child runs outside the kernel sandbox, so it must not take code from a folder the model can write. While the
 * package runs its TypeScript sources, tsx resolves imports by the `paths` of the first `tsconfig.json` it finds from
 * the working folder upwards; in the gateway's own folder two planted files were enough to run in place of `linkedom`
 * (T-1756). So every child starts in a new empty temporary folder, and tsx is told to read sponge's own
 * `tsconfig.json`. The folder alone would not do: the search goes on to its parents, and sessions may write in the
 * temporary folder. The folder is removed once the child has ended.
 *
 * For the same reason the child does not use tsx's transform cache: tsx keeps it in the shared temporary folder and runs
 * the code in it unchecked, so a planted cache file ran outside the sandbox (T-2282). Transforming the sources for every
 * page costs about 80 ms of start-up, which does not count against the page's limit.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { errorMessage } from "../../../contracts/errors.js";
import { realTimeTimer, type AwakeTimer } from "../../../platform/clock/wake-signal.js";
import { packageRootOf } from "../../../platform/identity/build-identity.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { htmlToPlainText, type ExtractHtmlParams, type HtmlExtraction } from "./fetch-utils.js";

export type ExtractPageParams = ExtractHtmlParams & {
  /**
   * How much of the text the caller shows. One character more is kept, enough to tell that there was more: the rest
   * would only be copied between the processes, and a page's text can be far longer than the page.
   */
  readonly maxChars: number;
  readonly signal: AbortSignal;
  /** Told when the child's temporary folder could not be removed. The result does not change. */
  readonly logger?: StructuredLogger;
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
/** Enough of the child's error output to hold a thrown error's line, or a line that arrives in pieces. */
const ERROR_TAIL_CHARS = 4_096;

/**
 * The child's file, and what it needs while the package runs its TypeScript sources (`bin/sponge.js`): the loader, the
 * one tsconfig that loader may read, and no transform cache. `env` is the child's whole environment.
 */
function childFile(): { file: string; execArgv: string[]; env: NodeJS.ProcessEnv } {
  if (!import.meta.url.endsWith(".ts")) return { file: fileURLToPath(new URL("./extract-worker.js", import.meta.url)), execArgv: [], env: {} };
  const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  return {
    file: fileURLToPath(new URL("./extract-worker.ts", import.meta.url)),
    execArgv: ["--import", loader],
    env: { TSX_TSCONFIG_PATH: path.join(packageRootOf(), "tsconfig.json"), TSX_DISABLE_CACHE: "1" },
  };
}

function removeWorkFolder(folder: string, logger: StructuredLogger | undefined): void {
  try {
    rmSync(folder, { recursive: true, force: true });
  } catch (error) {
    // The page is already converted (or the call cancelled), so this must not replace that outcome.
    logger?.warn("web_fetch.extract.tmpdir_cleanup_failed", { path: folder, error: errorMessage(error) });
  }
}

/** Why a child gave no result. */
type Stopped = Required<Pick<HtmlExtraction, "skipped">> & Pick<HtmlExtraction, "workerError">;

/**
 * The child's error output, read for how it ended.
 *
 * Node writes V8's fatal line first and the native stack after it, and how long the stack is depends on which allocation
 * ran over the limit: about one run in sixty of the same page wrote more than the kept tail after that line, and running
 * out of memory was reported as a failed worker (T-2227). So the line is kept as it passes, not looked for at the end.
 */
export class ChildErrorOutput {
  private fatalLine: string | undefined;
  private tail = "";

  add(chunk: string): void {
    const seen = this.tail + chunk;
    // Only a finished line: half of one would be kept when a chunk ends inside it.
    this.fatalLine ??= /^FATAL ERROR.*(?=\r?\n)/m.exec(seen)?.[0];
    this.tail = seen.slice(-ERROR_TAIL_CHARS);
  }

  ended(code: number | null, signal: NodeJS.Signals | null): Stopped & { readonly workerError: string } {
    const lines = this.tail.split("\n").map((line) => line.trim()).filter((line) => line !== "");
    // V8's fatal line, else the thrown error's (Node ends its report with its own version line).
    const reason =
      this.fatalLine ?? lines.find((line) => line.startsWith("FATAL ERROR")) ?? lines.find((line) => /^\w*Error\b/.test(line)) ?? lines.at(-1);
    const how = signal === null ? `code ${String(code)}` : `signal ${signal}`;
    const workerError = `the process ended with ${how}${reason === undefined ? "" : `: ${reason}`}`;
    return { skipped: /heap out of memory/.test(this.fatalLine ?? this.tail) ? "out-of-memory" : "worker-failed", workerError };
  }
}

/**
 * `timer` counts awake time in the gateway (T-1236). The limits, `tmpRoot` and `onStart` are parameters for tests only.
 * The child gets nothing of the gateway's environment (`childFile`): converting a page needs none of it, and the
 * gateway's keys stay out.
 */
export function createPageExtractor(
  options: { timer?: AwakeTimer; limitMs?: number; heapMb?: number; tmpRoot?: string; onStart?: (child: ChildProcess) => void } = {},
): PageExtractor {
  const { timer = realTimeTimer, limitMs = PAGE_LIMIT_MS, heapMb = HEAP_LIMIT_MB, tmpRoot = tmpdir(), onStart } = options;

  /** Converts in a child that runs in `workFolder`; settles once that child has ended. */
  const convert = async ({ maxChars, signal, ...page }: Omit<ExtractPageParams, "logger">, workFolder: string): Promise<HtmlExtraction | Stopped> => {
    const job: ExtractJob = { ...page, keepChars: maxChars + 1 };
    const { file, execArgv, env } = childFile();
    // This same Node binary, by its path; the "ipc" slot gives both sides `send` and `message`, as `fork` would.
    const child = spawn(process.execPath, [...execArgv, `--max-old-space-size=${String(heapMb)}`, file], {
      cwd: workFolder,
      env,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      serialization: "advanced",
    });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    onStart?.(child);
    const errorOutput = new ChildErrorOutput();
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => errorOutput.add(chunk));
    let stopTimer = (): void => {};
    let stopListening = (): void => {};
    try {
      return await new Promise<HtmlExtraction | Stopped>((resolve, reject) => {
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
        child.on("close", (code, endSignal) => resolve(errorOutput.ended(code, endSignal)));
      });
    } finally {
      stopTimer();
      stopListening();
      if (child.pid !== undefined) {
        child.kill("SIGKILL");
        await exited;
      }
    }
  };

  return async ({ logger, ...params }) => {
    params.signal.throwIfAborted();
    const plain = (stopped: Stopped): HtmlExtraction => ({ text: htmlToPlainText(params.html), extractor: "plain", ...stopped });
    let workFolder: string;
    try {
      workFolder = mkdtempSync(path.join(tmpRoot, "sponge-extract-"));
    } catch (error) {
      // Without a folder of its own the child would start in the gateway's: no child then.
      return plain({ skipped: "worker-failed", workerError: errorMessage(error) });
    }
    try {
      const outcome = await convert(params, workFolder);
      return "text" in outcome ? outcome : plain(outcome);
    } finally {
      removeWorkFolder(workFolder, logger);
    }
  };
}
