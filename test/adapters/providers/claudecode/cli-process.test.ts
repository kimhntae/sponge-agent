import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";

// T-1918 — 한 `claude` 프로세스의 수명: stdout 을 줄로 나눠 지금 듣는 쪽 하나에 넘기고, 듣는 쪽이 없을 때의 줄·종료는
// 주인에게 알린다.

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

import { spawn } from "node:child_process";
import { PipelessChild, withoutUncaught } from "../../../helpers/pipeless-child.js";
import { CliProcess, type CliProcessListener } from "../../../../src/adapters/providers/claudecode/cli-process.js";

type Child = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: EventEmitter & { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
  kill: ReturnType<typeof vi.fn>;
};

let child: Child;
beforeEach(() => {
  child = new EventEmitter() as Child;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
  child.kill = vi.fn();
  vi.mocked(spawn).mockReset();
  vi.mocked(spawn).mockReturnValue(child as never);
});

function start() {
  const proc = new CliProcess({ args: ["-p"], cwd: "/proj", env: {} });
  const heard: string[] = [];
  const closes: Array<number | null> = [];
  const listener: CliProcessListener = {
    line: (l) => heard.push(l),
    close: (c) => closes.push(c),
    error: vi.fn(),
    inputError: vi.fn(),
  };
  proc.listen(listener);
  return { proc, heard, closes, listener };
}
const out = (s: string) => child.stdout.emit("data", Buffer.from(s, "utf8"));

/** Never called: the typecheck fails here if a spawn without a folder becomes possible again (T-2314). */
export const spawnWithoutFolder = (): CliProcess =>
  // @ts-expect-error -- `cwd` is required
  new CliProcess({ args: ["-p"], env: {} });

describe("CliProcess (T-1918)", () => {
  it("T-2314 받은 폴더를 spawn 의 cwd 로 적는다", () => {
    start();
    expect(vi.mocked(spawn).mock.calls[0]![2]).toMatchObject({ cwd: "/proj" });
  });

  it("W1 청크 경계에서 쪼개진 줄을 한 줄로 넘긴다", () => {
    const { heard } = start();
    out('{"a":');
    out('1}\n{"b":2}\n');
    expect(heard).toEqual(['{"a":1}', '{"b":2}']);
  });

  it("W2 한 청크의 여러 줄을 순서대로, 빈 줄은 빼고 넘긴다", () => {
    const { heard } = start();
    out("x\n\n  \ny\nz\n");
    expect(heard).toEqual(["x", "y", "z"]);
  });

  it("W3 개행 없이 끝난 마지막 줄은 정상 종료 때 close 앞에 넘기고, 실패 종료 때는 넘기지 않는다", () => {
    const a = start();
    out("first\nlast");
    child.emit("close", 0);
    expect(a.heard).toEqual(["first", "last"]);
    expect(a.closes).toEqual([0]);

    child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      stdin: Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() }),
      kill: vi.fn(),
    }) as Child;
    vi.mocked(spawn).mockReturnValue(child as never);
    const b = start();
    out("partial");
    child.emit("close", 1);
    expect(b.heard).toEqual([]);
    expect(b.closes).toEqual([1]);
  });

  it("W4 듣는 쪽이 없을 때 온 줄·종료는 onIdle 로 알린다", () => {
    const { proc, heard } = start();
    const idle: string[] = [];
    proc.onIdle = (e) => idle.push(e);
    proc.listen(undefined);
    out("stray\n");
    child.emit("close", 0);
    expect(heard).toEqual([]);
    expect(idle).toEqual(["line", "exited"]);
    expect(proc.hasClosed).toBe(true);
  });

  it("W5 write·endInput·kill 은 자식에 그대로 가고, close 뒤 exited 가 이행된다", async () => {
    const { proc } = start();
    proc.write("hello\n");
    proc.endInput();
    proc.kill();
    expect(child.stdin.write).toHaveBeenCalledWith("hello\n", "utf8");
    expect(child.stdin.end).toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalled();
    child.emit("close", null);
    await expect(proc.exited).resolves.toBeUndefined();
  });

  it("W6 stderr 는 끝 2KB 만 남긴다", () => {
    const { proc } = start();
    child.stderr.emit("data", Buffer.from("a".repeat(3000)));
    child.stderr.emit("data", Buffer.from("END"));
    expect(proc.stderrTail).toHaveLength(2000);
    expect(proc.stderrTail.endsWith("END")).toBe(true);
  });

  // T-2106 — 출력은 아무 바이트에서나 잘려 온다. `"한"` 은 3바이트라 첫 바이트 뒤에서 자른다.
  /** `text` 를 그 안의 첫 "한" 의 바이트 중간에서 둘로 나눠 보낸다. */
  const outSplit = (stream: EventEmitter, text: string) => {
    const bytes = Buffer.from(text, "utf8");
    const at = bytes.indexOf(Buffer.from("한", "utf8")) + 1;
    expect(at).toBeGreaterThan(0);
    stream.emit("data", bytes.subarray(0, at));
    stream.emit("data", bytes.subarray(at));
  };
  const KOREAN_LINE = '{"text":"긴 한글 답"}';

  it("W7 글자 중간에서 나뉜 한글 줄을 원문대로 넘긴다", () => {
    const { heard } = start();
    outSplit(child.stdout, `${KOREAN_LINE}\n`);
    expect(heard).toEqual([KOREAN_LINE]);
  });

  it("W8 글자 중간에서 나뉘고 줄바꿈 없이 끝난 한글 줄도 정상 종료 때 close 앞에 원문대로 넘긴다", () => {
    const { proc } = start();
    const order: string[] = [];
    proc.listen({ line: (l) => order.push(l), close: (c) => order.push(`close ${String(c)}`), error: vi.fn(), inputError: vi.fn() });
    outSplit(child.stdout, KOREAN_LINE);
    child.emit("close", 0);
    expect(order).toEqual([KOREAN_LINE, "close 0"]);
  });

  it.each([
    ["실패 종료", 1, null],
    ["신호 종료", null, "SIGTERM"],
  ] as const)("W9 줄바꿈 없이 끝난 한글 줄은 %s 때 넘기지 않는다", (_label, code, signal) => {
    const { heard, closes } = start();
    outSplit(child.stdout, KOREAN_LINE);
    child.emit("close", code, signal);
    expect(heard).toEqual([]);
    expect(closes).toEqual([code]);
  });

  it("W10 글자 중간에서 나뉜 한글 stderr 를 꼬리에 원문대로 남긴다", () => {
    const { proc } = start();
    outSplit(child.stderr, "오류: 한도를 넘었다");
    expect(proc.stderrTail).toBe("오류: 한도를 넘었다");
  });

  // T-2278 — 멈추는 Gateway 가 아직 산 CLI 를 끝낸다. 신호는 이 자식 하나에만 간다.
  it("K1 forceKill 은 SIGKILL 을 한 번만 보낸다 — 두 번째는 gone", () => {
    const { proc } = start();
    child.kill.mockReturnValue(true);
    expect(proc.forceKill()).toBe("killed");
    expect(proc.forceKill()).toBe("gone");
    expect(child.kill.mock.calls).toEqual([["SIGKILL"]]);
  });

  it.each(["exit", "close"])("K2 이미 끝난 자식(%s 를 받음)에는 신호를 보내지 않는다", (event) => {
    const { proc } = start();
    child.emit(event, 0);
    expect(proc.forceKill()).toBe("gone");
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("K3 신호를 못 보내면 failed 이고 던지지 않는다 — 다음에 다시 보낼 수 있다", () => {
    const { proc } = start();
    child.kill.mockReturnValueOnce(false).mockReturnValueOnce(true);
    expect(proc.forceKill()).toBe("failed");
    expect(proc.forceKill()).toBe("killed");
  });
});

describe("T-2355 파일 한도에 걸려 파이프 없이 온 CLI", () => {
  let pipeless: PipelessChild;
  beforeEach(() => {
    vi.mocked(spawn).mockImplementation(((command: string) => (pipeless = new PipelessChild(command))) as never);
  });

  it("C1 생성·write·endInput·kill 이 던지지 않는다", async () => {
    await withoutUncaught(async () => {
      const { proc } = start();
      proc.write("x");
      proc.endInput();
      proc.kill();
    });
  });

  it("C2 이유는 듣는 쪽의 error 로 한 번 오고, 프로세스는 끝난 것으로 친다", async () => {
    await withoutUncaught(async () => {
      const { proc, listener } = start();
      proc.write("x");
      await proc.exited;
      await new Promise((resolve) => setImmediate(resolve));
      expect(vi.mocked(listener.error).mock.calls).toEqual([[expect.objectContaining({ code: "EMFILE" })]]);
      expect(listener.inputError).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledTimes(1);
    });
  });

  it("C3 뜬 적 없는 프로세스의 forceKill 은 error 앞뒤 모두 gone 이고 신호를 보내지 않는다", async () => {
    const { proc, listener } = start();
    expect(listener.error).not.toHaveBeenCalled();
    expect(proc.forceKill()).toBe("gone");
    await proc.exited;
    expect(proc.forceKill()).toBe("gone");
    expect(pipeless.kills).toBe(0);
  });
});
