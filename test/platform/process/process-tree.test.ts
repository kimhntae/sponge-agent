/**
 * 명령이 띄운 것을 모두 끝낸다 — 대상 고르기(순수)와 실제 종료 (T-2052, 합격선 T1~T9).
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { endProcessTree, parseProcessTable, planTreeKill, type ProcessRow } from "../../../src/platform/process/process-tree.js";
import { isGone, readPid, reap } from "../../helpers/process-liveness.js";

const row = (pid: number, ppid: number, pgid: number): ProcessRow => ({ pid, ppid, pgid });
/** 부른 쪽(900)·PID 0/1·형제 명령(700 그룹) — 언제나 표에 있고 언제나 대상이 아니다. */
const others = [row(0, 0, 0), row(1, 0, 1), row(900, 1, 900), row(700, 900, 700), row(701, 700, 700)];
const plan = (rows: readonly ProcessRow[], ended = false) => {
  const made = planTreeKill([...others, ...rows], { pid: 100, ended });
  return { group: made.group, pids: [...made.pids].sort((a, b) => a - b) };
};

describe("parseProcessTable", () => {
  it("T1 앞 공백·빈 줄·숫자가 아닌 줄이 섞여도 올바른 줄만 읽는다", () => {
    expect(parseProcessTable("    1     0     1\n\n  PID PPID PGID\n12 x 3\n  200   100   100  \n1 2\n")).toEqual([
      row(1, 0, 1),
      row(200, 100, 100),
    ]);
  });
});

describe("planTreeKill", () => {
  it("T2 T5 자식·손자가 같은 그룹이면 그룹 하나가 대상이다 — 부른 쪽·PID 0/1·형제는 아니다", () => {
    expect(plan([row(100, 900, 100), row(101, 100, 100), row(102, 101, 100)])).toEqual({ group: true, pids: [] });
  });

  it("T3 다른 그룹으로 떠난 자식과 그 손자도 대상이다", () => {
    expect(plan([row(100, 900, 100), row(101, 100, 101), row(102, 101, 101)])).toEqual({ group: true, pids: [101, 102] });
  });

  it("T3 떠난 자식이 이끄는 그룹에서 부모가 먼저 끝난 구성원도 대상이다", () => {
    expect(plan([row(100, 900, 100), row(101, 100, 101), row(103, 1, 101)])).toEqual({ group: true, pids: [101, 103] });
  });

  it("T4 본체가 이미 끝났어도 그룹에 남은 배경 프로세스와 그 밑에서 떠난 자식을 찾는다", () => {
    expect(plan([row(101, 1, 100), row(102, 101, 102)], true)).toEqual({ group: true, pids: [102] });
  });

  it("T6 본체가 자기 그룹의 우두머리가 아니면 그룹 신호를 보내지 않는다 — 부른 쪽의 그룹이다", () => {
    expect(plan([row(100, 900, 900), row(101, 100, 900)])).toEqual({ group: false, pids: [100, 101] });
  });

  it("T7 본체가 끝난 뒤 같은 번호의 새 프로세스가 보이면 그것도 그 그룹도 대상이 아니다", () => {
    expect(plan([row(100, 1, 100), row(101, 100, 100)], true)).toEqual({ group: false, pids: [] });
  });
});

describe.runIf(process.platform !== "win32")("endProcessTree — 표를 못 읽을 때", () => {
  let dir: string;
  const started: number[] = [];
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "sponge-tree-"));
  });
  afterEach(() => {
    reap(started.splice(0));
    rmSync(dir, { recursive: true, force: true });
  });

  async function startWithChild(): Promise<{ root: number; child: number }> {
    const file = path.join(dir, "pid");
    const proc = spawn("/bin/sh", ["-c", `sleep 30 & echo $! > '${file}'; wait`], { stdio: "ignore", detached: true });
    started.push(proc.pid!);
    const child = await readPid(file);
    started.push(child);
    return { root: proc.pid!, child };
  }

  it("T8 표 읽기가 실패해도 던지지 않고 그룹을 끝낸다", async () => {
    const { root, child } = await startWithChild();
    await endProcessTree({ pid: root, ended: false }, { readTable: () => Promise.reject(new Error("no ps")) });
    expect(await isGone(child)).toBe(true);
    expect(await isGone(root)).toBe(true);
  }, 30_000);

  it("T9 표 읽기가 끝나지 않아도 3초 안에 그룹을 끝낸다", async () => {
    const { root, child } = await startWithChild();
    const from = performance.now();
    await endProcessTree({ pid: root, ended: false }, { readTable: () => new Promise(() => undefined) });
    expect(performance.now() - from).toBeLessThan(3_000);
    expect(await isGone(child)).toBe(true);
  }, 30_000);
});
