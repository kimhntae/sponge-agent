/**
 * Out-of-process cleanup for a test sandbox that runs a real, detached Gateway (T-1312).
 * Started by `sandbox-reaper.ts`; plain Node so it starts fast and needs no loader.
 *
 * It only ever signals pids it saw named in the sandbox pid file while they were alive — never a name
 * pattern (a real-use Gateway has the same command line). A pid is re-identified by its start time before
 * it is signalled, so a pid reused by an unrelated process is left alone.
 *
 * Triggers: the owner (the vitest worker) dies, or the owner writes the control file — `now` (every command
 * of the test ended on its own: clean up and exit) or `grace` (a command was cut: keep watching the pid file
 * for `graceMs`, because an orphaned CLI may still bring a Gateway up and name it there late). `now` written
 * during a grace watch ends the watch early.
 *
 * Config: one JSON argument — { ownerPid, pidFile, dirs, controlDir, traceFile, graceMs, pollMs, termGraceMs, ps }.
 * `ps` is the absolute path of `ps`, found by the parent — this script has no loader to import the lookup (T-1965).
 * Writes `report.json` ({ killed: number[] }) to `controlDir` before exiting; removes `controlDir` itself
 * only when the process that spawned it is gone (nobody is left to read the report). The owner is usually
 * that process, but tests pass a stand-in owner to simulate a dying worker.
 *
 * Every step is appended to `traceFile` as it happens (JSON Lines), so a reaper that gets stuck still leaves
 * how far it came (T-1498). `ps` and folder removal log their start too: a start without an end is the stuck
 * call. The file is outside every folder this script removes; the test removes it.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const config = JSON.parse(process.argv[2]);
const controlFile = path.join(config.controlDir, "release");
const reportFile = path.join(config.controlDir, "report.json");
const spawnerPid = process.ppid;

/** pid → start time when first seen alive in the pid file. */
const known = new Map();
/** pid → when SIGTERM was sent. */
const terminated = new Map();
const killed = [];
/** pids whose first SIGKILL is in the trace — the signal itself repeats every tick. */
const killTraced = new Set();
let trigger; // { mode: "now" | "grace", at: number }

// Opened once: the test may remove the trace folder while this still runs, and the open file keeps working.
let traceFd;
try {
  traceFd = fs.openSync(config.traceFile, "a");
} catch {
  // Cleaning up matters more than the trace, and there is no stdio to report to. Whoever reads the trace
  // reports the missing file.
  traceFd = undefined;
}

function trace(step, fields) {
  if (traceFd === undefined) return;
  try {
    fs.appendFileSync(traceFd, `${JSON.stringify({ at: Date.now(), step, ...fields })}\n`);
  } catch {
    // Same as above: a full disk must not leave a Gateway running.
    traceFd = undefined;
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function startTime(pid) {
  trace("ps-start", { pid });
  const startedAt = performance.now();
  try {
    return execFileSync(config.ps, ["-o", "lstart=", "-p", String(pid)], { encoding: "utf-8" }).trim();
  } catch (error) {
    // `ps` exits non-zero when the pid is gone: there is no identity to compare.
    if (typeof error.status === "number") return "";
    throw error;
  } finally {
    trace("ps-end", { pid, ms: Math.round(performance.now() - startedAt) });
  }
}

function readPidFile() {
  let raw;
  try {
    raw = fs.readFileSync(config.pidFile, "utf-8");
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  }
  const pid = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(pid) && pid > 0 ? pid : undefined;
}

function readControl() {
  try {
    const mode = fs.readFileSync(controlFile, "utf-8").trim();
    return mode === "now" || mode === "grace" ? mode : undefined;
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

function signal(pid, name) {
  try {
    process.kill(pid, name);
    return true;
  } catch (error) {
    // Exited between the check and the signal.
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

/** The pid is still the process first seen in the pid file. */
function sameProcess(pid) {
  return isAlive(pid) && startTime(pid) === known.get(pid);
}

function remember() {
  const pid = readPidFile();
  if (pid === undefined || known.has(pid) || !isAlive(pid)) return;
  const identity = startTime(pid);
  if (identity === "") return;
  known.set(pid, identity);
  trace("known", { pid, start: identity });
}

/** Signals what is left. Returns how many remembered processes are still alive. */
function reap(now) {
  let alive = 0;
  for (const pid of known.keys()) {
    if (!sameProcess(pid)) {
      known.delete(pid);
      trace("gone", { pid });
      continue;
    }
    alive += 1;
    const sentAt = terminated.get(pid);
    if (sentAt === undefined) {
      if (signal(pid, "SIGTERM")) {
        terminated.set(pid, now);
        killed.push(pid);
        trace("sigterm", { pid });
      }
    } else if (now - sentAt >= config.termGraceMs) {
      if (signal(pid, "SIGKILL") && !killTraced.has(pid)) {
        killTraced.add(pid);
        trace("sigkill", { pid });
      }
    }
  }
  return alive;
}

function finish() {
  for (const dir of config.dirs) {
    trace("rm-start", { dir });
    fs.rmSync(dir, { recursive: true, force: true });
    trace("rm-end", { dir });
  }
  fs.writeFileSync(reportFile, JSON.stringify({ killed }));
  if (!isAlive(spawnerPid)) fs.rmSync(config.controlDir, { recursive: true, force: true });
  process.exit(0);
}

function tick() {
  const now = Date.now();
  remember();
  if (trigger === undefined) {
    const asked = readControl();
    const mode = asked ?? (isAlive(config.ownerPid) ? undefined : "grace");
    if (mode === undefined) return;
    trigger = { mode, at: now };
    trace("trigger", { mode, by: asked === undefined ? "owner-gone" : "control" });
  } else if (trigger.mode === "grace" && readControl() === "now") {
    // The owner saw what it waited for and ends the watch early.
    trigger = { mode: "now", at: now };
    trace("trigger", { mode: "now", by: "control" });
  }
  const alive = reap(now);
  const watching = trigger.mode === "grace" && now - trigger.at < config.graceMs;
  if (alive === 0 && !watching) finish();
}

setInterval(tick, config.pollMs);
tick();
