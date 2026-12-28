/**
 * Waiting for the CLI child of `sponge chat`. A child that cannot be started (out of file descriptors, no executable)
 * never emits `exit`: Node reports it in `error`, or `spawn` throws at once. Both end the same way — the lines the
 * screen would have drawn and one line with the reason on stderr, and exit code 1. `sponge/index.ts` injects the spawn.
 */
import type { ChildProcess } from "node:child_process";
import { constants } from "node:os";
import type { ChatConnectNotice } from "../../../contracts/channels/chat-connect-notices.js";
import { errorMessage } from "../../../contracts/errors.js";
import { createConnectNoticesFallback } from "../../cli/connect-notices.js";

export interface ChatCliDeps {
  /** The lines handed to the child. Written here only when there is no child to write them (T-1849). */
  readonly notices: readonly ChatConnectNotice[];
  readonly stderr: (text: string) => void;
  /** The one line that says the CLI could not be started, ending in a newline or not. */
  readonly text: (error: string) => string;
}

/** @returns The exit code of the child; 128 + signal number for one ended by a signal; 1 if it never started. */
export function runChatCli(start: () => ChildProcess, deps: ChatCliDeps): Promise<number> {
  return new Promise((resolve) => {
    let failed = false;
    const fail = (error: unknown): void => {
      if (failed) return;
      failed = true;
      createConnectNoticesFallback(deps.notices, deps.stderr).printIfNotDrawn();
      deps.stderr(`${deps.text(errorMessage(error)).trimEnd()}\n`);
      resolve(1);
    };
    try {
      const child = start();
      child.on("error", fail);
      // A CLI ended by a signal has no code; it must not read as a clean exit (the shell convention, 128 + number).
      child.on("exit", (code, signal) => resolve(code ?? (signal === null ? 1 : 128 + constants.signals[signal])));
    } catch (error) {
      fail(error);
    }
  });
}
