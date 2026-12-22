/**
 * 프로그램 하나를 진짜 터미널(tmux)에서 돌리고 화면을 읽고 키를 누르는 도우미.
 *
 * 무엇을 돌리는지는 모른다 — sponge 를 부르는 길은 막음이 선 `service-harness.ts` 의 `Box.terminal()` 하나다. 그래서 이 파일은 어느
 * 기계에서나 시험할 수 있다(`terminal.test.ts`).
 * 화면 프로그램은 같은 자리를 다시 그린다. 받은 바이트가 아니라 **지금 보이는 글**을 봐야 해서 터미널 에뮬레이터를 쓴다.
 * 터미널마다 자기 소켓의 tmux 서버를 띄운다 — 사용자의 tmux 와 섞이지 않고, 자식이 넘겨준 env 를 그대로 받는다.
 */
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveBin } from "../helpers/git-env.js";

const TMUX = resolveBin("tmux");
export const TMUX_INSTALLED = path.isAbsolute(TMUX);

/** CI 표지가 남으면 Ink 는 화면을 다시 그리지 않고 끝에 한 번만 쓴다. vitest 가 넣은 값도 자식의 것이 아니다. */
const TEST_RUN_ENV = /^(CI|CONTINUOUS_INTEGRATION|NODE_ENV|TMUX|TMUX_PANE|COLORTERM|FORCE_COLOR|NO_COLOR)$|^(CI|GITHUB|RUNNER|VITEST)_|^VITEST$/;

/** 끝난 프로그램의 화면과 종료 코드를 읽을 수 있게 창을 남긴다. */
const TMUX_CONF = ["set -g remain-on-exit on", 'set -g default-terminal "tmux-256color"', "set -g status off", "set -g history-limit 20000", ""].join("\n");

export interface TerminalOptions {
  readonly command: readonly [string, ...string[]];
  readonly env: NodeJS.ProcessEnv;
  readonly columns?: number;
  readonly rows?: number;
}

export type Key = "Enter" | "Escape" | "Up" | "Down" | "Space" | "C-c";

export interface Terminal {
  /** 지금 보이는 글. 끝난 프로그램의 화면은 tmux 가 끝났다는 줄을 붙이며 밀어 올린다 — 그때는 `transcript` 로 읽는다. */
  screen(): Promise<string>;
  /** 흘러간 줄까지 — "그동안 한 번도 나오지 않았다" 는 여기서 본다. 색을 함께 보려면 `colors`. */
  transcript(options?: { readonly colors?: boolean }): Promise<string>;
  /** 그 글이 화면에 보일 때까지. 보인 화면을 준다. */
  waitFor(wanted: string | RegExp, limitMs?: number): Promise<string>;
  type(text: string): Promise<void>;
  press(key: Key): Promise<void>;
  /** 프로그램이 끝날 때까지 — 종료 코드. */
  exit(limitMs?: number): Promise<number>;
  close(): Promise<void>;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function tmux(args: readonly string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(TMUX, [...args], { encoding: "utf-8", timeout: 20_000, maxBuffer: 16 * 1024 * 1024, ...(env ? { env } : {}) }, (error, stdout, stderr) => {
      if (error === null) resolve(stdout);
      else reject(new Error(`tmux ${args.slice(2, 5).join(" ")} 실패: ${stderr.trim() || error.message}`));
    });
  });
}

/** `read` 가 값을 낼 때까지. 못 얻으면 무엇을 기다렸는지와 그때의 화면을 말한다. `what` 은 던지는 때에 묻는다. */
async function wait<T>(what: () => string, limitMs: number, read: () => Promise<T | undefined>, screen: () => Promise<string>): Promise<T> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`${String(limitMs / 1000)}초 안에 ${what()}\n── 마지막 화면\n${(await screen()).trimEnd()}`);
    await pause(100);
  }
}

/**
 * `pane` 이 주는 `"<pane_dead> <pane_dead_status>"` 에서 종료 코드가 나올 때까지.
 * tmux 는 터미널이 닫히면 죽음 표시를 세우고, SIGCHLD 를 받아 자식을 거둔 뒤에야 상태 칸을 채운다 — 빈 칸은 아직 끝나지 않은 것과
 * 같이 기다린다. 리눅스의 3.6 전 tmux 는 그 신호를 잃을 수 있다: 터미널을 닫으며 부르는 libutempter 가 잠깐 SIGCHLD 를 기본 처리로
 * 돌려, 그 사이에 끝난 자식은 거두지 않은 채 남고 칸이 영영 빈다. 그래서 빈 칸을 볼 때마다 `reap` 으로 다시 거두게 한다.
 * 신호로 끝난 프로그램은 칸이 끝내 비므로, 제한에 걸리면 그 둘을 갈라 말한다.
 */
export function exitCode(pane: () => Promise<string>, reap: () => Promise<void>, screen: () => Promise<string>, limitMs: number): Promise<number> {
  let dead = false;
  return wait(
    () => (dead ? "끝났지만 종료 코드가 없다 (신호로 끝났을 수 있다)" : "끝나지 않았다"),
    limitMs,
    async () => {
      const [flag, status] = (await pane()).trim().split(" ");
      dead = flag === "1";
      if (dead && status) return Number(status);
      if (dead) await reap();
      return undefined;
    },
    screen,
  );
}

export async function openTerminal({ command, env, columns = 120, rows = 50 }: TerminalOptions): Promise<Terminal> {
  if (!TMUX_INSTALLED) throw new Error("tmux 가 없다 — 화면 시험은 tmux 로 터미널을 띄운다 (macOS: brew install tmux)");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-"));
  const conf = path.join(home, "tmux.conf");
  fs.writeFileSync(conf, TMUX_CONF);
  const socket = `terminal-${crypto.randomBytes(6).toString("hex")}`;
  const call = (...args: string[]): Promise<string> => tmux(["-L", socket, ...args]);
  const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !TEST_RUN_ENV.test(name)));

  // `-u`: 러너의 로캘이 무엇이든 글을 UTF-8 로 다룬다. 명령을 인자 여럿으로 주면 tmux 는 셸을 거치지 않는다.
  const [file, ...args] = command;
  const size = ["-x", String(columns), "-y", String(rows)];
  try {
    await tmux(["-L", socket, "-u", "-f", conf, "new-session", "-d", "-s", "t", ...size, "/usr/bin/env", file, ...args], { TERM: "xterm-256color", ...childEnv });
  } catch (error) {
    fs.rmSync(home, { recursive: true, force: true });
    throw error;
  }

  const screen = (): Promise<string> => call("capture-pane", "-p", "-t", "t");
  const pane = (): Promise<string> => call("display-message", "-p", "-t", "t", "#{pane_dead} #{pane_dead_status}");
  // tmux 3.6 이 스스로 하는 것과 같다. 서버는 기다리지 않고 거두므로 여러 번 받아도, 거둘 자식이 없어도 그대로다.
  const reap = async (): Promise<void> => {
    process.kill(Number(await call("display-message", "-p", "-t", "t", "#{pid}")), "SIGCHLD");
  };
  let closed = false;
  return {
    screen,
    transcript: ({ colors = false } = {}) => call("capture-pane", "-p", "-S", "-", ...(colors ? ["-e"] : []), "-t", "t"),
    async waitFor(wanted, limitMs = 20_000) {
      const seen = await wait(() => `화면에 나오지 않았다: ${String(wanted)}`, limitMs, async () => {
        const now = await screen();
        return (typeof wanted === "string" ? now.includes(wanted) : wanted.test(now)) ? now : undefined;
      }, screen);
      // 글이 그려진 뒤에 그 화면이 키를 듣기 시작한다.
      await pause(300);
      return seen;
    },
    async type(text) {
      for (const letter of text) {
        await call("send-keys", "-t", "t", "-l", letter);
        await pause(40);
      }
    },
    async press(key) {
      await call("send-keys", "-t", "t", key);
      await pause(100);
    },
    exit: (limitMs = 20_000) => exitCode(pane, reap, screen, limitMs),
    async close() {
      if (closed) return;
      closed = true;
      await call("kill-server");
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}
