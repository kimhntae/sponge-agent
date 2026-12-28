/**
 * platform/process/kernel-pipe.ts
 *
 * A real kernel pipe for a child's stdout or stderr. Node's `"pipe"` stdio is a socket pair (libuv), and Linux
 * refuses to reopen a socket through `/proc/self/fd/N` — so a command that writes `echo x > /dev/stderr`,
 * `> /dev/stdout` or `> /dev/fd/2` fails with ENXIO. A FIFO is the one way to get a real pipe from Node without a
 * helper process: make it, open both ends, remove the name, pass the write end as the child's stdio.
 *
 * Used by the sandboxed one-off run (`platform/sandbox/spawn-sandboxed.ts`, T-1035) and by the CLI's local `!`
 * shell (`local-shell.ts`, T-1047). The rule both follow: the caller closes `writeFd` once the child has it —
 * until then the reader sees no EOF.
 */
import { execFileSync } from "node:child_process";
import { closeSync, constants as fsConstants, openSync, rmSync, unlinkSync } from "node:fs";
import { Socket } from "node:net";
import path from "node:path";
import { errorMessage } from "../../contracts/errors.js";
import { osCommandEnv } from "../config/os-command-env.js";

/** `mkfifo` is a single syscall; anything longer means something is wrong with the host. */
const MKFIFO_TIMEOUT_MS = 5_000;

/** Making the FIFO or opening its ends failed. Nothing is left open and no name is left behind. */
export class KernelPipeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KernelPipeError";
  }
}

/** One kernel pipe: the reader stays with the caller, the write end goes to the child. */
export type KernelPipe = { readonly reader: Socket; readonly writeFd: number };

/**
 * Makes a FIFO named `<name>.fifo` under `dir` with the `mkfifo` program, opens both ends and removes the name.
 * `mkfifo` is a path or a bare name; the program gets `PATH` for the latter and starts in `/`, hence the absolute FIFO path.
 */
export function makeKernelPipe(mkfifo: string, dir: string, name: string): KernelPipe {
  const fifo = path.resolve(dir, `${name}.fifo`);
  try {
    execFileSync(mkfifo, ["-m", "600", fifo], {
      cwd: "/",
      env: osCommandEnv(["PATH"]),
      stdio: "ignore",
      timeout: MKFIFO_TIMEOUT_MS,
    });
  } catch (error) {
    throw new KernelPipeError(`mkfifo failed: ${errorMessage(error)}`);
  }
  let readFd: number | null = null;
  let writeFd: number | null = null;
  try {
    // Reader first and non-blocking: a write-only open waits for a reader (or fails with ENXIO when non-blocking).
    readFd = openSync(fifo, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    writeFd = openSync(fifo, fsConstants.O_WRONLY);
    unlinkSync(fifo);
    return { reader: new Socket({ fd: readFd, readable: true, writable: false }), writeFd };
  } catch (error) {
    if (readFd !== null) closeSync(readFd);
    if (writeFd !== null) closeSync(writeFd);
    // `force`: the name is already gone when the failure came after `unlinkSync`.
    rmSync(fifo, { force: true });
    throw new KernelPipeError(errorMessage(error));
  }
}
