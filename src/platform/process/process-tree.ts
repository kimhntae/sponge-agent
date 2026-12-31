/**
 * platform/process/process-tree.ts
 *
 * Ends a process and everything it started, for a process that was made the leader of its own process group
 * (`detached: true`). A signal to one process leaves its children running: they keep its output pipes open, and
 * whoever waits for those pipes to close waits for as long as the children live (T-2052).
 *
 * Two kinds of processes are ended, all with SIGKILL and without a grace period:
 *   - the group — also when its leader has already exited and only background jobs are left;
 *   - descendants that moved to a group of their own (`setsid`, Python's `start_new_session`, Node's `detached`).
 *     A signal to the group misses them, so they are looked up in the process table first — after the kill their
 *     parent links are gone.
 *
 * Not reachable: a process that forked twice and left its group. Its parent is already pid 1, so nothing in the
 * table ties it to the command. That is how daemons detach on purpose.
 *
 * Signalling and seeing the end are two steps: `endProcessTree` says who was signalled, and `whenTreeGone` watches those
 * until they are gone (T-2287). A zombie counts as gone: it has ended and only waits for its parent to collect it, and a
 * container's pid 1 may take seconds to do that.
 */
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { hasErrorCode } from "../../contracts/errors.js";
import { osCommandEnv } from "../config/os-command-env.js";
import { processSearchPath } from "../config/search-path.js";
import { resolveTrustedCommand } from "./resolve-command.js";

/** How long the process table may take. Past this the group is ended without looking for who left it. */
export const PROCESS_TABLE_TIMEOUT_MS = 1_000;

export type ProcessRow = { readonly pid: number; readonly ppid: number; readonly pgid: number };

export type TreeKillPlan = {
  /** Whether to signal the whole group led by the root. */
  readonly group: boolean;
  /** Processes to signal one by one, because the group signal does not reach them. */
  readonly pids: readonly number[];
};

export type EndProcessTreeOptions = {
  /** Prints `pid ppid pgid` per line. Default: `ps`. */
  readonly readTable?: () => Promise<string>;
  readonly tableTimeoutMs?: number;
};

/** Rows of `ps -axo pid=,ppid=,pgid=`. Lines that are not three numbers are skipped. */
export function parseProcessTable(text: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    if (match !== null) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]) });
  }
  return rows;
}

/**
 * Who has to be signalled to end `root.pid` and what it started. `root.ended` is whether the root was known to have
 * exited **before** the table was read: then a row with its pid is another process that got the number, and the
 * group of that number is not ours either.
 */
export function planTreeKill(rows: readonly ProcessRow[], root: { readonly pid: number; readonly ended: boolean }): TreeKillPlan {
  const rootRow = rows.find((row) => row.pid === root.pid);
  if (root.ended && rootRow !== undefined) return { group: false, pids: [] };
  // A root that does not lead a group shares its starter's; that group must never be signalled.
  const group = rootRow === undefined || rootRow.pgid === root.pid;

  const found = new Map<number, ProcessRow>();
  const queue = rows.filter((row) => row.pid === root.pid || (group && row.pgid === root.pid));
  for (let row = queue.pop(); row !== undefined; row = queue.pop()) {
    if (row.pid <= 1 || found.has(row.pid)) continue;
    found.set(row.pid, row);
    const { pid } = row;
    // Its children, and the members of a group it leads whose own parent is already gone.
    queue.push(...rows.filter((other) => other.ppid === pid || other.pgid === pid));
  }
  const pids = [...found.values()].filter((row) => !group || row.pgid !== root.pid).map((row) => row.pid);
  return { group, pids };
}

/** Who `endProcessTree` signalled — what `whenTreeGone` watches. */
export type SignalledTree = {
  /** The group that was signalled, or `null` when no group was. */
  readonly pgid: number | null;
  /** Processes signalled one by one. */
  readonly pids: readonly number[];
  /** False when the process table could not be read: then nobody knows who had left the group. */
  readonly tableRead: boolean;
};

/**
 * Never rejects. Resolves once the signals are sent, not once all are gone (`whenTreeGone` watches that). `root.pid`
 * should lead its own process group; one that does not has its descendants ended one by one, and nothing but the
 * process table can find them.
 */
export async function endProcessTree(
  root: { readonly pid: number; readonly ended: boolean },
  options: EndProcessTreeOptions = {},
): Promise<SignalledTree> {
  // Every search in the table starts from the root or a member of its group. With neither left there is nothing to find,
  // and a table that came too late would only make "nothing left" read as "not known".
  if (root.ended && isGone(-root.pid)) return { pgid: null, pids: [], tableRead: true };
  const timeoutMs = options.tableTimeoutMs ?? PROCESS_TABLE_TIMEOUT_MS;
  const table = await readWithin(options.readTable ?? (() => readPs(timeoutMs)), timeoutMs);
  // Without a table the group is still ended: leaving the command running would be worse than missing who left it.
  const plan: TreeKillPlan = table === null ? { group: true, pids: [] } : planTreeKill(parseProcessTable(table), root);
  if (plan.group) sendKill(-root.pid);
  for (const pid of plan.pids) sendKill(pid);
  return { pgid: plan.group ? root.pid : null, pids: plan.pids, tableRead: table !== null };
}

/** How often `whenTreeGone` looks. */
const GONE_CHECK_MS = 20;

export type WhenTreeGoneOptions = {
  /** Where process states are read. Default: `/proc` on Linux; elsewhere no state is read and only signal 0 answers. */
  readonly procDir?: string;
};

/**
 * Whether everything that was signalled was seen gone within `limitMs`. False also when the process table was unread:
 * a process that had left the group may be running, and saying "all ended" would be a guess. Never rejects.
 */
export async function whenTreeGone(tree: SignalledTree, limitMs: number, options: WhenTreeGoneOptions = {}): Promise<boolean> {
  const procDir = options.procDir ?? (process.platform === "linux" ? "/proc" : null);
  const targets = [...(tree.pgid === null ? [] : [-tree.pgid]), ...tree.pids];
  const until = performance.now() + limitMs;
  while (!(await allGone(targets, procDir))) {
    if (performance.now() >= until) return false;
    await new Promise((resolve) => setTimeout(resolve, GONE_CHECK_MS));
  }
  return tree.tableRead;
}

async function allGone(targets: readonly number[], procDir: string | null): Promise<boolean> {
  for (const target of targets) {
    if (isGone(target)) continue;
    if (procDir === null || !(await onlyZombiesLeft(target, procDir))) return false;
  }
  return true;
}

/**
 * Whether what signal 0 still finds — a pid, or a group as a negative number — has ended and only waits to be collected.
 * True only when every state was read and every one is a zombie; anything unread or unexpected counts as running, since
 * a wrong "gone" would tell the user that a running command has stopped (spec PM-34). Never rejects.
 */
async function onlyZombiesLeft(target: number, procDir: string): Promise<boolean> {
  try {
    if (target > 0) return isDeadZombie(parseProcStat(await readFile(path.join(procDir, String(target), "stat"), "utf8")));
    const pids = (await readdir(procDir)).filter((name) => /^\d+$/.test(name));
    // /proc can hide the processes of other users (`hidepid`), and then a running member would go unseen. Pid 1 shows it.
    if (!pids.includes("1")) return false;
    const stats = await Promise.all(pids.map((pid) => readStatUnlessCollected(path.join(procDir, pid, "stat"))));
    let zombies = 0;
    for (const text of stats) {
      if (text === null) continue;
      const stat = parseProcStat(text);
      if (stat === null) return false;
      if (stat.pgid !== -target) continue;
      if (!isDeadZombie(stat)) return false;
      zombies++;
    }
    return zombies > 0;
  } catch {
    // Unreadable is not a failure to report: it means "not known to have ended", and the caller looks again.
    return false;
  }
}

/** `null` when the process was collected after the listing. Any other error is the caller's. */
async function readStatUnlessCollected(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ESRCH")) return null;
    throw error;
  }
}

type ProcStat = { readonly state: string; readonly pgid: number; readonly threads: number };

/** `pid (comm) state ppid pgrp … num_threads …` — comm may hold spaces and parentheses, so read after the last `)`. */
function parseProcStat(text: string): ProcStat | null {
  const end = text.lastIndexOf(")");
  if (end < 0) return null;
  const fields = text.slice(end + 1).trim().split(/\s+/);
  const stat = { state: fields[0] ?? "", pgid: Number(fields[2]), threads: Number(fields[17]) };
  return stat.state !== "" && Number.isInteger(stat.pgid) && Number.isInteger(stat.threads) ? stat : null;
}

/** A process whose first thread has exited also reads `Z` while its other threads run, so the thread count is checked. */
function isDeadZombie(stat: ProcStat | null): boolean {
  return stat !== null && stat.state === "Z" && stat.threads <= 1;
}

/**
 * Only ESRCH means gone here. EPERM is either a process of another user, which is running, or on macOS a group of zombies,
 * which is about to go — so it counts as still there and is looked at again.
 */
function isGone(target: number): boolean {
  try {
    process.kill(target, 0);
    return false;
  } catch (error) {
    return hasErrorCode(error, "ESRCH");
  }
}

/** The table, or `null` when it could not be read in time. */
function readWithin(read: () => Promise<string>, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    const done = (table: string | null): void => {
      clearTimeout(timer);
      resolve(table);
    };
    read().then(done, () => done(null));
  });
}

function readPs(timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      resolveTrustedCommand("ps", processSearchPath()),
      ["-axo", "pid=,ppid=,pgid="],
      { cwd: "/", env: osCommandEnv([]), encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => (error === null ? resolve(stdout) : reject(error)),
    );
  });
}

function sendKill(target: number): void {
  try {
    process.kill(target, "SIGKILL");
  } catch (error) {
    // ESRCH: already gone. EPERM: it runs as another user now (macOS also answers this for a group of zombies).
    // Either way nothing more can be done from here.
    if (!hasErrorCode(error, "ESRCH") && !hasErrorCode(error, "EPERM")) throw error;
  }
}
