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
 */
import { execFile } from "node:child_process";
import { hasErrorCode } from "../../contracts/errors.js";
import { processSearchPath } from "../config/search-path.js";
import { resolveCommand } from "./resolve-command.js";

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

/** Never rejects. `root.pid` must lead its own process group. Resolves once the signals are sent, not once all are gone. */
export async function endProcessTree(
  root: { readonly pid: number; readonly ended: boolean },
  options: EndProcessTreeOptions = {},
): Promise<void> {
  const timeoutMs = options.tableTimeoutMs ?? PROCESS_TABLE_TIMEOUT_MS;
  const table = await readWithin(options.readTable ?? (() => readPs(timeoutMs)), timeoutMs);
  // Without a table the group is still ended: leaving the command running would be worse than missing who left it.
  const plan: TreeKillPlan = table === null ? { group: true, pids: [] } : planTreeKill(parseProcessTable(table), root);
  if (plan.group) sendKill(-root.pid);
  for (const pid of plan.pids) sendKill(pid);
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
      resolveCommand("ps", processSearchPath()),
      ["-axo", "pid=,ppid=,pgid="],
      { encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 },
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
