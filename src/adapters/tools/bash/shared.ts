/**
 * Shared helpers for bash tool registries (non-persistent and persistent).
 * Helpers used by persistent-registry.ts.
 */

/** Put after a stop's text when the processes of the shell were signalled but not seen gone (spec PM-34). */
export const STOP_UNCONFIRMED_MARK =
  "[a process started in this shell could not be confirmed ended and may still be running]";

/**
 * A command was cut short (`stopped` says why: the abort or the time limit), but what the shell had started was not
 * seen gone within the wait. A type of its own, so the tool can say so without reading an error message.
 */
export class StopUnconfirmedError extends Error {
  readonly stopped: Error;
  constructor(stopped: Error) {
    super(`${stopped.message} ${STOP_UNCONFIRMED_MARK}`, { cause: stopped });
    this.name = "StopUnconfirmedError";
    this.stopped = stopped;
  }
}

export function formatOutput(
  stdout: string,
  stderr: string,
  exitCode: number,
  cwd: string,
): string {
  return [
    "stdout:",
    stdout || "(none)",
    "",
    "stderr:",
    stderr || "(none)",
    "",
    `exit code: ${exitCode}`,
    `cwd: ${cwd}`,
  ].join("\n");
}

/**
 * Bytes of output kept per stream (stdout, stderr) by both the persistent shell and the one-shot run.
 * Past this, the rest is cut and `truncationMarker` says how much, so the model knows output is missing.
 */
export const MAX_OUTPUT_BYTES = 1_000_000;

/** The line put where output was cut — the same wording for the persistent shell and the one-shot run. */
export function truncationMarker(droppedBytes: number): string {
  return `\n…[truncated ${droppedBytes} bytes]…\n`;
}

/** The largest length <= `bytes.length` that does not end inside a UTF-8 multi-byte character. */
export function utf8CutPoint(bytes: Buffer): number {
  const end = bytes.length;
  let lead = end - 1;
  // Step back over continuation bytes (10xxxxxx) to the lead byte of the last character; at most 3.
  while (lead >= 0 && end - lead <= 3 && (bytes.readUInt8(lead) & 0xc0) === 0x80) lead -= 1;
  if (lead < 0) return end;
  const first = bytes.readUInt8(lead);
  const width = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
  return lead + width > end ? lead : end;
}

/**
 * Keeps the first and last ~`maxBytes / 2` bytes of `s` when it is over `maxBytes` UTF-8 bytes, with
 * `truncationMarker` between. Both cuts land on character boundaries, and the marker's count is the
 * bytes actually dropped (including any partial character backed off at either cut).
 */
export function truncateHeadTail(s: string, maxBytes: number): string {
  const bytes = Buffer.from(s, "utf8");
  if (bytes.length <= maxBytes) return s;
  const half = Math.floor(maxBytes / 2);
  const headEnd = utf8CutPoint(bytes.subarray(0, half));
  let tailStart = bytes.length - half;
  // Skip continuation bytes so the tail starts at a character's lead byte.
  while (tailStart < bytes.length && (bytes.readUInt8(tailStart) & 0xc0) === 0x80) tailStart += 1;
  const head = bytes.subarray(0, headEnd).toString("utf8");
  const tail = bytes.subarray(tailStart).toString("utf8");
  return `${head}${truncationMarker(tailStart - headEnd)}${tail}`;
}
