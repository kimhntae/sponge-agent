/**
 * `sandbox-reaper.ts` 의 `release()` 가 한도를 넘겼을 때의 실패 문구 (T-1498).
 *
 * reaper 가 남긴 단계 기록과 `ps` 로 **확인한 것만** 말한다. `kill(pid, 0)` 은 좀비에도 성공하므로 생존 확인에 쓰지 않는다 —
 * "still running" 은 `ps` 에 좀비가 아닌 상태로 있을 때만 쓴다. 문구를 만드는 함수는 사실만 받는다: 좀비나 멈춘 `ps` 는
 * 실제로 만들기 어려워 사실을 넣어 확인한다.
 */
import { execFile, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { resolveBin } from "./git-env.js";

/** 진단이 `ps` 를 기다리는 한도 — 늦은 원인이 `ps` 여도 원래 실패를 낸다. */
const PROBE_TIMEOUT_MS = 5_000;

export type TraceEntry = { readonly at: number; readonly step: string; readonly [key: string]: unknown };
export type TraceRead = { readonly entries: readonly TraceEntry[]; readonly problem?: string };

/** `stat`·`start` 는 `ps` 의 값. 목록에 없는 pid 는 없는 프로세스다. */
export type ProcessProbe =
  | { readonly ok: true; readonly processes: ReadonlyMap<number, { readonly stat: string; readonly start: string }> }
  | { readonly ok: false; readonly reason: string };

export interface ReleaseTimeoutFacts {
  readonly reaperPid: number;
  readonly timeoutMs: number;
  /** 한도 타이머가 예정보다 늦게 불린 ms. */
  readonly timerLateMs: number;
  /** 한도를 넘긴 시각(epoch ms) — 끝나지 않은 단계가 얼마나 걸리고 있는지 여기서 잰다. */
  readonly timedOutAt: number;
  readonly trace: TraceRead;
  readonly probe: ProcessProbe;
  /** 진단하는 동안 `exit` 가 처리됐다. */
  readonly exitHandledDuringDiagnosis: boolean;
}

/** e2e 풀(vmForks)에서는 Node 내장 오류가 `instanceof Error` 가 아니다 — 모양으로 읽는다. */
function messageOf(error: unknown): string {
  return typeof error === "object" && error !== null && "message" in error ? String(error.message) : String(error);
}

function isTraceEntry(value: unknown): value is TraceEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    "at" in value &&
    typeof value.at === "number" &&
    "step" in value &&
    typeof value.step === "string"
  );
}

function parseTraceLine(line: string): TraceEntry | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isTraceEntry(value) ? value : undefined;
  } catch (error) {
    // A line cut off mid-write; the caller reports it.
    if (typeof error === "object" && error !== null && "name" in error && error.name === "SyntaxError") return undefined;
    throw error;
  }
}

/** 파일이 없거나 못 읽으면 `entries: []` 와 이유(`problem`). 읽을 수 없는 줄(쓰다 만 마지막 줄 등)은 빼고 `problem` 에 적는다. */
export function readTrace(file: string): TraceRead {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch (error) {
    return { entries: [], problem: `trace not readable: ${messageOf(error)}` };
  }
  const entries: TraceEntry[] = [];
  const unreadable: string[] = [];
  for (const line of raw.split("\n")) {
    if (line === "") continue;
    const entry = parseTraceLine(line);
    if (entry) entries.push(entry);
    else unreadable.push(line);
  }
  if (unreadable.length === 0) return { entries };
  return { entries, problem: `${String(unreadable.length)} unreadable trace line(s), last: ${unreadable.at(-1)!.slice(0, 200)}` };
}

/** 기록의 `known` 대상: pid → 기억한 시작 시각. 같은 pid 를 다시 기억했으면 나중 값이다. */
export function rememberedTargets(entries: readonly TraceEntry[]): ReadonlyMap<number, string> {
  const targets = new Map<number, string>();
  for (const entry of entries) {
    const { pid, start } = entry;
    if (entry.step === "known" && typeof pid === "number" && typeof start === "string") targets.set(pid, start);
  }
  return targets;
}

function parseProcesses(stdout: string): ProcessProbe {
  const processes = new Map<number, { stat: string; start: string }>();
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    const match = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    // An unreadable row is not "no such process".
    if (!match) return { ok: false, reason: `unreadable ps output: ${line}` };
    processes.set(Number(match[1]), { stat: match[2]!, start: match[3]! });
  }
  return { ok: true, processes };
}

/**
 * `ps` 를 한 번 부른다. `timeoutMs` 가 지나면 `ps` 가 끝나지 않아도 `ok: false` 로 풀린다(거부하지 않는다) — `execFile` 의
 * `timeout` 은 신호를 보낸 뒤 프로세스가 끝나기를 기다리므로, 신호에도 안 끝나는 `ps` 에는 함께 묶인다.
 * 찾는 pid 가 하나도 없어 `ps` 가 1 로 끝난 것은 오류가 아니다(빈 목록).
 * `env` 는 비교할 시작 시각을 얻은 `ps` 와 같아야 한다 — `lstart` 의 글자가 로캘에 따라 다르다.
 */
export function probeProcesses(
  pids: readonly number[],
  options: { readonly timeoutMs?: number; readonly command?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<ProcessProbe> {
  const { timeoutMs = PROBE_TIMEOUT_MS, command = resolveBin("ps"), env = process.env } = options;
  return new Promise((resolve) => {
    let child: ChildProcess | undefined;
    const timer = setTimeout(() => {
      resolve({ ok: false, reason: `${command} did not finish within ${String(timeoutMs)}ms` });
      child?.kill("SIGKILL");
      // A `ps` that survives even SIGKILL must not keep the worker alive.
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      child?.unref();
    }, timeoutMs);
    const finish = (probe: ProcessProbe): void => {
      clearTimeout(timer);
      resolve(probe);
    };
    try {
      child = execFile(
        command,
        ["-o", "pid=", "-o", "stat=", "-o", "lstart=", "-p", pids.join(",")],
        { encoding: "utf-8", env },
        (error, stdout, stderr) => {
          const noneFound = error?.code === 1 && stderr.trim() === "";
          if (error && !noneFound) finish({ ok: false, reason: `${command} failed: ${messageOf(error).trim()}` });
          else finish(parseProcesses(stdout));
        },
      );
    } catch (error) {
      // Some spawn failures are thrown instead of reported to the callback.
      finish({ ok: false, reason: `${command} did not start: ${messageOf(error)}` });
    }
  });
}

function headline({ reaperPid, timeoutMs, probe }: ReleaseTimeoutFacts): string {
  const who = `sandbox reaper ${String(reaperPid)}`;
  if (!probe.ok) return `${who} did not report its exit within ${String(timeoutMs)}ms (state unknown: ${probe.reason})`;
  const reaper = probe.processes.get(reaperPid);
  if (reaper && !reaper.stat.startsWith("Z")) return `${who} still running after ${String(timeoutMs)}ms`;
  const zombie = reaper ? ` (zombie: ${reaper.stat})` : "";
  return `${who} ended but its exit was not handled within ${String(timeoutMs)}ms${zombie}`;
}

function targetState(pid: number, start: string, probe: ProcessProbe): string {
  if (!probe.ok) return "unknown";
  const found = probe.processes.get(pid);
  if (!found) return "gone";
  if (found.stat.startsWith("Z")) return `zombie (${found.stat})`;
  return found.start === start ? `alive (${found.stat})` : `different process (${found.stat}, started ${found.start})`;
}

function psSummary(entries: readonly TraceEntry[]): string {
  const starts = entries.filter((entry) => entry.step === "ps-start").map((entry) => entry.at);
  const durations = entries.flatMap(({ step, ms }) => (step === "ps-end" && typeof ms === "number" ? [ms] : []));
  const gaps = starts.slice(1).map((at, index) => at - starts[index]!);
  const longest = Math.max(0, ...durations);
  const total = durations.reduce((sum, ms) => sum + ms, 0);
  return `ps: ${String(starts.length)} call(s), longest ${String(longest)}ms, total ${String(total)}ms, longest gap between starts ${String(Math.max(0, ...gaps))}ms`;
}

/** reaper 는 한 번에 하나씩 동기로 일한다 — 같은 종류의 마지막 시작 뒤에 끝이 없으면 거기서 멈춰 있다. */
function unfinishedLines(entries: readonly TraceEntry[], timedOutAt: number): string[] {
  return ["ps", "rm"].flatMap((call) => {
    const last = entries.filter((entry) => entry.step === `${call}-start` || entry.step === `${call}-end`).at(-1);
    if (last?.step !== `${call}-start`) return [];
    const { at, step: _step, ...fields } = last;
    return [`unfinished ${call} ${JSON.stringify(fields)}: ${String(timedOutAt - at)}ms so far`];
  });
}

export function describeReleaseTimeout(facts: ReleaseTimeoutFacts): string {
  const { trace, probe } = facts;
  const targets = [...rememberedTargets(trace.entries)];
  const firstAt = trace.entries[0]?.at ?? 0;
  return [
    headline(facts),
    `worker timer late by ${String(facts.timerLateMs)}ms`,
    `exit handled during diagnosis: ${facts.exitHandledDuringDiagnosis ? "yes" : "no"}`,
    ...(targets.length === 0
      ? ["no target known"]
      : targets.map(([pid, start]) => `target ${String(pid)}: ${targetState(pid, start, probe)}`)),
    ...(trace.problem === undefined ? [] : [trace.problem]),
    ...(trace.entries.length === 0 ? ["trace has no steps"] : []),
    ...trace.entries
      .filter((entry) => !entry.step.startsWith("ps-"))
      .map(({ at, step, ...fields }) => `+${String(at - firstAt)}ms ${step} ${JSON.stringify(fields)}`),
    psSummary(trace.entries),
    ...unfinishedLines(trace.entries, facts.timedOutAt),
  ].join("\n");
}
