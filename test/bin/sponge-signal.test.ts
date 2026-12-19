import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// T-1313: the bin/sponge.js wrapper must forward termination signals to its child
// and reproduce the child's exit (same signal or same code). The real CLI entry is
// replaced by a fake entry inside a sandbox copy of the wrapper.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// Fake entry: argv[2] selects behavior. Prints READY once handlers are installed.
const FAKE_ENTRY = `
const mode = process.argv[2];
if (mode === 'exit7') process.exit(7);
if (mode === 'exit0') process.exit(0);
if (mode === 'selfkill') process.kill(process.pid, process.argv[3]);
if (mode === 'record') {
  for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(s, () => { console.log('GOT ' + s); process.exit(Number(process.argv[3] ?? 0)); });
  }
}
// mode 'default': no handlers, default signal disposition applies
console.log('READY');
setTimeout(() => process.exit(99), 8000); // safety net: never leave an orphan
`;

let sandbox: string;
let wrapper: string;

beforeAll(() => {
  sandbox = mkdtempSync(path.join(tmpdir(), "sponge-wrapper-"));
  mkdirSync(path.join(sandbox, "bin"));
  mkdirSync(path.join(sandbox, "src/entrypoints/sponge"), { recursive: true });
  copyFileSync(path.join(repoRoot, "bin/sponge.js"), path.join(sandbox, "bin/sponge.js"));
  writeFileSync(path.join(sandbox, "src/entrypoints/sponge/index.ts"), FAKE_ENTRY);
  symlinkSync(path.join(repoRoot, "node_modules"), path.join(sandbox, "node_modules"));
  wrapper = path.join(sandbox, "bin/sponge.js");
});

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

interface Outcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
}

function runWrapper(args: string[], signal?: NodeJS.Signals): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [wrapper, ...args], { stdio: ["ignore", "pipe", "inherit"] });
    let stdout = "";
    let sent = false;
    const timer = setTimeout(() => {
      p.kill("SIGKILL");
      reject(new Error(`wrapper timed out; stdout=${stdout}`));
    }, 20_000);
    p.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
      if (signal && !sent && stdout.includes("READY")) {
        sent = true;
        p.kill(signal);
      }
    });
    p.on("exit", (code, sig) => {
      clearTimeout(timer);
      resolve({ code, signal: sig, stdout });
    });
  });
}

describe("bin/sponge.js signal forwarding", () => {
  it.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)("forwards %s to the child", async (sig) => {
    const r = await runWrapper(["record", "0"], sig);
    expect(r.stdout).toContain(`GOT ${sig}`);
    expect(r.code).toBe(0);
  });

  it("reproduces the child's exit code when the child handles the signal and exits non-zero", async () => {
    const r = await runWrapper(["record", "5"], "SIGTERM");
    expect(r.stdout).toContain("GOT SIGTERM");
    expect(r.code).toBe(5);
    expect(r.signal).toBeNull();
  });

  it.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)(
    "wrapper ends by %s when the child dies by that signal (not exit code 0)",
    async (sig) => {
      const r = await runWrapper(["default"], sig);
      expect(r.signal).toBe(sig);
    },
  );

  it("child dying by a signal on its own is reproduced by the wrapper", async () => {
    const r = await runWrapper(["selfkill", "SIGTERM"]);
    expect(r.signal).toBe("SIGTERM");
  });

  it("passes through a plain exit code (7)", async () => {
    const r = await runWrapper(["exit7"]);
    expect(r.code).toBe(7);
    expect(r.signal).toBeNull();
  });

  it("passes through exit code 0", async () => {
    const r = await runWrapper(["exit0"]);
    expect(r.code).toBe(0);
    expect(r.signal).toBeNull();
  });
});
