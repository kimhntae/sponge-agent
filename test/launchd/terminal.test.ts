/** 터미널 도우미(T-2140) — 작은 node 프로그램을 돌려 본다. tmux 가 없는 기계에서는 건너뛴다. */
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveBin } from "../helpers/git-env.js";
import { isAlive } from "../helpers/process-liveness.js";
import { TMUX_INSTALLED, exitCode, openTerminal, type Terminal } from "./terminal.js";

const opened: Terminal[] = [];
async function node(script: string, more: { env?: NodeJS.ProcessEnv; columns?: number; rows?: number } = {}): Promise<Terminal> {
  const { env = process.env, ...size } = more;
  const terminal = await openTerminal({ command: [process.execPath, "-e", script], env, ...size });
  opened.push(terminal);
  return terminal;
}

afterEach(async () => {
  for (const terminal of opened.splice(0)) await terminal.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** 터미널을 먼저 놓고 0.5초 뒤에 끝난다 — 죽음 표시가 종료보다 먼저 선다. */
const LETS_GO_FIRST = ["/bin/sh", "-c", "trap '' HUP; exec </dev/null >/dev/null 2>&1; sleep 0.5; exit 5"] as const;
async function letsGoFirst(): Promise<Terminal> {
  const terminal = await openTerminal({ command: LETS_GO_FIRST, env: process.env });
  opened.push(terminal);
  return terminal;
}

describe.skipIf(!TMUX_INSTALLED)("터미널 도우미", () => {
  it("U1 글이 다 그려질 때까지 기다리고, 그 뒤에 누른 키가 그대로 닿는다", async () => {
    const terminal = await node(`
      process.stdout.write("이름을 ");
      setTimeout(() => {
        process.stdout.write("넣으세요: ");
        process.stdin.once("data", (line) => { console.log("받음<" + String(line).trim() + ">"); process.exit(0); });
      }, 700);`);
    expect(await terminal.waitFor("이름을 넣으세요:")).toContain("이름을 넣으세요:");
    await terminal.type("/exit 한글");
    await terminal.press("Enter");
    await terminal.waitFor("받음</exit 한글>");
    expect(await terminal.exit()).toBe(0);
  });

  it("U2 지워진 글은 화면에 없고, 흘러간 줄은 지나간 글에 남는다", async () => {
    const terminal = await node(`
      for (let i = 0; i < 40; i += 1) console.log("줄" + i + ".");
      process.stdout.write("지울 글");
      setTimeout(() => { process.stdout.write("\\r\\x1b[2K다시 그린 글"); setInterval(() => {}, 1000); }, 300);`, { rows: 10 });
    const screen = await terminal.waitFor("다시 그린 글");
    expect(screen).not.toContain("지울 글");
    expect(screen).not.toContain("줄0.");
    const all = await terminal.transcript();
    expect(all).toContain("줄0.");
    expect(all).not.toContain("지울 글");
  });

  it("U3 나오지 않으면 기다린 글과 마지막 화면을 말한다", async () => {
    const terminal = await node(`console.log("지금 화면"); setInterval(() => {}, 1000);`);
    await terminal.waitFor("지금 화면");
    await expect(terminal.waitFor("없는 글", 300)).rejects.toThrow(/없는 글[\s\S]*지금 화면/);
    await expect(terminal.exit(300)).rejects.toThrow(/끝나지 않았다[\s\S]*지금 화면/);
  });

  it("U4 닫으면 프로그램도 서버도 남지 않고, 두 번 닫아도 된다", async () => {
    const terminal = await node(`console.log("pid=" + process.pid + ";"); setInterval(() => {}, 1000);`);
    const pid = Number(/pid=(\d+);/.exec(await terminal.waitFor(/pid=\d+;/))![1]);
    expect(isAlive(pid)).toBe(true);
    await terminal.close();
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), 5_000);
    await expect(terminal.screen()).rejects.toThrow(/tmux/);
    await terminal.close();
  });

  it("U5 종료 코드와 stderr 글을 끝난 뒤에도 읽는다", async () => {
    const terminal = await node(`console.error("오류 글"); process.exitCode = 3;`);
    expect(await terminal.exit()).toBe(3);
    expect(await terminal.transcript()).toContain("오류 글");
  });

  it("U6 CI 표지는 넘기지 않고 나머지 env 와 크기는 그대로 넘긴다", async () => {
    vi.stubEnv("CI", "true");
    vi.stubEnv("GITHUB_ACTIONS", "true");
    vi.stubEnv("RUNNER_OS", "macOS");
    const terminal = await node(
      `const e = process.env; console.log([e.CI, e.GITHUB_ACTIONS, e.RUNNER_OS, e.VITEST, e.KEPT, process.stdout.columns, process.stdout.rows, process.stdout.getColorDepth() >= 8].join("|") + ";");`,
      { env: { ...process.env, KEPT: "a b" }, columns: 91, rows: 17 },
    );
    expect(await terminal.exit()).toBe(0);
    expect(await terminal.transcript()).toContain("||||a b|91|17|true;");
  });

  it("U16 신호로 끝난 프로그램은 종료 코드가 없다고 말한다", async () => {
    const terminal = await node(`process.kill(process.pid, "SIGKILL"); setInterval(() => {}, 1000);`);
    await expect(terminal.exit(2_000)).rejects.toThrow(/종료 코드가 없/);
  });

  it("U17 터미널을 먼저 놓고 나중에 끝나도 진짜 종료 코드를 읽는다", async () => {
    expect(await (await letsGoFirst()).exit()).toBe(5);
  });

  // macOS 의 tmux 는 3.6 이후라 이 길이 없어도 통과한다 — 신호가 맞는 곳에 가는지는 리눅스에서 본다.
  it.runIf(process.platform === "linux")("U18 상태 칸이 비면 자기 tmux 서버에만 SIGCHLD 를 보낸다", async () => {
    const kill = vi.spyOn(process, "kill");
    const terminal = await letsGoFirst();
    expect(await terminal.exit()).toBe(5);
    const sent = kill.mock.calls.filter(([, signal]) => signal === "SIGCHLD").map(([pid]) => pid);
    expect(new Set(sent).size).toBe(1);
    expect(execFileSync(resolveBin("ps"), ["-o", "comm=", "-p", String(sent[0])], { encoding: "utf-8" })).toContain("tmux");
  });
});

// 죽음 표시와 상태 칸이 차는 순서는 부하에 달려 있어, 읽은 줄을 정해 주고 본다. 마지막 줄은 되풀이한다.
describe("종료 코드 대기", () => {
  function scripted(...lines: string[]) {
    let reads = 0;
    return {
      pane: async (): Promise<string> => lines[Math.min(reads++, lines.length - 1)]!,
      reads: () => reads,
    };
  }
  /** `needed` 번 거두게 한 뒤에야 상태 칸이 찬다. */
  function lostSignal(needed: number, filled: string) {
    const reap = vi.fn(async () => {});
    return { reap, pane: async (): Promise<string> => (reap.mock.calls.length >= needed ? filled : "1 ") };
  }
  const nothing = async (): Promise<void> => {};
  const screen = async (): Promise<string> => "화면-표지";
  const failure = (lines: string[], reap = nothing): Promise<string> =>
    exitCode(scripted(...lines).pane, reap, screen, 300).then(
      (code) => `끝남 ${String(code)}`,
      (error: Error) => error.message,
    );

  it("U8 죽음 표시만 서고 상태 칸이 비면 채워질 때까지 기다린다", async () => {
    const script = scripted("0 ", "1 ", "1", "1 3\n");
    expect(await exitCode(script.pane, nothing, screen, 5_000)).toBe(3);
    expect(script.reads()).toBe(4);
  });

  it("U9 늦게 찬 종료 코드가 0 이어도 읽는다", async () => {
    const script = scripted("1 \n", "1 0");
    expect(await exitCode(script.pane, nothing, screen, 5_000)).toBe(0);
    expect(script.reads()).toBe(2);
  });

  it("U10 끝났는데 상태 칸이 끝내 비면 종료 코드가 없다고 말한다", async () => {
    const reap = vi.fn(nothing);
    const message = await failure(["0 ", "1 "], reap);
    expect(message).toMatch(/종료 코드가 없[\s\S]*화면-표지/);
    expect(message).not.toContain("끝나지 않");
    expect(reap).toHaveBeenCalled();
  });

  it("U11 끝나지 않으면 끝나지 않았다고 말한다", async () => {
    const reap = vi.fn(nothing);
    const message = await failure(["0 "], reap);
    expect(message).toMatch(/끝나지 않[\s\S]*화면-표지/);
    expect(message).not.toContain("종료 코드가 없");
    expect(reap).not.toHaveBeenCalled();
  });

  it("U12 상태 칸이 빈 적이 없으면 거두게 하지 않는다", async () => {
    const reap = vi.fn(nothing);
    expect(await exitCode(scripted("0 ", "0 ", "1 3").pane, reap, screen, 5_000)).toBe(3);
    expect(reap).not.toHaveBeenCalled();
  });

  it("U13 신호를 잃어 상태 칸이 비면 거두게 한 뒤에 읽는다", async () => {
    const { pane, reap } = lostSignal(1, "1 3");
    expect(await exitCode(pane, reap, screen, 5_000)).toBe(3);
    expect(reap).toHaveBeenCalled();
  });

  it("U14 한 번으로 차지 않으면 다시 거두게 한다", async () => {
    const { pane, reap } = lostSignal(2, "1 0");
    expect(await exitCode(pane, reap, screen, 5_000)).toBe(0);
    expect(reap).toHaveBeenCalledTimes(2);
  });

  it("U15 거두게 하다 난 오류는 그대로 드러난다", async () => {
    expect(await failure(["1 "], () => Promise.reject(new Error("거두기 실패")))).toBe("거두기 실패");
  });
});

it.runIf(!TMUX_INSTALLED)("U7 tmux 가 없으면 무엇이 없는지 말한다", async () => {
  await expect(openTerminal({ command: ["true"], env: {} })).rejects.toThrow(/tmux 가 없다/);
});
