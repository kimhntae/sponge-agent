/**
 * 명령이 띄운 것을 모두 끝낸다 — 대상 고르기(순수)와 실제 종료 (T-2052, 합격선 T1~T9).
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { endProcessTree, parseProcessTable, planTreeKill, whenTreeGone, type ProcessRow } from "../../../src/platform/process/process-tree.js";
import { isAlive, isGone, readPid, reap } from "../../helpers/process-liveness.js";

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

  it("G1 끝낸 대상을 돌려주고, whenTreeGone 이 참인 순간 모두 사라져 있다", async () => {
    const { root, child } = await startWithChild();
    const tree = await endProcessTree({ pid: root, ended: false });
    expect(tree).toMatchObject({ pgid: root, tableRead: true });
    expect(await whenTreeGone(tree, 1_000)).toBe(true);
    expect([isAlive(root), isAlive(child)]).toEqual([false, false]);
  }, 30_000);

  it("G2 살아 있는 그룹·프로세스는 한도까지 보고 거짓이다", async () => {
    const { root, child } = await startWithChild();
    for (const tree of [
      { pgid: root, pids: [], tableRead: true },
      { pgid: null, pids: [child], tableRead: true },
    ]) {
      const from = performance.now();
      expect(await whenTreeGone(tree, 300)).toBe(false);
      const took = performance.now() - from;
      expect(took).toBeGreaterThanOrEqual(295);
      expect(took).toBeLessThan(1_000);
    }
  }, 30_000);

  it("G5 표를 읽지 못했으면 그룹이 사라져도 거짓이다 — 그룹을 떠난 것을 모른다", async () => {
    for (const readTable of [() => Promise.reject(new Error("no ps")), () => new Promise<string>(() => undefined)]) {
      rmSync(path.join(dir, "pid"), { force: true });
      const { root, child } = await startWithChild();
      const from = performance.now();
      const tree = await endProcessTree({ pid: root, ended: false }, { readTable });
      expect(tree.tableRead).toBe(false);
      expect(await whenTreeGone(tree, 1_000)).toBe(false);
      expect(performance.now() - from).toBeLessThan(3_000);
      expect(await isGone(child)).toBe(true);
    }
  }, 30_000);
});

describe.runIf(process.platform !== "win32")("endProcessTree — 본체가 이미 끝났을 때 (T-2386)", () => {
  let dir: string;
  const started: number[] = [];
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "sponge-tree-ended-"));
  });
  afterEach(() => {
    reap(started.splice(0));
    rmSync(dir, { recursive: true, force: true });
  });

  async function endedRoot(script: string): Promise<number> {
    const proc = spawn("/bin/sh", ["-c", script], { stdio: "ignore", detached: true });
    await new Promise((resolve) => proc.once("exit", resolve));
    return proc.pid!;
  }

  async function endedWithChild(): Promise<{ root: number; child: number }> {
    const file = path.join(dir, "pid");
    const root = await endedRoot(`sleep 30 & echo $! > '${file}'`);
    const child = await readPid(file);
    started.push(child);
    return { root, child };
  }

  it("PM-34 E1 그룹에 남은 배경 프로세스를 끝낸다", async () => {
    const { root, child } = await endedWithChild();
    const tree = await endProcessTree({ pid: root, ended: true });
    expect(tree).toMatchObject({ pgid: root, tableRead: true });
    expect(await whenTreeGone(tree, 1_000)).toBe(true);
    expect(isAlive(child)).toBe(false);
  }, 30_000);

  it("E2 그룹이 비었으면 표를 읽지 않고 끝낼 것이 없다고 답한다", async () => {
    const root = await endedRoot("exit 0");
    let reads = 0;
    const readTable = (): Promise<string> => {
      reads += 1;
      return Promise.reject(new Error("no ps"));
    };
    const tree = await endProcessTree({ pid: root, ended: true }, { readTable });
    expect(tree).toEqual({ pgid: null, pids: [], tableRead: true });
    expect(reads).toBe(0);
    expect(await whenTreeGone(tree, 0)).toBe(true);
  }, 30_000);

  it("PM-34 E3 남은 것이 있는데 표를 못 읽으면 모두 끝났다고 하지 않는다", async () => {
    const { root, child } = await endedWithChild();
    const tree = await endProcessTree({ pid: root, ended: true }, { readTable: () => Promise.reject(new Error("no ps")) });
    expect(tree.tableRead).toBe(false);
    expect(await whenTreeGone(tree, 1_000)).toBe(false);
    expect(await isGone(child)).toBe(true);
  }, 30_000);

  it("E4 그룹의 신호 0 이 EPERM 이면 비었다고 보지 않는다", async () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    });
    let reads = 0;
    try {
      await endProcessTree({ pid: 4_242, ended: true }, { readTable: () => ((reads += 1), Promise.resolve("")) });
    } finally {
      kill.mockRestore();
    }
    expect(reads).toBe(1);
  });

  it("E5 같은 번호를 받은 남의 프로세스와 그 그룹은 끝내지 않는다", async () => {
    const other = spawn("/bin/sleep", ["30"], { stdio: "ignore", detached: true });
    started.push(other.pid!);
    const tree = await endProcessTree({ pid: other.pid!, ended: true });
    expect(tree).toEqual({ pgid: null, pids: [], tableRead: true });
    expect(isAlive(other.pid!)).toBe(true);
  }, 30_000);
});

describe("whenTreeGone — 신호 0 의 답 읽기", () => {
  const failWith = (code: string) => Object.assign(new Error(code), { code });

  it.runIf(process.getuid?.() !== 0)("G3 다른 사용자의 프로세스(EPERM)는 사라진 것이 아니다", async () => {
    expect(await whenTreeGone({ pgid: null, pids: [1], tableRead: true }, 100)).toBe(false);
  });

  it("G4 EPERM 에서 바로 포기하지 않고 한도까지 다시 본다", async () => {
    const answers = ["EPERM", "EPERM", "ESRCH"];
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw failWith(answers.length > 1 ? answers.shift()! : answers[0]!);
    });
    try {
      expect(await whenTreeGone({ pgid: 4_242, pids: [], tableRead: true }, 5_000)).toBe(true);
      expect(kill.mock.calls).toEqual([[-4_242, 0], [-4_242, 0], [-4_242, 0]]);
      answers.splice(0, answers.length, "EPERM");
      expect(await whenTreeGone({ pgid: 4_242, pids: [], tableRead: true }, 100)).toBe(false);
    } finally {
      kill.mockRestore();
    }
  });

  it("G6 끝낼 것이 없었으면 바로 참이다", async () => {
    expect(await whenTreeGone({ pgid: null, pids: [], tableRead: true }, 0)).toBe(true);
  });
});

describe("whenTreeGone — 좀비는 끝난 것이다 (PM-34, T-2287)", () => {
  let dir: string;
  const started: number[] = [];
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "sponge-proc-"));
  });
  afterEach(() => {
    reap(started.splice(0));
    rmSync(dir, { recursive: true, force: true });
  });

  const GROUP = 4_242;
  type Entry = { readonly state: string; readonly pgid?: number; readonly threads?: number };
  /** `/proc/<pid>/stat` 모양 — 이름에 공백과 괄호가 들어도 상태를 바로 읽어야 한다. */
  const statLine = (pid: number, { state, pgid = GROUP, threads = 1 }: Entry): string =>
    `${pid} (a) Z (b) ${state} 1 ${pgid} ${pgid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 ${threads} 0 0\n`;

  /** 신호 0 은 늘 "있다"고 답하고, 상태는 가짜 `/proc` 에서 읽는다. 문자열은 그대로 쓰고 null 은 읽을 수 없는 자리다. */
  async function gone(entries: Record<number, Entry | string | null>, target: { pgid: number | null; pids: number[] }): Promise<boolean> {
    rmSync(dir, { recursive: true, force: true });
    for (const [pid, entry] of Object.entries(entries)) {
      const stat = path.join(dir, pid, "stat");
      if (entry === null) mkdirSync(stat, { recursive: true });
      else {
        mkdirSync(path.dirname(stat), { recursive: true });
        writeFileSync(stat, typeof entry === "string" ? entry : statLine(Number(pid), entry));
      }
    }
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      return await whenTreeGone({ ...target, tableRead: true }, 30, { procDir: dir });
    } finally {
      kill.mockRestore();
    }
  }
  const init: Entry = { state: "S", pgid: 1 };
  const group = { pgid: GROUP, pids: [] };

  it("PM-34 G7 남은 것이 모두 좀비면 끝난 것이다 — 그룹도 하나도", async () => {
    expect(await gone({ 1: init, 4243: { state: "Z" }, 4244: { state: "Z" }, 50: { state: "R", pgid: 50 } }, group)).toBe(true);
    expect(await gone({ 4243: { state: "Z" } }, { pgid: null, pids: [4_243] })).toBe(true);
  });

  it.each(["R", "S", "D", "T", "t"])("PM-34 G8 상태 %s 는 살아 있다 — 그룹에 좀비가 섞여 있어도", async (state) => {
    expect(await gone({ 1: init, 4243: { state: "Z" }, 4244: { state } }, group)).toBe(false);
    expect(await gone({ 4243: { state } }, { pgid: null, pids: [4_243] })).toBe(false);
  });

  it("PM-34 G9 상태를 읽지 못하면 살아 있다고 본다", async () => {
    const zombie: Entry = { state: "Z" };
    const single = { pgid: null, pids: [4_243] };
    // 읽기 실패 · 모양이 다른 글 · 구성원이 보이지 않음 · 남의 프로세스를 가린 /proc(PID 1 이 없다)
    expect(await gone({ 1: init, 4243: zombie, 4244: null }, group)).toBe(false);
    expect(await gone({ 1: init, 4243: zombie, 4244: "garbage" }, group)).toBe(false);
    expect(await gone({ 1: init }, group)).toBe(false);
    expect(await gone({ 4243: zombie }, group)).toBe(false);
    expect(await gone({}, single)).toBe(false);
    expect(await gone({ 4243: null }, single)).toBe(false);
    expect(await gone({ 4243: "4243 (sleep) Z" }, single)).toBe(false);
  });

  it("PM-34 G10 첫 스레드만 끝나고 다른 스레드가 도는 프로세스는 살아 있다", async () => {
    expect(await gone({ 1: init, 4243: { state: "Z", threads: 2 } }, group)).toBe(false);
    expect(await gone({ 4243: { state: "Z", threads: 2 } }, { pgid: null, pids: [4_243] })).toBe(false);
  });

  it.runIf(process.platform === "linux")("PM-34 G11 실제 프로세스 — 멈춘(T) 것은 살아 있고, 거두지 않은 좀비는 끝난 것이다", async () => {
    const file = path.join(dir, "pid");
    // `exec` 로 바뀐 sleep 은 자식을 거두지 않는다 — 자식은 끝난 뒤 좀비로 남는다.
    const parent = spawn("/bin/sh", ["-c", `sleep 30 & echo $! > '${file}'; exec sleep 30`], { stdio: "ignore", detached: true });
    started.push(parent.pid!);
    const child = await readPid(file);
    started.push(child);
    const tree = { pgid: null, pids: [child], tableRead: true };
    process.kill(child, "SIGSTOP");
    expect(await whenTreeGone(tree, 200)).toBe(false);
    process.kill(child, "SIGKILL");
    expect(await whenTreeGone(tree, 1_000)).toBe(true);
    expect(() => process.kill(child, 0)).not.toThrow();
    expect(await whenTreeGone({ pgid: parent.pid!, pids: [], tableRead: true }, 200)).toBe(false);
    // 리눅스가 아니면 상태를 읽지 않고 신호 0 의 답만 쓴다 — macOS 의 판정은 전과 같다.
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    try {
      expect(await whenTreeGone(tree, 100)).toBe(false);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  }, 30_000);
});
