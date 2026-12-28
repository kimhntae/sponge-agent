/**
 * platform/browser/chrome-locate.ts
 *
 * Where Chrome is on this machine, and whether a window can be shown at all (T-046 D13). The entrypoint hands
 * in the platform, home folder and environment, and `chromeHostInput` picks the values the search takes;
 * nothing here reads `process.env`. The gateway start and `sponge doctor` both go through it, so they look the
 * same way.
 *
 * The project browser runs only on a machine with a screen: on Linux without `DISPLAY`/`WAYLAND_DISPLAY` there
 * is nowhere for the window (or a login the user types by hand) to appear, so the tools answer "not available
 * on this machine" instead of launching a headless Chrome the spec did not choose.
 */
import fs from "node:fs";
import path from "node:path";

export type BrowserAvailability =
  | { readonly ok: true; readonly chromePath: string }
  | { readonly ok: false; readonly reason: "no-chrome" | "no-display" | "unsupported-platform" };

export type LocateChromeInput = {
  readonly platform: NodeJS.Platform;
  readonly homeDir: string;
  /** The directories of `PATH`, in order. */
  readonly pathDirs: readonly string[];
  /** Linux: whether `DISPLAY` or `WAYLAND_DISPLAY` is set. Ignored on macOS, which always has a screen session. */
  readonly hasDisplay: boolean;
  readonly isExecutable?: (file: string) => boolean;
};

/** The search input of this host: which environment variables count, and how `PATH` is split. */
export function chromeHostInput(host: {
  readonly platform: NodeJS.Platform;
  readonly homeDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): LocateChromeInput {
  const searchPath = host.env["PATH"] ?? "";
  return {
    platform: host.platform,
    homeDir: host.homeDir,
    pathDirs: searchPath.split(path.delimiter),
    hasDisplay: Boolean(host.env["DISPLAY"] || host.env["WAYLAND_DISPLAY"]),
  };
}

const MAC_APPS = ["Google Chrome.app/Contents/MacOS/Google Chrome", "Chromium.app/Contents/MacOS/Chromium"];
const LINUX_NAMES = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];

function defaultIsExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    // Missing or not executable: not a candidate.
    return false;
  }
}

export function locateChrome(input: LocateChromeInput): BrowserAvailability {
  const isExecutable = input.isExecutable ?? defaultIsExecutable;
  if (input.platform === "darwin") {
    const roots = ["/Applications", path.join(input.homeDir, "Applications")];
    for (const app of MAC_APPS) {
      for (const root of roots) {
        const file = path.join(root, app);
        if (isExecutable(file)) return { ok: true, chromePath: file };
      }
    }
    return { ok: false, reason: "no-chrome" };
  }
  if (input.platform === "linux") {
    if (!input.hasDisplay) return { ok: false, reason: "no-display" };
    for (const name of LINUX_NAMES) {
      for (const dir of input.pathDirs) {
        // A relative or empty entry would let the folder sponge was started in decide what runs (PM-35).
        if (!path.isAbsolute(dir)) continue;
        const file = path.join(dir, name);
        if (isExecutable(file)) return { ok: true, chromePath: file };
      }
    }
    return { ok: false, reason: "no-chrome" };
  }
  return { ok: false, reason: "unsupported-platform" };
}
