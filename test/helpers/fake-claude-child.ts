import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";

/**
 * A fake `claude` child for a mocked `spawn`: each write to stdin answers with the next entry of `turns` (one turn's
 * stdout lines). It exits with `exitCode` once its input ended or it was killed.
 */
export function fakeClaudeChild(turns: string[][], exitCode = 1): ChildProcess {
  const child = new EventEmitter();
  const stdout = new EventEmitter();
  let closed = false;
  const close = (code: number | null): void => {
    if (closed) return;
    closed = true;
    child.emit("close", code);
  };
  const stdin = Object.assign(new EventEmitter(), {
    write: () => {
      const lines = turns.shift() ?? [];
      setImmediate(() => {
        if (!closed) for (const line of lines) stdout.emit("data", Buffer.from(`${line}\n`, "utf8"));
      });
      return true;
    },
    end: () => void setImmediate(() => setImmediate(() => close(exitCode))),
  });
  const kill = (): boolean => {
    setImmediate(() => close(null));
    return true;
  };
  return Object.assign(child, { stdout, stderr: new EventEmitter(), stdin, pid: 7, kill }) as unknown as ChildProcess;
}
