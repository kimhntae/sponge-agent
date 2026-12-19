/**
 * Asks the terminal once, before the Ink screen exists, whether it speaks the kitty keyboard protocol.
 *
 * Why not Ink's own `kittyKeyboard: { mode: "auto" }`: Ink 7 detects support by listening to stdin `'data'` for 200ms,
 * collecting every byte, and `unshift`ing back what was not the reply. During those 200ms Ink's App is already
 * reading the same bytes through its `'readable'` listener, so anything that arrives in that window reaches
 * `useInput` twice. Keys typed before the screen appears always arrive in that window (they are released the moment
 * raw mode turns on), which is how `qqzz` typed at startup became `qqzzqqzz` (T-1952). Ink 8 moved the detection into
 * its input pipeline; once the CLI is on Ink 8 this module can go and the renderer can return to `"auto"`.
 *
 * Here the probe runs while nothing else reads stdin, so the bytes it receives have exactly one owner: it strips the
 * replies and hands the rest back with a single `unshift`, which Ink's `'readable'` listener then reads once.
 * The terminal is left as it was found (raw mode, paused stream), so a process that ends before Ink starts does not
 * leave the terminal raw.
 */

/** The stdin surface the probe uses — `process.stdin` in production, a fake in tests. */
export type ProbeInput = {
  readonly isTTY?: boolean;
  readonly isRaw?: boolean;
  setRawMode(mode: boolean): unknown;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  removeListener(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  /** `true` only when something set the stream flowing; `null` (never read) and `false` (paused) mean nothing flows. */
  readonly readableFlowing: boolean | null;
  pause(): unknown;
  unshift(chunk: Uint8Array): void;
};

/** The stdout surface the probe uses. */
export type ProbeOutput = {
  readonly isTTY?: boolean;
  write(text: string): unknown;
};

export type KittyKeyboardProbeDeps = {
  stdin: ProbeInput;
  stdout: ProbeOutput;
  /** How long an unsupported (silent) terminal is waited for. */
  timeoutMs: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

/** `CSI ? u` — asks for the current kitty keyboard flags; a supporting terminal answers `CSI ? <flags> u`. */
export const KITTY_QUERY = "\u001B[?u";

const ESC = 0x1b;
const OPEN_BRACKET = 0x5b;
const QUESTION = 0x3f;
const LETTER_U = 0x75;
const isDigit = (byte: number): boolean => byte >= 0x30 && byte <= 0x39;

type ReplyMatch = { state: "complete"; end: number } | { state: "partial" } | undefined;

/** Whether a reply `ESC [ ? <digits> u` starts at `start`: complete (with its last index), cut off at the end, or not. */
function matchReply(bytes: readonly number[], start: number): ReplyMatch {
  for (const [offset, expected] of [ESC, OPEN_BRACKET, QUESTION].entries()) {
    const index = start + offset;
    if (index >= bytes.length) return { state: "partial" };
    if (bytes[index] !== expected) return undefined;
  }
  let index = start + 3;
  while (index < bytes.length && isDigit(bytes[index]!)) index++;
  if (index === bytes.length) return { state: "partial" };
  if (index === start + 3) return undefined;
  return bytes[index] === LETTER_U ? { state: "complete", end: index } : undefined;
}

export type ProbeReading = {
  /** A complete reply was seen. */
  supported: boolean;
  /** The bytes that were not a reply, in arrival order. */
  typed: number[];
};

/**
 * Splits what the probe received into the reply and the user's keys. A reply cut off at the very end is dropped:
 * it is the terminal still answering, never something typed.
 */
export function readProbeBytes(bytes: readonly number[]): ProbeReading {
  const typed: number[] = [];
  let supported = false;
  let index = 0;
  while (index < bytes.length) {
    const match = bytes[index] === ESC ? matchReply(bytes, index) : undefined;
    if (match?.state === "complete") {
      supported = true;
      index = match.end + 1;
      continue;
    }
    if (match?.state === "partial") break;
    typed.push(bytes[index]!);
    index++;
  }
  return { supported, typed };
}

/** Resolves `true` when the terminal answered the kitty query, `false` when it stayed silent or is not a terminal. */
export function probeKittyKeyboard(deps: KittyKeyboardProbeDeps): Promise<boolean> {
  const { stdin, stdout } = deps;
  if (!stdin.isTTY || !stdout.isTTY) return Promise.resolve(false);
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const wasRaw = stdin.isRaw === true;
  const wasFlowing = stdin.readableFlowing === true;

  return new Promise((resolve) => {
    const received: number[] = [];
    let timer: unknown;
    let settled = false;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimer(timer);
      stdin.removeListener("data", onData);
      // The 'data' listener set the stream flowing, and removing it does not stop the flow: without a pause the bytes
      // that arrive before Ink attaches would be read with no one listening, and lost.
      if (!wasFlowing) stdin.pause();
      if (!wasRaw) stdin.setRawMode(false);
      const reading = readProbeBytes(received);
      if (reading.typed.length > 0) stdin.unshift(Uint8Array.from(reading.typed));
      resolve(reading.supported);
    };

    const onData = (chunk: Buffer | string): void => {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      for (const byte of bytes) received.push(byte);
      if (readProbeBytes(received).supported) finish();
    };

    // Raw mode first: in cooked mode the terminal holds the reply (and any typed keys) until a newline.
    if (!wasRaw) stdin.setRawMode(true);
    stdin.on("data", onData);
    timer = setTimer(finish, deps.timeoutMs);
    stdout.write(KITTY_QUERY);
  });
}
