/**
 * platform/browser/fleet-node.ts
 *
 * The node implementations of the fleet's ports (`fleet.ts`): launching Chrome, waiting for its control
 * endpoint, the pid file, process checks and the real clock. The assembly builds the fleet with these.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import { isRecord } from "../../contracts/parse.js";
import { parseChromeVersion } from "../../contracts/browser/cdp-results.js";
import { childProcessEnv } from "../config/env.js";
import { isProcessAlive, readProcessCommand } from "../gateway/control.js";
import { hasErrorCode } from "../../contracts/errors.js";
import { CHROME_PORT_QUESTION_MS } from "../../core/browser/chrome-start.js";
import { writeFileAtomic } from "../fs/atomic.js";
import { awakeTimeoutSignal, realTimeTimer, type AwakeTimer } from "../clock/wake-signal.js";
import {
  ChromeNotListeningError,
  type BrowserClock,
  type ChromePidFiles,
  type ChromePidRecord,
  type ChromeProcess,
  type ProcessCheck,
} from "./fleet.js";

const DISCOVER_REQUEST_TIMEOUT_MS = 2_000;
const DISCOVER_POLL_MS = 150;

export const realBrowserClock: BrowserClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    // A pending idle close must not keep the gateway process alive on shutdown.
    handle.unref();
    return () => clearTimeout(handle);
  },
};

/**
 * Chrome handles web pages, so it does not get sponge's keys. That also keeps a Chromium build from taking the user's
 * `GOOGLE_API_KEY` for its own. It starts in `/`, so a relative path in `args` would not mean what the caller meant.
 */
export function launchChrome(chromePath: string, args: readonly string[]): ChromeProcess {
  const child = spawn(chromePath, [...args], { cwd: "/", env: childProcessEnv(), stdio: "ignore" });
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    // A spawn error (binary gone) ends the process too; the discovery below then fails.
    child.once("error", () => resolve());
  });
  return {
    pid: child.pid ?? -1,
    exited,
    kill: () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    },
  };
}

/**
 * Polls `http://127.0.0.1:<port>/json/version` until Chrome answers with its browser WebSocket address. The
 * address must point back at the same loopback port: anything else is not the Chrome just launched.
 *
 * Both limits — each request's and the whole wait's — count awake time (`AwakeTimer`, T-1639): waiting for a
 * freshly launched Chrome is machine work, not someone waiting, so a discovery started just before the Mac
 * slept must not fail the instant it wakes. Moving only the per-request limit would not be enough: a
 * wall-clock deadline would still have passed on wake.
 *
 * It knows only the port. Running out of time is a `ChromeNotListeningError`, and the fleet, which holds the process,
 * decides whether to ask again (T-2189).
 */
export async function discoverChrome(
  port: number,
  options: { readonly timeoutMs?: number; readonly timer?: AwakeTimer } = {},
): Promise<string> {
  const timer = options.timer ?? realTimeTimer;
  let expired = false;
  const cancelDeadline = timer.awakeTimeout(options.timeoutMs ?? CHROME_PORT_QUESTION_MS, () => {
    expired = true;
  });
  const origin = `http://127.0.0.1:${String(port)}`;
  try {
    for (;;) {
      const request = awakeTimeoutSignal(timer, DISCOVER_REQUEST_TIMEOUT_MS, "control endpoint request timed out");
      try {
        const response = await fetch(`${origin}/json/version`, { signal: request.signal });
        if (response.ok) {
          const parsed = parseChromeVersion(await response.json());
          if (parsed.ok) {
            const url = parsed.value.webSocketDebuggerUrl;
            if (!url.startsWith(`ws://127.0.0.1:${String(port)}/`)) throw new Error("control endpoint points elsewhere");
            return url;
          }
        }
      } catch (error) {
        if (error instanceof Error && error.message === "control endpoint points elsewhere") throw error;
        // Not listening yet: poll again until the deadline.
      } finally {
        request.cancel();
      }
      if (expired) throw new ChromeNotListeningError(port);
      await new Promise((resolve) => setTimeout(resolve, DISCOVER_POLL_MS));
    }
  } finally {
    cancelDeadline();
  }
}

export const nodeChromePidFiles: ChromePidFiles = {
  write(file, record) {
    // Atomic, and the mode applies even when the file already existed (it goes on the temporary file).
    writeFileAtomic(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  },
  read(file) {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf-8");
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) return undefined;
      return "corrupt";
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      // Not JSON: a torn write or a foreign file. Reported as corrupt, never acted on.
      return "corrupt";
    }
    if (!isRecord(value)) return "corrupt";
    const pid = value["pid"];
    const profileDir = value["profileDir"];
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || typeof profileDir !== "string") return "corrupt";
    const record: ChromePidRecord = { pid, profileDir };
    return record;
  },
  remove(file) {
    fs.rmSync(file, { force: true });
  },
};

/** Removes a profile folder (T-1471 D8·D9). A folder that is not there is already removed. */
export function removeProfileFolder(profileDir: string): { readonly ok: true } | { readonly ok: false; readonly detail: string } {
  try {
    fs.rmSync(profileDir, { recursive: true, force: true });
    return { ok: true };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

export const nodeProcessCheck: ProcessCheck = {
  alive: isProcessAlive,
  command: readProcessCommand,
  kill: (pid) => {
    try {
      process.kill(pid, "SIGTERM");
    } catch (error) {
      // Gone between the check and the kill: nothing to close.
      if (!hasErrorCode(error, "ESRCH")) throw error;
    }
  },
};
