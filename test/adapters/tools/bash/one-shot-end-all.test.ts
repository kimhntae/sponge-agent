/**
 * 한 번 실행이 시간 제한·중단에 걸리면 결과가 바로 오고 띄운 것이 남지 않는다 — 실제 프로세스 (T-2052, 합격선 O1~O8).
 *
 * 남는 자식은 30초를 산다. 고치기 전에는 결과가 그 수명을 기다렸으므로 10초 상한이면 두 동작이 갈리고,
 * 부하가 높아도 흔들리지 않는다. 얼마나 빨리 오는지는 여기서 보지 않는다(따로 쟀다).
 */
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runOneShot } from "../../../../src/adapters/tools/bash/one-shot.js";
import type { AwakeTimer } from "../../../../src/platform/clock/wake-signal.js";
import { isAlive, isGone, readPid, reap } from "../../../helpers/process-liveness.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";

const TIMEOUT_MARK = "[timeout — the command exceeded the time limit]";
const LEFT_BEHIND = "[a process started by this command left its process group and may still be running]";
const SOON_MS = 10_000;

describe.runIf(process.platform === "darwin")("T-2052 runOneShot — 제한·중단 뒤의 정리 (macOS seatbelt)", () => {
  let f: SharedZoneFixture;
  const started: number[] = [];
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => {
    reap(started.splice(0));
    f.cleanup();
  });

  function run(command: string) {
    let fire = (): void => undefined;
    const timer: AwakeTimer = {
      awakeTimeout: (_ms, fn) => {
        fire = fn;
        return () => undefined;
      },
    };
    const abort = new AbortController();
    const result = runOneShot({ backend: "macos-seatbelt", spec: f.boundary({ trust: "live-owner" }).spec }, command, {
      cwd: f.projectDir,
      timeoutMs: 60_000,
      signal: abort.signal,
      awakeTimer: timer,
    });
    result.catch(() => undefined); // 기다리기 전에 거부돼도 처리되지 않은 거부가 되지 않게
    return { result, fire: () => fire(), abort: () => abort.abort() };
  }

  async function pid(): Promise<number> {
    const value = await readPid(path.join(f.projectDir, "pids"));
    started.push(value);
    return value;
  }

  async function timed<T>(work: Promise<T>): Promise<T> {
    const from = performance.now();
    const value = await work;
    expect(performance.now() - from).toBeLessThan(SOON_MS);
    return value;
  }

  it("O1 자식이 출력을 쥐어도 결과가 바로 오고 자식이 사라진다", async () => {
    const r = run("echo before; sleep 30 & echo $! > pids; sleep 30; :");
    const child = await pid();
    r.fire();
    const out = await timed(r.result);
    expect(out.stdout).toContain("before");
    expect(out.stderr).toContain(TIMEOUT_MARK);
    expect(out.stderr).not.toContain(LEFT_BEHIND);
    expect(out.exitCode).not.toBe(0);
    expect(await isGone(child)).toBe(true);
  }, 60_000);

  it("O2 setsid 로 그룹을 떠난 자식도 끝내고, 남은 프로세스 문장은 없다", async () => {
    const r = run(`perl -MPOSIX -e 'setsid; open F, ">pids"; print F "$$\\n"; close F; exec "sleep", "30"' & sleep 30; :`);
    const child = await pid();
    r.fire();
    const out = await timed(r.result);
    expect(out.stderr).not.toContain(LEFT_BEHIND);
    expect(await isGone(child)).toBe(true);
  }, 60_000);

  it("O3 본체가 0 으로 끝나고 배경만 제한에 걸리면 종료 코드는 0, 표식은 붙는다", async () => {
    const r = run("sleep 30 & echo $! > pids; exit 0");
    const child = await pid();
    r.fire();
    const out = await timed(r.result);
    expect(out.exitCode).toBe(0);
    expect(out.stderr).toContain(TIMEOUT_MARK);
    expect(await isGone(child)).toBe(true);
  }, 60_000);

  it("O4 스스로 떨어져 나간 데몬이 출력을 쥐면 기다리지 않고, 남았을 수 있다고 적는다", async () => {
    const r = run(`perl -MPOSIX -e 'fork and exit; setsid; fork and exit; open F, ">pids"; print F "$$\\n"; close F; exec "sleep", "30"'; sleep 30; :`);
    const daemon = await pid();
    r.fire();
    const out = await timed(r.result);
    expect(out.stderr.split(LEFT_BEHIND)).toHaveLength(2);
    expect(isAlive(daemon)).toBe(true);
  }, 60_000);

  it("O5 신호를 무시하며 계속 쓰는 명령도 바로 끝나고 앞부분이 남는다", async () => {
    const r = run("trap '' TERM INT; echo before; echo $$ > pids; while :; do echo x; done");
    await pid();
    r.fire();
    const out = await timed(r.result);
    expect(out.stdout.startsWith("before\n")).toBe(true);
    expect(out.stderr).toContain(TIMEOUT_MARK);
  }, 60_000);

  it("O6 제한 전에는 배경 출력까지 기다린다 — 종료 코드·출력 그대로, 표식 없음", async () => {
    const out = await run("(sleep 1; echo late) & echo now; exit 3").result;
    expect(out.exitCode).toBe(3);
    expect(out.stdout).toBe("now\nlate\n");
    expect(out.stderr).toBe("");
  }, 60_000);

  it("O7 자식 없는 명령은 그대로다", async () => {
    const out = await run("printf ok").result;
    expect(out).toMatchObject({ stdout: "ok", stderr: "", exitCode: 0 });
  }, 60_000);

  it("O8 중단하면 바로 AbortError 로 거부되고 자식이 사라진다", async () => {
    const r = run("sleep 30 & echo $! > pids; sleep 30; :");
    const child = await pid();
    r.abort();
    await timed(expect(r.result).rejects.toMatchObject({ name: "AbortError" }));
    expect(await isGone(child)).toBe(true);
  }, 60_000);
});
