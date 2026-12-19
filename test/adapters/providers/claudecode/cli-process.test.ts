import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";

// T-1918 — 한 `claude` 프로세스의 수명: stdout 을 줄로 나눠 지금 듣는 쪽 하나에 넘기고, 듣는 쪽이 없을 때의 줄·종료는
// 주인에게 알린다.

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

import { spawn } from "node:child_process";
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

describe("CliProcess (T-1918)", () => {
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
});
