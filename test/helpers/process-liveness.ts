/**
 * 테스트가 띄운 프로세스가 살아 있는지 보는 도우미 (T-2052). 신호 0 만 보낸다 — 프로세스를 끝내지 않는다.
 * 리눅스의 좀비는 끝난 것이다 — 거두기를 기다릴 뿐이고, 컨테이너의 PID 1 은 몇 초 뒤에 거두기도 한다.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolveBin } from "./git-env.js";

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return !isZombie(pid);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

/** 읽지 못하면 좀비가 아니라고 본다. 첫 스레드만 끝난 프로세스도 `Z` 로 보이므로 스레드 수까지 본다. */
function isZombie(pid: number): boolean {
  if (process.platform !== "linux") return false;
  try {
    const status = readFileSync(`/proc/${String(pid)}/status`, "utf8");
    return /^State:\s+Z/m.test(status) && /^Threads:\s+[01]$/m.test(status);
  } catch {
    return false;
  }
}

/** `check` 가 참이 될 때까지 기다린다. 시간이 다 되면 거짓. */
export async function eventually(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return true;
}

/** 끝낸 프로세스가 2초 안에 사라졌는가. */
export const isGone = (pid: number): Promise<boolean> => eventually(() => !isAlive(pid), 2_000);

/** 명령이 `echo $! > 파일` 로 적은 pid. 준비됐다는 신호도 겸한다. */
export async function readPid(file: string): Promise<number> {
  const read = (): string => (existsSync(file) ? readFileSync(file, "utf8") : "");
  if (!(await eventually(() => /^\d+\n/.test(read()), 20_000))) throw new Error(`pid 가 적히지 않았다: ${file}`);
  return Number(read().trim());
}

export function pgidOf(pid: number): number {
  return Number(execFileSync(resolveBin("ps"), ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim());
}

/** 테스트가 띄운 pid 만 정리한다. */
export function reap(pids: Iterable<number>): void {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
}
