/**
 * T-1954 — Ink 8 types `useStdout().stdout` as a plain writable; `useTerminalStdout` hands back the very same stream
 * with the terminal fields optional, so a stream without them falls back to the callers' defaults instead of throwing.
 */
import React from "react";
import { PassThrough } from "node:stream";
import { render as inkRender } from "ink";
import { afterEach, describe, expect, it } from "vitest";
import {
  useTerminalStdout,
  type TerminalStdout,
} from "../../../../../src/adapters/channels/cli/components/use-terminal-stdout.js";

type Seen = { stream?: TerminalStdout };
const unmounts: Array<() => void> = [];

afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount();
});

function Probe({ seen }: { seen: Seen }): null {
  seen.stream = useTerminalStdout();
  return null;
}

function renderWith(stdout: NodeJS.WritableStream): Seen {
  const seen: Seen = {};
  const stdin = Object.assign(new PassThrough(), { isTTY: false, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const instance = inkRender(React.createElement(Probe, { seen }), {
    stdout: stdout as never,
    stdin: stdin as never,
    exitOnCtrlC: false,
    patchConsole: false,
    debug: true,
  });
  unmounts.push(() => instance.unmount());
  return seen;
}

describe("T-1954 useTerminalStdout", () => {
  it("T4-a returns the stream Ink draws on, the same object, with its size", () => {
    const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true });
    const seen = renderWith(stdout);
    expect(seen.stream).toBe(stdout);
    expect(seen.stream?.columns).toBe(100);
    expect(seen.stream?.rows).toBe(30);
  });

  it("T4-b a stream without terminal fields is returned as is — the fields are undefined, nothing throws", () => {
    const stdout = new PassThrough();
    const seen = renderWith(stdout);
    expect(seen.stream).toBe(stdout);
    expect(seen.stream?.columns).toBeUndefined();
    expect(seen.stream?.rows).toBeUndefined();
    expect(seen.stream?.isTTY).toBeUndefined();
  });
});
