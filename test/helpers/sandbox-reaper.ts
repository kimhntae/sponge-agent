/**
 * 실제 detached Gateway 를 띄우는 테스트 샌드박스의 **워커 밖 정리** (T-1312).
 *
 * `afterEach` 만으로는 세 경우를 못 막는다 — 명령이 아직 도는 중에 정리가 지나가는 경우(부하로 시간 초과),
 * vitest 시간 초과, 워커 자체의 종료. 그래서 샌드박스마다 detached 자식(`sandbox-reaper-child.mjs`)을 하나 띄워
 * pid 파일에 이름이 적힌 프로세스를 기억하게 하고, 주인(워커)이 죽거나 풀어 주면 그 pid 만 끄고 폴더를 지운다.
 * 이름 패턴은 쓰지 않는다 — 실사용 Gateway 와 명령 줄이 같다. 판정 규칙은 자식 스크립트 머리 주석이 원본이다.
 *
 * 자식은 단계마다 `traceFile` 에 한 줄씩 남긴다. `release()` 가 한도를 넘기면 그 기록과 프로세스 상태를 오류에 싣는다
 * (`sandbox-reaper-diagnostics.ts`, T-1498). 기록 폴더는 부른 테스트가 `removeTrace()` 로 지운다 — 워커가 그 전에
 * 죽으면 작은 폴더 하나가 남는다(받아들인 한계).
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveBin } from "./git-env.js";
import { describeReleaseTimeout, probeProcesses, readTrace, rememberedTargets } from "./sandbox-reaper-diagnostics.js";
import { cleanupDir, makeTempDir } from "./temp-dir.js";

const CHILD = path.resolve(import.meta.dirname, "sandbox-reaper-child.mjs");

export interface SandboxReaperOptions {
  /** 이 파일에 적힌 pid 만 정리 대상이다. */
  readonly pidFile: string;
  /** 정리가 끝나면 지울 폴더. */
  readonly dirs: readonly string[];
  /** 끊긴 경우(`handOff`·주인 사망) pid 파일을 더 지켜보는 시간. */
  readonly graceMs: number;
  /** 주인 — 이 pid 가 사라지면 유예 정리를 시작한다. 기본은 이 프로세스(vitest 워커). */
  readonly ownerPid?: number;
  readonly pollMs?: number;
  /** SIGTERM 뒤 SIGKILL 로 올리기까지. */
  readonly termGraceMs?: number;
}

export interface ReapReport {
  /** reaper 가 SIGTERM 을 보낸 pid. */
  readonly killed: readonly number[];
}

export interface SandboxReaper {
  readonly pid: number;
  /**
   * 모든 명령이 스스로 끝났을 때: 남은 것을 끄고 reaper 가 끝날 때까지 기다린다. 제한 안에 안 끝나면 어디까지 갔는지를
   * 담아 던진다(상태 확인에 최대 5초가 더 걸린다).
   * `handOff` 뒤에 부르면 유예 지켜보기를 일찍 끝낸다.
   */
  release(timeoutMs?: number): Promise<ReapReport>;
  /** 명령을 끊었을 때: 유예 동안 지켜보게 넘기고 기다리지 않는다. */
  handOff(): void;
  /** reaper 가 끝나면 그 보고로 풀린다. */
  readonly exited: Promise<ReapReport>;
  /** 단계별 기록(JSON Lines). `controlDir`·`dirs` 밖의 전용 폴더에 있다. */
  readonly traceFile: string;
  /** 기록 폴더를 지운다. reaper 가 아직 돌아도, 두 번 불러도 된다. */
  removeTrace(): void;
}

export function startSandboxReaper(options: SandboxReaperOptions): SandboxReaper {
  const controlDir = makeTempDir("sponge-reaper-");
  const traceDir = makeTempDir("sponge-reaper-trace-");
  const traceFile = path.join(traceDir, "trace.jsonl");
  const removeTrace = (): void => cleanupDir(traceDir);
  // The reaper and the diagnosis compare `ps` start times, whose text depends on the locale. Tests stub the
  // environment, so both use the one the reaper started with.
  const env = { ...process.env };
  const pollMs = options.pollMs ?? 200;
  const termGraceMs = options.termGraceMs ?? 5_000;
  const config = {
    ownerPid: options.ownerPid ?? process.pid,
    pidFile: options.pidFile,
    dirs: options.dirs,
    controlDir,
    traceFile,
    graceMs: options.graceMs,
    pollMs,
    termGraceMs,
    ps: resolveBin("ps"),
  };
  // Detached: a signal to the worker's process group must not take the reaper down with it.
  const child = spawn(process.execPath, [CHILD, JSON.stringify(config)], { detached: true, stdio: "ignore", env });
  child.unref();
  const pid = child.pid;
  if (pid === undefined) {
    removeTrace();
    throw new Error("sandbox reaper did not start");
  }
  const exited = new Promise<ReapReport>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      const reportFile = path.join(controlDir, "report.json");
      const report = fs.existsSync(reportFile) ? (JSON.parse(fs.readFileSync(reportFile, "utf-8")) as ReapReport) : undefined;
      fs.rmSync(controlDir, { recursive: true, force: true });
      if (code === 0 && report) resolve(report);
      else reject(new Error(`sandbox reaper ended without a report (code ${String(code)}, signal ${String(signal)})`));
    });
  });
  let done = false;
  // Nobody may await `exited` (handOff); an unobserved rejection must not fail an unrelated test.
  exited.then(
    () => (done = true),
    () => (done = true),
  );
  // Once it ended, its control folder is gone and there is nothing left to tell it.
  const control = (mode: "now" | "grace"): void => {
    if (!done) fs.writeFileSync(path.join(controlDir, "release"), mode);
  };
  return {
    pid,
    exited,
    traceFile,
    removeTrace,
    handOff: () => control("grace"),
    release: async (timeoutMs = termGraceMs * 2 + pollMs * 10) => {
      control("now");
      const dueAt = performance.now() + timeoutMs;
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<{ readonly timerLateMs: number; readonly timedOutAt: number }>((resolve) => {
        timer = setTimeout(
          () => resolve({ timerLateMs: Math.max(0, Math.round(performance.now() - dueAt)), timedOutAt: Date.now() }),
          timeoutMs,
        );
      });
      let outcome: ReapReport | { readonly timerLateMs: number; readonly timedOutAt: number };
      try {
        outcome = await Promise.race([exited, timeout]);
      } finally {
        clearTimeout(timer);
      }
      if (!("timedOutAt" in outcome)) return outcome;
      const trace = readTrace(traceFile);
      const probe = await probeProcesses([pid, ...rememberedTargets(trace.entries).keys()], { env });
      // Over the limit stays a failure even if the exit arrived meanwhile — that only tells which side was late.
      throw new Error(
        describeReleaseTimeout({ reaperPid: pid, timeoutMs, ...outcome, trace, probe, exitHandledDuringDiagnosis: done }),
      );
    },
  };
}
