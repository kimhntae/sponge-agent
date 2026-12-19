import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runLocalShell, type LocalShellResult, type RunLocalShellOptions } from "../../../src/platform/process/local-shell.js";
import type { StructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const linux = process.platform === "linux";
const fdCount = (): number => readdirSync("/proc/self/fd").length;

function makeLogger() {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
  logger.child.mockReturnValue(logger);
  return logger;
}

function exited(result: LocalShellResult): Extract<LocalShellResult, { kind: "exited" }> {
  if (result.kind !== "exited") throw new Error(`expected exited, got ${result.kind}`);
  return result;
}

describe("T-1047 runLocalShell", () => {
  let dir: string;
  let tmpRoot: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "local-shell-test-"));
    tmpRoot = mkdtempSync(path.join(dir, "tmp-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (command: string, extra: Partial<RunLocalShellOptions> = {}): Promise<LocalShellResult> =>
    runLocalShell(command, { cwd: dir, platform: "linux", tmpRoot, ...extra });

  const runHere = (command: string, extra: Partial<RunLocalShellOptions> = {}): Promise<LocalShellResult> =>
    run(command, { platform: process.platform, ...extra });

  it.skipIf(!linux)("L1 echo x > /dev/stderr 가 ENXIO 없이 stderr 로 온다", async () => {
    const r = exited(await run("echo x > /dev/stderr"));
    expect(r.stderr).toBe("x\n");
    expect(r.stderr).not.toContain("No such device");
    expect(r.code).toBe(0);
  });

  it.skipIf(!linux)("L1b /dev/stdout · /dev/fd/2 도 된다", async () => {
    const out = exited(await run("echo x > /dev/stdout"));
    expect(out.stdout).toBe("x\n");
    expect(out.code).toBe(0);
    const fd2 = exited(await run("echo x > /dev/fd/2"));
    expect(fd2.stderr).toBe("x\n");
    expect(fd2.code).toBe(0);
  });

  it.skipIf(!linux)("L2 stdout·stderr 를 나눠 받고 종료 코드를 준다", async () => {
    const r = exited(await run("echo out; echo err >&2; exit 3"));
    expect(r).toEqual({ kind: "exited", stdout: "out\n", stderr: "err\n", code: 3 });
  });

  it.skipIf(!linux)("L2b 셸이 먼저 끝나도 백그라운드가 스트림을 쥔 동안 기다려 늦은 출력까지 받는다", async () => {
    const r = exited(await run("(sleep 0.2; echo late) & echo early"));
    expect(r.stdout).toBe("early\nlate\n");
    expect(r.code).toBe(0);
  });

  it.skipIf(!linux)("L3 > /dev/stdout 을 두 번 해도 앞선 출력이 지워지지 않는다", async () => {
    const r = exited(await run("echo a > /dev/stdout; echo b > /dev/stdout"));
    expect(r.stdout).toBe("a\nb\n");
  });

  it.skipIf(!linux)("L4 명령의 fd 1·2 는 socket 이 아니라 FIFO 다", async () => {
    // A FIFO whose name was removed reads as "<path> (deleted)", not "pipe:[…]" (design §4).
    const r = exited(await run("test -p /proc/self/fd/1 && test -p /proc/self/fd/2 && echo fifo; readlink /proc/self/fd/1"));
    expect(r.stdout).toContain("fifo\n");
    expect(r.stdout).not.toContain("socket:");
  });

  it("L5 linux 가 아니면 mkfifo 를 부르지 않고 지금처럼 돈다", async () => {
    const logger = makeLogger();
    const r = exited(await run("echo hi", { platform: "darwin", mkfifo: "/nonexistent/should-not-run", logger: logger as unknown as StructuredLogger }));
    expect(r.stdout).toBe("hi\n");
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.skipIf(!linux)("L6 파이프를 못 만들면 socket 으로 그대로 돌고 cli.shell.pipe_fallback warn 1건", async () => {
    const logger = makeLogger();
    const r = exited(await run("echo hi; echo e >&2", { mkfifo: "/nonexistent/mkfifo", logger: logger as unknown as StructuredLogger }));
    expect(r).toEqual({ kind: "exited", stdout: "hi\n", stderr: "e\n", code: 0 });
    const fallbacks = logger.warn.mock.calls.filter((c) => c[0] === "cli.shell.pipe_fallback");
    expect(fallbacks).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it.skipIf(!linux)("L7 1MiB 넘는 stdout·stderr 를 동시에 써도 전부 받고 교착 없이 끝난다", async () => {
    const r = exited(await run("head -c 1500000 /dev/zero | tr '\\0' a & head -c 1300000 /dev/zero | tr '\\0' b >&2; wait"));
    expect(r.stdout.length).toBe(1_500_000);
    expect(r.stderr.length).toBe(1_300_000);
    expect(r.code).toBe(0);
  }, 20_000);

  it.skipIf(!linux)("L8 출력이 없는 명령은 빈 문자열과 0", async () => {
    expect(exited(await run("true"))).toEqual({ kind: "exited", stdout: "", stderr: "", code: 0 });
  });

  it.skipIf(!linux)("L9 없는 cwd 는 throw·미처리 error 없이 failed 로 끝나고 누수가 없다", async () => {
    const uncaught = vi.fn();
    process.on("uncaughtException", uncaught);
    try {
      const before = fdCount();
      const r = await run("echo never", { cwd: path.join(dir, "missing") });
      expect(r.kind).toBe("failed");
      if (r.kind === "failed") expect(r.message).not.toBe("");
      await new Promise((res) => setTimeout(res, 50));
      expect(fdCount()).toBe(before);
      expect(readdirSync(tmpRoot)).toEqual([]);
      expect(uncaught).not.toHaveBeenCalled();
    } finally {
      process.off("uncaughtException", uncaught);
    }
  });

  it("L9b socket 경로(darwin)도 없는 cwd 를 failed 로 돌려준다", async () => {
    const r = await run("echo never", { cwd: path.join(dir, "missing"), platform: "darwin" });
    expect(r.kind).toBe("failed");
  });

  it.skipIf(!linux)("L10 성공·대체 경로·비정상 종료·시작 실패 뒤 fd 와 임시 폴더가 남지 않는다", async () => {
    const before = fdCount();
    await run("echo ok");
    await run("echo ok", { mkfifo: "/nonexistent/mkfifo" });
    await run("echo bad >&2; exit 3");
    await run("echo never", { cwd: path.join(dir, "missing") });
    await new Promise((res) => setTimeout(res, 50));
    expect(fdCount()).toBe(before);
    expect(readdirSync(tmpRoot)).toEqual([]);
  });

  it("T-1067 S1 출력은 끝나기 전에 나오는 대로 onOutput 으로 온다", async () => {
    const chunks: string[] = [];
    const seenBeforeEnd: string[] = [];
    let onFirst: () => void = () => {};
    const firstSeen = new Promise<void>((res) => {
      onFirst = res;
    });
    const pending = runHere("echo first; sleep 1.2; echo second", {
      onOutput: (c) => {
        chunks.push(c);
        onFirst();
      },
    });
    // Observe right after the first chunk arrives (not after a fixed delay); bounded so a hang fails fast.
    await Promise.race([firstSeen, new Promise((res) => setTimeout(res, 10_000))]);
    seenBeforeEnd.push(...chunks);
    const r = exited(await pending);
    expect(seenBeforeEnd.join("")).toBe("first\n");
    expect(chunks.join("")).toBe("first\nsecond\n");
    expect(r.stdout).toBe("first\nsecond\n");
  });

  it("T-1067 S2 stdin 은 닫혀 있어 cat 이 바로 끝난다", async () => {
    const started = Date.now();
    const r = exited(await runHere("cat; echo done"));
    expect(r.stdout).toBe("done\n");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("T-1067 S3 signal 로 끊으면 셸의 자식까지 프로세스 그룹째 끝나고 aborted", async () => {
    const abort = new AbortController();
    const started = Date.now();
    let onBegin: () => void = () => {};
    const beginSeen = new Promise<void>((res) => {
      onBegin = res;
    });
    const pending = runHere("echo begin; sleep 30 & sleep 30; echo never", {
      signal: abort.signal,
      killGraceMs: 300,
      onOutput: (c) => {
        if (c.includes("begin")) onBegin();
      },
    });
    // Abort only after `begin` has arrived (not after a fixed delay); bounded so a hang fails fast.
    await Promise.race([beginSeen, new Promise((res) => setTimeout(res, 10_000))]);
    abort.abort();
    const r = await pending;
    expect(r.kind).toBe("aborted");
    if (r.kind === "aborted") expect(r.stdout).toBe("begin\n");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("T-1067 S4 이미 끊긴 signal 이면 곧바로 끝난다", async () => {
    const r = await runHere("sleep 30", { signal: AbortSignal.abort(), killGraceMs: 300 });
    expect(r.kind).toBe("aborted");
  });

  it("T-1067 S5 SIGTERM 을 무시해도 grace 뒤 SIGKILL 로 끝난다", async () => {
    const abort = new AbortController();
    const pending = runHere("trap '' TERM; sleep 30", { signal: abort.signal, killGraceMs: 300 });
    await new Promise((res) => setTimeout(res, 200));
    abort.abort();
    expect((await pending).kind).toBe("aborted");
  }, 10_000);
});
