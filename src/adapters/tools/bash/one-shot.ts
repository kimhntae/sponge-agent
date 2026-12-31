/**
 * adapters/tools/bash/one-shot.ts
 *
 * Runs a bash command approved "once" as a standalone process, under a kernel profile widened for
 * that command only (project-fs-boundary Phase B D-B7).
 *
 * Widening the persistent shell's profile would leak that permission into the next command
 * (spec PM-08 "valid for that one access only"), so that one command runs separately via
 * `platform/sandbox/spawn-sandboxed.ts` (Seatbelt or bubblewrap) as `/bin/bash -c <command>` under the extended
 * boundary. The cwd is the persistent shell's cwd.
 * ⚠️ The persistent shell's environment variables and shell functions are not available to this
 * command — the approval window and the result text say so.
 *
 * **The end** (spec PM-08, PM-34): however the command ends, everything it started is ended and seen gone before the
 * result is given (`SandboxedProcess.endAllAndConfirm`, once per run). What stayed would keep the widened writes, and no
 * shell is left whose closing would end it (T-2386). When the end was not seen, the result says so.
 * - By itself: the result first waits for every process that holds the output, so a background job's output is not cut
 *   off. One whose output was redirected elsewhere holds nothing, and is ended once the output closes.
 * - At the time limit or an abort: at once, and then the output gets `OUTPUT_CLOSE_WAIT_MS` to close. Ending only `bash`
 *   left its children holding the output, and the result came when the last of them ended by itself — or never (T-2052).
 * - At an error reading the output, or of the process itself: at once, and then the run rejects with that error (T-2416).
 *   What was read is not given as a result, since it may be cut, so there is no wait for the output to close.
 * A process that got away on purpose (a daemon) is reported only if it still holds the output after that wait; one whose
 * output was redirected elsewhere is not reported — nothing ties it to the command any more.
 */
import stripAnsi from "strip-ansi";
import type { KernelSandbox } from "../../../contracts/security/sandbox.js";
import { spawnSandboxed, whenClosed } from "../../../platform/sandbox/spawn-sandboxed.js";
import { normalizeSandboxSpec, realpathOrSelf } from "../../../platform/sandbox/normalize.js";
import { zoneRootsNotGranted } from "../../../core/security/sandbox-defaults.js";
import { childProcessEnv } from "../../../platform/config/env.js";
import { realTimeTimer, type AwakeTimer } from "../../../platform/clock/wake-signal.js";
import type { BashOutput } from "./types.js";
import { MAX_OUTPUT_BYTES, STOP_UNCONFIRMED_MARK, StopUnconfirmedError, truncationMarker, utf8CutPoint } from "./shared.js";

/** After everything was signalled, how long to wait to see it gone — the same second the persistent shell gives. */
const END_CONFIRM_MS = 1_000;
/** After everything was ended, how long the output may stay open before the result comes without it closing. */
const OUTPUT_CLOSE_WAIT_MS = 1_000;

const TIMEOUT_MARK = "\n[timeout — the command exceeded the time limit]";
const UNCONFIRMED_MARK = `\n${STOP_UNCONFIRMED_MARK}`;
const LEFT_BEHIND_MARK = "\n[a process started by this command left its process group and may still be running]";

/**
 * Collects one stream of the one-shot process. Only the first `maxBytes` are held in memory; the rest is
 * counted, not kept. `text()` decodes what was kept and, when bytes were dropped, ends it with
 * `truncationMarker` (the count includes any partial character backed off at the cut). Chunks are joined
 * as bytes before decoding, so a character split across chunks or across the cut never turns into U+FFFD.
 * Only the head is kept (no head…tail like the persistent shell): keeping the tail would need the whole
 * output or a ring buffer in memory.
 */
export function cappedOutput(maxBytes: number): { push(chunk: Buffer): void; text(): string } {
  const kept: Buffer[] = [];
  let keptBytes = 0;
  let totalBytes = 0;
  return {
    push(chunk) {
      totalBytes += chunk.length;
      const room = maxBytes - keptBytes;
      if (room <= 0) return;
      // Copy the slice so the dropped remainder of a large chunk is not kept alive through it.
      const part = chunk.length <= room ? chunk : Buffer.from(chunk.subarray(0, room));
      kept.push(part);
      keptBytes += part.length;
    },
    text() {
      const bytes = Buffer.concat(kept, keptBytes);
      if (totalBytes <= maxBytes) return bytes.toString("utf8");
      const end = utf8CutPoint(bytes);
      return bytes.subarray(0, end).toString("utf8") + truncationMarker(totalBytes - end);
    },
  };
}

/**
 * Returns an extended profile that adds only the "once" paths to the current boundary's write list.
 * The deny axis is unchanged (the narrower side wins). The one exception is `denyUnlinkPaths`: a temporary zone
 * root covered by a "once" path loses its removal block for this command (see below).
 */
export function extendKernelForOnce(kernel: KernelSandbox, writePaths: readonly string[]): KernelSandbox {
  const spec = normalizeSandboxSpec({
    ...kernel.spec,
    writePaths: [...kernel.spec.writePaths, ...writePaths],
  });
  // A zone root approved "once" (`rm -rf "$TMPDIR"` through the window) may be removed by this command only
  // (T-077, spec PM-07). Compared as realpaths, the shape both lists are kept in.
  const approved = writePaths.map(realpathOrSelf);
  return { ...kernel, spec: { ...spec, denyUnlinkPaths: zoneRootsNotGranted(spec.denyUnlinkPaths, approved) } };
}

export function runOneShot(
  kernel: KernelSandbox,
  command: string,
  options: {
    cwd: string;
    timeoutMs: number;
    signal: AbortSignal;
    env?: NodeJS.ProcessEnv;
    /** Bytes kept per stream; default `MAX_OUTPUT_BYTES`. Same knob name as the persistent shell's. */
    maxOutputBytes?: number;
    /** Counts the time limit in awake time (T-1278); defaults to wall time. */
    awakeTimer?: AwakeTimer;
  },
): Promise<BashOutput> {
  return new Promise<BashOutput>((resolve, reject) => {
    if (options.signal.aborted) {
      reject(new DOMException("bash execution aborted", "AbortError"));
      return;
    }
    const spawned = spawnSandboxed(kernel, ["/bin/bash", "-c", command], {
      cwd: options.cwd,
      // Same contract as the persistent shell: `options.env` is the whole environment; without it,
      // this process's env minus sponge's secrets.
      env: { ...(options.env ?? childProcessEnv()), GIT_EDITOR: "true" },
      stdin: "ignore",
      // Real pipes, not sockets: the command may write to `/dev/stderr`, which a socket cannot be reopened as (T-1035).
      outputKind: "pipe",
      ownProcessGroup: true,
      // The start limit counts awake time too, like the command's own limit below (T-1639).
      ...(options.awakeTimer ? { timer: options.awakeTimer } : {}),
    });
    if (!spawned.ok) {
      // The boundary cannot be expressed (bubblewrap: bypass, a missing instruction file) — nothing ran.
      reject(spawned.error);
      return;
    }
    // The time limit and the abort cover the start too (bubblewrap wires the network before the command runs).
    let settled = false;
    let timedOut = false;
    /** The first error of the process or its output. While its end is awaited, a close must not turn it into a result. */
    let failure: Error | undefined;
    /** True once the command exited and its output closed: a limit or an error from here on changes nothing. */
    let outputClosed = false;
    /** The one end of this command, shared by every way out. True when all of it was seen gone. */
    let ending: Promise<boolean> | undefined;
    let closeWait: ReturnType<typeof setTimeout> | undefined;
    /** Gives the result without waiting for the output to close. Set once the command runs. */
    let giveUpOnOutput: ((confirmed: boolean) => void) | undefined;
    const endAll = (): Promise<boolean> => {
      // It never rejects by contract; if it did, the result must still come, and nobody saw the end.
      ending ??= spawned.process.endAllAndConfirm(END_CONFIRM_MS).then(
        (confirmed) => confirmed,
        () => false,
      );
      return ending;
    };
    /** The time limit or an abort. */
    const cutShort = (): void => {
      if (ending !== undefined) return;
      void endAll().then((confirmed) => {
        if (!settled && !outputClosed) closeWait = setTimeout(() => giveUpOnOutput?.(confirmed), OUTPUT_CLOSE_WAIT_MS);
      });
    };
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      cancelTimer();
      clearTimeout(closeWait);
      options.signal.removeEventListener("abort", cutShort);
      fn();
    };
    const cancelTimer = (options.awakeTimer ?? realTimeTimer).awakeTimeout(options.timeoutMs, () => {
      if (outputClosed) return;
      timedOut = true;
      cutShort();
    });
    options.signal.addEventListener("abort", cutShort, { once: true });

    spawned.process.started.then(
      (started) => {
        if (!started.ok) {
          finish(() => reject(started.error));
          return;
        }
        const { child } = started;
        const maxBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
        const stdout = cappedOutput(maxBytes);
        const stderr = cappedOutput(maxBytes);
        const { stdout: outStream, stderr: errStream } = started.output;
        outStream?.on("data", (chunk: Buffer) => stdout.push(chunk));
        errStream?.on("data", (chunk: Buffer) => stderr.push(chunk));
        /** `confirmed`: everything was seen gone. `outputHeld`: something still holds the output, so it got away. */
        const finishWithResult = (
          code: number | null,
          killedBy: NodeJS.Signals | null,
          { confirmed, outputHeld }: { confirmed: boolean; outputHeld: boolean },
        ): void =>
          finish(() => {
            const reason = options.signal.aborted ? new DOMException("bash execution aborted", "AbortError") : failure;
            if (reason !== undefined) {
              reject(confirmed ? reason : new StopUnconfirmedError(reason));
              return;
            }
            resolve({
              stdout: stripAnsi(stdout.text()),
              stderr:
                stripAnsi(stderr.text()) +
                (timedOut || killedBy === "SIGKILL" ? TIMEOUT_MARK : "") +
                (outputHeld ? LEFT_BEHIND_MARK : confirmed ? "" : UNCONFIRMED_MARK),
              // The command's own code: it may have ended well and left only a background job to the limit.
              exitCode: code ?? 1,
              cwd: options.cwd,
            });
          });
        const fail = (error: Error): void => {
          if (outputClosed || failure !== undefined) return;
          failure = error;
          void endAll().then((confirmed) => giveUpOnOutput?.(confirmed));
        };
        for (const stream of [outStream, errStream]) stream?.on("error", fail);
        child.on("error", fail);
        let exit: { code: number | null; signal: NodeJS.Signals | null } = { code: null, signal: null };
        child.on("exit", (code, signal) => {
          exit = { code, signal };
        });
        child.on("close", (code, killedBy) => {
          // Pipe readers are not part of the child's `close`, so the result also waits for them to drain.
          void Promise.all([whenClosed(outStream), whenClosed(errStream)]).then(async () => {
            outputClosed = true;
            finishWithResult(code, killedBy, { confirmed: await endAll(), outputHeld: false });
          });
        });
        giveUpOnOutput = (confirmed) => {
          finishWithResult(exit.code, exit.signal, { confirmed, outputHeld: true });
          outStream?.destroy();
          errStream?.destroy();
        };
      },
      (error: unknown) => {
        // `started` never rejects by contract; this only keeps a broken promise from going unhandled.
        finish(() => reject(error instanceof Error ? error : new Error(String(error))));
      },
    );
  });
}
