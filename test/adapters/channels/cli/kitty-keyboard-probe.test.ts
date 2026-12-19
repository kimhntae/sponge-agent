/**
 * T-1952 — the kitty keyboard probe runs before the Ink screen and hands keys typed during it back exactly once.
 * Ink 7's own "auto" detection read such keys twice (`qqzz` → `qqzzqqzz`); the renderer now gets the probe's answer
 * as "enabled"/"disabled" and never "auto".
 */
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("ink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ink")>();
  return {
    ...actual,
    render: vi.fn(() => ({ unmount: vi.fn(), rerender: vi.fn(), clear: vi.fn(), cleanup: vi.fn(), waitUntilExit: () => Promise.resolve() })),
  };
});

import { render } from "ink";
import { InkRenderer } from "../../../../src/adapters/channels/cli/ink-renderer.js";
import {
  KITTY_QUERY,
  probeKittyKeyboard,
  readProbeBytes,
} from "../../../../src/adapters/channels/cli/kitty-keyboard-probe.js";

const ESC = "\u001B";

class FakeStdin extends EventEmitter {
  isTTY = true;
  isRaw: boolean;
  readableFlowing: boolean | null;
  rawCalls: boolean[] = [];
  unshifted: Buffer[] = [];
  pauseCalls = 0;
  constructor(opts: { raw?: boolean; flowing?: boolean | null } = {}) {
    super();
    this.isRaw = opts.raw ?? false;
    this.readableFlowing = opts.flowing ?? null;
  }
  setRawMode(mode: boolean): this {
    this.rawCalls.push(mode);
    this.isRaw = mode;
    return this;
  }
  override on(event: string | symbol, listener: (...args: any[]) => void): this {
    // A 'data' listener sets a real Readable flowing.
    if (event === "data") this.readableFlowing = true;
    return super.on(event, listener);
  }
  pause(): this {
    this.pauseCalls++;
    this.readableFlowing = false;
    return this;
  }
  unshift(chunk: Uint8Array): void {
    this.unshifted.push(Buffer.from(chunk));
  }
  /** Bytes that arrived with no 'data' reader: a paused Readable keeps them for the next reader (Ink). */
  held: Buffer[] = [];
  type(text: string): void {
    if (this.listenerCount("data") === 0) this.held.push(Buffer.from(text));
    else this.emit("data", Buffer.from(text));
  }
}

class FakeStdout {
  isTTY = true;
  written: string[] = [];
  write(text: string): boolean {
    this.written.push(text);
    return true;
  }
}

function start(stdin: FakeStdin, stdout = new FakeStdout()) {
  let settled: boolean | undefined;
  const promise = probeKittyKeyboard({ stdin, stdout, timeoutMs: 200 }).then((v) => {
    settled = v;
    return v;
  });
  return { promise, stdout, settled: () => settled };
}

const unshiftedText = (stdin: FakeStdin): string => Buffer.concat(stdin.unshifted).toString();

afterEach(() => {
  vi.useRealTimers();
});

describe("T-1952 probeKittyKeyboard — keys typed during the probe come back once", () => {
  it("K1 T-1952 no reply: typed keys are handed back in one unshift, byte for byte, and the answer is false", async () => {
    vi.useFakeTimers();
    const stdin = new FakeStdin();
    const run = start(stdin);
    stdin.type("qqzz");
    await vi.advanceTimersByTimeAsync(200);
    await expect(run.promise).resolves.toBe(false);
    expect(stdin.unshifted).toHaveLength(1);
    expect(stdin.unshifted[0]).toEqual(Buffer.from("qqzz"));
  });

  it("K2 T-1952 keys before and after the reply: true, the keys reach the next reader once without the reply", async () => {
    const stdin = new FakeStdin();
    const run = start(stdin);
    stdin.type("qq");
    stdin.type(`${ESC}[?0u`);
    await expect(run.promise).resolves.toBe(true);
    // The probe stops listening at the reply; keys after it wait in the paused stream for Ink.
    stdin.type("zz");
    expect(Buffer.concat([...stdin.unshifted, ...stdin.held]).toString()).toBe("qqzz");
    expect(stdin.unshifted).toHaveLength(1);
  });

  it("K2b T-1952 keys and the reply in one chunk: every key comes back once", async () => {
    const stdin = new FakeStdin();
    const run = start(stdin);
    stdin.type(`qq${ESC}[?1uzz`);
    await expect(run.promise).resolves.toBe(true);
    expect(unshiftedText(stdin)).toBe("qqzz");
    expect(stdin.unshifted).toHaveLength(1);
  });

  it("K3 T-1952 the probe's own listener is gone afterwards — one reader is left", async () => {
    const stdin = new FakeStdin();
    const before = { data: stdin.listenerCount("data"), readable: stdin.listenerCount("readable") };
    const run = start(stdin);
    expect(stdin.listenerCount("data")).toBe(before.data + 1);
    stdin.type(`${ESC}[?0u`);
    await run.promise;
    expect(stdin.listenerCount("data")).toBe(before.data);
    expect(stdin.listenerCount("readable")).toBe(before.readable);
  });

  it("K4 T-1952 reply only: nothing is unshifted", async () => {
    const stdin = new FakeStdin();
    const run = start(stdin);
    stdin.type(`${ESC}[?0u`);
    await expect(run.promise).resolves.toBe(true);
    expect(stdin.unshifted).toHaveLength(0);
  });
});

describe("T-1952 probeKittyKeyboard — the reply never reaches the input", () => {
  it("K5 T-1952 a multi-digit reply counts as supported and leaves nothing behind", async () => {
    const stdin = new FakeStdin();
    const run = start(stdin);
    stdin.type(`${ESC}[?31u`);
    await expect(run.promise).resolves.toBe(true);
    expect(stdin.unshifted).toHaveLength(0);
  });

  it("K6 T-1952 a reply split over two chunks is recognised and does not leak", async () => {
    const stdin = new FakeStdin();
    const run = start(stdin);
    stdin.type(`${ESC}[?3`);
    expect(run.settled()).toBeUndefined();
    stdin.type("1u");
    await expect(run.promise).resolves.toBe(true);
    expect(stdin.unshifted).toHaveLength(0);
  });

  it("K7 T-1952 keys around the reply come back; look-alike sequences are keys, not replies", async () => {
    expect(readProbeBytes([...Buffer.from(`a${ESC}[?0ub`)])).toEqual({ supported: true, typed: [...Buffer.from("ab")] });
    // `ESC [ ? u` without digits is the query itself, never a reply; an arrow key is a key.
    expect(readProbeBytes([...Buffer.from(`${ESC}[?u`)])).toEqual({ supported: false, typed: [...Buffer.from(`${ESC}[?u`)] });
    expect(readProbeBytes([...Buffer.from(`${ESC}[A`)])).toEqual({ supported: false, typed: [...Buffer.from(`${ESC}[A`)] });

    vi.useFakeTimers();
    const stdin = new FakeStdin();
    const run = start(stdin);
    stdin.type(`${ESC}[A`);
    await vi.advanceTimersByTimeAsync(200);
    await expect(run.promise).resolves.toBe(false);
    expect(unshiftedText(stdin)).toBe(`${ESC}[A`);
  });
});

describe("T-1952 probeKittyKeyboard — not a terminal: nothing is asked", () => {
  it("K8 T-1952 stdin not a TTY: false at once, no raw mode, nothing written", async () => {
    vi.useFakeTimers();
    const stdin = new FakeStdin();
    stdin.isTTY = false;
    const stdout = new FakeStdout();
    const run = start(stdin, stdout);
    await vi.advanceTimersByTimeAsync(0);
    expect(run.settled()).toBe(false);
    expect(stdin.rawCalls).toEqual([]);
    expect(stdout.written).toEqual([]);
  });

  it("K9 T-1952 stdout not a TTY: same", async () => {
    vi.useFakeTimers();
    const stdin = new FakeStdin();
    const stdout = new FakeStdout();
    stdout.isTTY = false;
    const run = start(stdin, stdout);
    await vi.advanceTimersByTimeAsync(0);
    expect(run.settled()).toBe(false);
    expect(stdin.rawCalls).toEqual([]);
    expect(stdout.written).toEqual([]);
  });
});

describe("T-1952 probeKittyKeyboard — the terminal is left as it was found", () => {
  it("K10 T-1952 raw mode on for the probe and back off after; the stream stops flowing again", async () => {
    const stdin = new FakeStdin();
    const run = start(stdin);
    expect(run.stdout.written).toEqual([KITTY_QUERY]);
    expect(stdin.isRaw).toBe(true);
    stdin.type(`${ESC}[?0u`);
    await run.promise;
    expect(stdin.rawCalls).toEqual([true, false]);
    expect(stdin.isRaw).toBe(false);
    expect(stdin.readableFlowing).not.toBe(true);
  });

  it("K10b T-1952 a stream that was already flowing is not paused", async () => {
    const stdin = new FakeStdin({ flowing: true });
    const run = start(stdin);
    stdin.type(`${ESC}[?0u`);
    await run.promise;
    expect(stdin.pauseCalls).toBe(0);
  });

  it("K11 T-1952 a stdin already raw stays raw", async () => {
    const stdin = new FakeStdin({ raw: true });
    const run = start(stdin);
    stdin.type(`${ESC}[?0u`);
    await run.promise;
    expect(stdin.rawCalls).toEqual([]);
    expect(stdin.isRaw).toBe(true);
  });

  it("K15 T-1952 a silent terminal is waited for 200ms and no longer", async () => {
    vi.useFakeTimers();
    const stdin = new FakeStdin();
    const run = start(stdin);
    await vi.advanceTimersByTimeAsync(199);
    expect(run.settled()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(run.settled()).toBe(false);
    expect(stdin.isRaw).toBe(false);
  });
});

describe("T-1952 InkRenderer — the probe's answer goes to Ink, never \"auto\"", () => {
  const noop = (): void => {};
  const base = { onInput: vi.fn(), onPermissionRespond: noop, onFetchModels: noop, onSetModel: noop, onAbort: noop, onShellCommand: noop, onExit: noop, locale: "ko" as const };
  const lastOptions = (): unknown => vi.mocked(render).mock.calls.at(-1)?.[1];

  it.each([
    [true, "enabled"],
    [false, "disabled"],
    [undefined, "disabled"],
  ] as const)("K12 T-1952 kittyKeyboard %s → mode %s", (kittyKeyboard, mode) => {
    new InkRenderer({ ...base, ...(kittyKeyboard === undefined ? {} : { kittyKeyboard }) });
    expect(lastOptions()).toEqual({ kittyKeyboard: { mode } });
  });
});
