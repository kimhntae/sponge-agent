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
 */
import type { ChildProcess } from "node:child_process";
import stripAnsi from "strip-ansi";
import type { KernelSandbox } from "../../../contracts/security/sandbox.js";
import { spawnSandboxed, whenClosed } from "../../../platform/sandbox/spawn-sandboxed.js";
import { normalizeSandboxSpec, realpathOrSelf } from "../../../platform/sandbox/normalize.js";
import { zoneRootsNotGranted } from "../../../core/security/sandbox-defaults.js";
import { childProcessEnv } from "../../../platform/config/env.js";
import { realTimeTimer, type AwakeTimer } from "../../../platform/clock/wake-signal.js";
import type { BashOutput } from "./types.js";
import { MAX_OUTPUT_BYTES, truncationMarker, utf8CutPoint } from "./shared.js";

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
    let child: ChildProcess | null = null;
    let killed = false;
    const kill = (): void => {
      killed = true;
      child?.kill("SIGKILL");
    };
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      cancelTimer();
      options.signal.removeEventListener("abort", kill);
      fn();
    };
    const cancelTimer = (options.awakeTimer ?? realTimeTimer).awakeTimeout(options.timeoutMs, kill);
    options.signal.addEventListener("abort", kill, { once: true });

    spawned.process.started.then(
      (started) => {
        if (!started.ok) {
          finish(() => reject(started.error));
          return;
        }
        child = started.child;
        if (killed) child.kill("SIGKILL");
        const maxBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
        const stdout = cappedOutput(maxBytes);
        const stderr = cappedOutput(maxBytes);
        const { stdout: outStream, stderr: errStream } = started.output;
        outStream?.on("data", (chunk: Buffer) => stdout.push(chunk));
        errStream?.on("data", (chunk: Buffer) => stderr.push(chunk));
        // Pipe readers are not part of the child's `close`, so the result also waits for them to drain.
        for (const stream of [outStream, errStream]) stream?.on("error", (error) => finish(() => reject(error)));
        child.on("error", (error) => finish(() => reject(error)));
        child.on("close", (code, killedBy) => {
          void Promise.all([whenClosed(outStream), whenClosed(errStream)]).then(() =>
            finish(() => {
              if (options.signal.aborted) {
                reject(new DOMException("bash execution aborted", "AbortError"));
                return;
              }
              resolve({
                stdout: stripAnsi(stdout.text()),
                stderr:
                  stripAnsi(stderr.text()) + (killedBy === "SIGKILL" ? "\n[timeout — the command exceeded the time limit]" : ""),
                exitCode: code ?? 1,
                cwd: options.cwd,
              });
            }),
          );
        });
      },
      (error: unknown) => {
        // `started` never rejects by contract; this only keeps a broken promise from going unhandled.
        finish(() => reject(error instanceof Error ? error : new Error(String(error))));
      },
    );
  });
}
