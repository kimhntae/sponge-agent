/**
 * 샌드박스 reaper 계약 (T-1312) — 진짜 Gateway 대신 테스트가 띄운 node 자식을 pid 파일에 적어 본다.
 * 실제 `sponge gateway start` 경로는 `test/e2e/gateway-session-lifecycle.e2e.test.ts` 의 SL-LEAK 가 맡는다.
 *
 * 이 파일이 띄운 프로세스는 모두 `spawned` 에 기록하고, 테스트가 끝날 때 살아 있는 것이 있으면 pid 로 끄고 실패시킨다 —
 * 누수를 조용히 덮지 않는다. 명령 줄에는 마커 `T1312-RP` 를 넣어 사람이 `ps` 로 확인할 수 있게 한다.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { startSandboxReaper, type SandboxReaper, type SandboxReaperOptions } from "./sandbox-reaper.js";
import { readTrace } from "./sandbox-reaper-diagnostics.js";
import { cleanupDir, makeTempDir } from "./temp-dir.js";

const MARKER = "T1312-RP";
const spawned: ChildProcess[] = [];
const reapers: SandboxReaper[] = [];
const dirs: string[] = [];

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A long-lived stand-in process. `ignoreTerm`: survives SIGTERM, like a stuck Gateway. */
async function idler(options: { readonly ignoreTerm?: boolean } = {}): Promise<number> {
  const code = `${options.ignoreTerm ? "process.on('SIGTERM', () => {});" : ""} setInterval(() => {}, 1 << 30); console.log('ready');`;
  const child = spawn(process.execPath, ["-e", code, MARKER], { stdio: ["ignore", "pipe", "ignore"] });
  spawned.push(child);
  // Wait until its handlers are installed — a SIGTERM before that would hit the default action.
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.stdout!.once("data", () => resolve());
  });
  return child.pid!;
}

function sandbox(): { pidFile: string; dir: string } {
  const dir = makeTempDir("sponge-reaper-test-");
  dirs.push(dir);
  return { dir, pidFile: path.join(dir, "run", "gateway.pid") };
}

function writePid(pidFile: string, content: string): void {
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(pidFile, content);
}

function reaper(options: Omit<SandboxReaperOptions, "pollMs"> & { readonly pollMs?: number }): SandboxReaper {
  const started = startSandboxReaper({ pollMs: 50, termGraceMs: 500, ...options });
  // The default release limit (termGraceMs * 2 + pollMs * 10 = 1500ms) hugs the normal duration (~0.9s, 0.5s of it a
  // mandatory wait before SIGKILL), so CPU load alone trips it. These tests check outcomes, not speed: allow plenty
  // (still inside the 30s test timeout).
  const reaper: SandboxReaper = { ...started, release: (timeoutMs = RELEASE_LIMIT_MS) => started.release(timeoutMs) };
  reapers.push(reaper);
  return reaper;
}

const RELEASE_LIMIT_MS = 10_000;

/** Lets the reaper poll the pid file at least once. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 300));

afterEach(async () => {
  // A reaper a test did not finish: end it so it cannot outlive this file.
  for (const r of reapers.splice(0)) {
    await r.release().catch(() => undefined);
    r.removeTrace();
  }
  const leaked = spawned.splice(0).filter((child) => child.pid !== undefined && isAlive(child.pid));
  for (const child of leaked) child.kill("SIGKILL");
  for (const dir of dirs.splice(0)) cleanupDir(dir);
  // RP-10: nothing this file started is left.
  expect(leaked.map((child) => child.pid)).toEqual([]);
});

describe("sandbox reaper — pid 파일에 적힌 pid 만 정리한다", () => {
  it("RP-1 pid 파일의 프로세스만 끄고, 적히지 않은 프로세스는 건드리지 않으며, 끈 pid 를 보고한다", async () => {
    const { pidFile, dir } = sandbox();
    const listed = await idler();
    const unrelated = await idler();
    writePid(pidFile, String(listed));
    const r = reaper({ pidFile, dirs: [dir], graceMs: 0 });
    await settle();

    const report = await r.release();
    expect(report.killed).toEqual([listed]);
    expect(isAlive(listed)).toBe(false);
    expect(isAlive(unrelated)).toBe(true);
    process.kill(unrelated, "SIGKILL");
    await vi.waitFor(() => expect(isAlive(unrelated)).toBe(false));
  });

  it("RP-2 기억한 프로세스가 먼저 죽고 파일만 남아도 예외 없이 끝난다", async () => {
    const { pidFile, dir } = sandbox();
    const listed = await idler();
    writePid(pidFile, String(listed));
    const r = reaper({ pidFile, dirs: [dir], graceMs: 0 });
    await settle();
    process.kill(listed, "SIGKILL");
    await vi.waitFor(() => expect(isAlive(listed)).toBe(false));

    const report = await r.release();
    expect(report.killed).toEqual([]);
  });

  it.each([
    ["없다", undefined],
    ["비었다", ""],
    ["숫자가 아니다", "not-a-pid"],
  ])("RP-3 pid 파일이 %s — 아무것도 끄지 않고 폴더만 지운다", async (_label, content) => {
    const { pidFile, dir } = sandbox();
    if (content !== undefined) writePid(pidFile, content);
    const bystander = await idler();
    const r = reaper({ pidFile, dirs: [dir], graceMs: 0 });
    await settle();

    const report = await r.release();
    expect(report.killed).toEqual([]);
    expect(fs.existsSync(dir)).toBe(false);
    expect(isAlive(bystander)).toBe(true);
    process.kill(bystander, "SIGKILL");
    await vi.waitFor(() => expect(isAlive(bystander)).toBe(false));
  });

  it("RP-6 즉시 풀기 — release 가 돌아올 때 reaper 는 이미 끝났다", async () => {
    const { pidFile, dir } = sandbox();
    const r = reaper({ pidFile, dirs: [dir], graceMs: 60_000 });
    const startedAt = Date.now();
    await r.release();
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(isAlive(r.pid)).toBe(false);
  });

  it("RP-8 SIGTERM 을 무시하는 프로세스는 SIGKILL 로 올려 끈다", async () => {
    const { pidFile, dir } = sandbox();
    const stuck = await idler({ ignoreTerm: true });
    writePid(pidFile, String(stuck));
    const r = reaper({ pidFile, dirs: [dir], graceMs: 0 });
    await settle();

    const report = await r.release();
    expect(report.killed).toEqual([stuck]);
    expect(isAlive(stuck)).toBe(false);
  });
});

describe("sandbox reaper — 주인이 죽거나 넘겨받으면 스스로 정리한다", () => {
  /** A stand-in for the vitest worker; the reaper's real spawner (this worker) stays alive. */
  async function owner(): Promise<number> {
    return idler();
  }

  it("RP-4 주인을 SIGKILL 하면 pid 파일의 프로세스를 끄고 폴더를 지우고 끝난다", async () => {
    const { pidFile, dir } = sandbox();
    const listed = await idler();
    writePid(pidFile, String(listed));
    const ownerPid = await owner();
    const r = reaper({ pidFile, dirs: [dir], graceMs: 1_000, ownerPid });
    await settle();

    process.kill(ownerPid, "SIGKILL");
    const report = await r.exited;
    expect(report.killed).toEqual([listed]);
    expect(isAlive(listed)).toBe(false);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("RP-5 주인이 죽은 뒤 유예 안에 처음 쓰인 pid 파일도 잡는다", async () => {
    const { pidFile, dir } = sandbox();
    const ownerPid = await owner();
    const r = reaper({ pidFile, dirs: [dir], graceMs: 3_000, ownerPid });
    await settle();
    process.kill(ownerPid, "SIGKILL");
    await settle();

    // The late Gateway an orphaned CLI brought up.
    const late = await idler();
    writePid(pidFile, String(late));
    const report = await r.exited;
    expect(report.killed).toEqual([late]);
    expect(isAlive(late)).toBe(false);
  });

  it("RP-7 넘겨받은 뒤 남은 것이 없으면 유예가 지나고 스스로 끝난다", async () => {
    const { pidFile, dir } = sandbox();
    const r = reaper({ pidFile, dirs: [dir], graceMs: 1_000 });
    r.handOff();
    const traceText = (): string => `reaper trace: ${JSON.stringify(readTrace(r.traceFile))}`;
    // Below the 30s test timeout, so a reaper that never ends fails here, with its trace, not as a bare timeout.
    await vi.waitFor(() => expect(isAlive(r.pid), traceText()).toBe(false), { timeout: 25_000, interval: 50 });
    await r.exited;

    // Timed from the reaper's own steps, not from the spawn: macOS checks new `node` processes one at a time, so a burst
    // of them elsewhere in the run holds this one back for seconds before its first line runs.
    const { entries } = readTrace(r.traceFile);
    expect(entries.map((entry) => entry.step), traceText()).toEqual(["trigger", "rm-start", "rm-end"]);
    const [trigger, , cleaned] = entries;
    expect(trigger, traceText()).toMatchObject({ mode: "grace", by: "control" });
    const took = cleaned!.at - trigger!.at;
    // The trace line is written just after the moment the grace is counted from: allow one poll (50ms).
    expect(took, traceText()).toBeGreaterThanOrEqual(950);
    expect(took, traceText()).toBeLessThan(6_000);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("RP-9 유예가 지난 뒤에야 쓰인 pid 파일은 못 잡는다 — 그래도 reaper 는 끝난다(한계)", async () => {
    const { pidFile, dir } = sandbox();
    const r = reaper({ pidFile, dirs: [dir], graceMs: 500 });
    r.handOff();
    const report = await r.exited;
    const tooLate = await idler();
    writePid(pidFile, String(tooLate));
    await settle();
    expect(report.killed).toEqual([]);
    expect(isAlive(tooLate)).toBe(true);
    process.kill(tooLate, "SIGKILL");
    await vi.waitFor(() => expect(isAlive(tooLate)).toBe(false));
  });
});

describe("sandbox reaper — 단계 기록과 한도 초과 진단 (T-1498)", () => {
  /** Steps without the `ps` calls, whose number depends on how many ticks ran. */
  const steps = (r: SandboxReaper): string[] =>
    readTrace(r.traceFile)
      .entries.map((entry) => entry.step)
      .filter((step) => !step.startsWith("ps-"));
  const waitForStep = (r: SandboxReaper, step: string): Promise<void> =>
    vi.waitFor(() => expect(steps(r)).toContain(step), { timeout: 10_000, interval: 20 });

  it("DG-C4 일어난 순서대로 남기고, 기록은 지우는 폴더 밖에 있다", async () => {
    const { pidFile, dir } = sandbox();
    const listed = await idler();
    writePid(pidFile, String(listed));
    // This worker reaps the target; if it is late, the target stays as a zombie. A long grace keeps SIGKILL out of it.
    const r = reaper({ pidFile, dirs: [dir], graceMs: 0, termGraceMs: 60_000 });
    await waitForStep(r, "known");

    const report = await r.release();
    expect(report).toEqual({ killed: [listed] });
    expect(steps(r)).toEqual(["known", "trigger", "sigterm", "gone", "rm-start", "rm-end"]);
    const { entries, problem } = readTrace(r.traceFile);
    expect(problem).toBeUndefined();
    const times = entries.map((entry) => entry.at);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(entries.find((entry) => entry.step === "trigger")).toMatchObject({ mode: "now", by: "control" });
    expect(entries.filter((entry) => entry.step === "ps-start").length).toBe(
      entries.filter((entry) => entry.step === "ps-end" && typeof entry["ms"] === "number").length,
    );
    expect(path.relative(dir, r.traceFile).startsWith("..")).toBe(true);
  });

  it("DG-C4 SIGKILL 은 되풀이해 보내도 대상마다 한 줄이고 SIGTERM 뒤에 온다", async () => {
    const { pidFile, dir } = sandbox();
    const stuck = await idler({ ignoreTerm: true });
    writePid(pidFile, String(stuck));
    const r = reaper({ pidFile, dirs: [dir], graceMs: 0 });
    await waitForStep(r, "known");
    await r.release();
    expect(steps(r)).toEqual(["known", "trigger", "sigterm", "sigkill", "gone", "rm-start", "rm-end"]);
  });

  it("DG-C5 기록은 reaper 가 끝나 다른 폴더가 지워진 뒤에도 읽히고, removeTrace 는 두 번 불러도 된다", async () => {
    const { pidFile, dir } = sandbox();
    const r = reaper({ pidFile, dirs: [dir], graceMs: 0 });
    await r.release();
    expect(fs.existsSync(dir)).toBe(false);
    expect(steps(r)).toContain("rm-end");

    r.removeTrace();
    expect(fs.existsSync(path.dirname(r.traceFile))).toBe(false);
    expect(() => r.removeTrace()).not.toThrow();
  });

  it("DG-C6 기록 폴더가 먼저 없어져도 정리는 끝까지 한다", async () => {
    const { pidFile, dir } = sandbox();
    const early = await idler();
    writePid(pidFile, String(early));
    // Removed right after the spawn: the reaper usually cannot open the file at all.
    const r = reaper({ pidFile, dirs: [dir], graceMs: 0 });
    r.removeTrace();
    expect(await r.release()).toEqual({ killed: [early] });
    expect(isAlive(early)).toBe(false);
    expect(fs.existsSync(dir)).toBe(false);
    expect(readTrace(r.traceFile).problem).toContain("ENOENT");

    // Removed while the reaper has the file open.
    const second = sandbox();
    const late = await idler();
    writePid(second.pidFile, String(late));
    const opened = reaper({ pidFile: second.pidFile, dirs: [second.dir], graceMs: 0 });
    await waitForStep(opened, "known");
    opened.removeTrace();
    expect(await opened.release()).toEqual({ killed: [late] });
    expect(fs.existsSync(second.dir)).toBe(false);
  });

  it("DG-C7 한도를 넘기면 확인한 reaper·대상 상태와 어디까지 갔는지를 담아 던진다", async () => {
    const { pidFile, dir } = sandbox();
    const stuck = await idler({ ignoreTerm: true });
    writePid(pidFile, String(stuck));
    // SIGKILL is far away, so the reaper is certainly still waiting for the target.
    const r = reaper({ pidFile, dirs: [dir], graceMs: 60_000, termGraceMs: 60_000 });
    r.handOff();
    await waitForStep(r, "sigterm");

    const startedAt = performance.now();
    const message = await r.release(300).then(
      () => "reaper 가 끝났다",
      (error: unknown) => String(error),
    );
    // 300ms + at most 5s for the diagnosis; the rest is slack for a loaded machine.
    expect(performance.now() - startedAt).toBeLessThan(10_000);
    expect(isAlive(r.pid)).toBe(true);
    expect(message).toContain(`sandbox reaper ${String(r.pid)} still running after 300ms`);
    expect(message).toMatch(/worker timer late by \d+ms/);
    expect(message).toContain("exit handled during diagnosis: no");
    // Same start time as the reaper remembered — both read it in the same locale.
    expect(message).toContain(`target ${String(stuck)}: alive (`);
    expect(message).toMatch(new RegExp(`\\+\\d+ms sigterm \\{"pid":${String(stuck)}\\}`));

    // The failed wait did not stop the cleanup.
    process.kill(stuck, "SIGKILL");
    expect(await r.release()).toEqual({ killed: [stuck] });
    expect(fs.existsSync(dir)).toBe(false);
  });
});
