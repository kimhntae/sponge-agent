/**
 * T-2188 — 대화 화면이 끝나면(Ctrl+C 포함) 렌더러가 `onExit` 를 한 번 부른다. 안 부르면 화면만 닫히고 프로세스가 남는다.
 *
 * 실제 Ink 를 가짜 터미널로 돌린다. `render` 껍데기는 제품이 준 옵션을 그대로 넘긴다 — `exitOnCtrlC` 를 덮으면
 * 시험 대상(누가 Ctrl+C 를 받나)이 바뀐다.
 */
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Instance, RenderOptions } from "ink";

type FakeTerminal = { stdin: PassThrough; written: () => string; options: Partial<RenderOptions> };

const harness = vi.hoisted(() => ({
  terminal: undefined as unknown,
  app: undefined as unknown,
  /** 있으면 인스턴스의 `waitUntilExit` 를 바꾼다(화면이 오류로 끝난 경우). */
  waitUntilExit: undefined as (() => Promise<unknown>) | undefined,
}));

vi.mock("ink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ink")>();
  return {
    ...actual,
    render: (node: Parameters<typeof actual.render>[0], options: RenderOptions) => {
      const app = actual.render(node, { ...options, ...(harness.terminal as FakeTerminal).options });
      const seen = harness.waitUntilExit ? { ...app, waitUntilExit: harness.waitUntilExit } : app;
      harness.app = seen;
      return seen;
    },
  };
});

import { InkRenderer } from "../../../../src/adapters/channels/cli/ink-renderer.js";
import type { PermissionChallengeParams } from "../../../../src/contracts/gateway/payloads.js";

const CTRL_C = "\u0003";
const CTRL_D = "\u0004";
const KITTY_CTRL_C = "\u001b[99;5u";
const CHALLENGE: PermissionChallengeParams = {
  kind: "path",
  command: "touch /out/p01.txt",
  toolName: "bash",
  mode: "write",
  scopes: ["once"],
  paths: [{ path: "/out/p01.txt", mode: "write" }],
};

function fakeTerminal(): FakeTerminal {
  const noop = (): void => {};
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true });
  let written = "";
  stdout.on("data", (chunk: Buffer) => { written += chunk.toString(); });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop, ref: noop, unref: noop });
  return {
    stdin,
    written: () => written,
    options: { stdout: stdout as never, stdin: stdin as never, patchConsole: false, interactive: true },
  };
}

const app = (): Instance => harness.app as Instance;

/** 화면이 끝나고 그 알림까지 돈 뒤. 이보다 먼저 "안 불렸다"를 단언하면 언제나 통과한다. */
async function screenEnded(): Promise<void> {
  await app().waitUntilExit().then(() => undefined, () => undefined);
  await new Promise((resolve) => setImmediate(resolve));
}

/** 다음에 여는 화면의 `waitUntilExit` 를 시험이 원할 때 오류로 끝나게 바꾼다. */
function breakableScreen(): () => void {
  let fail: (error: Error) => void = () => {};
  const ended = new Promise<unknown>((_resolve, reject) => { fail = reject; });
  harness.waitUntilExit = () => ended;
  return () => { fail(new Error("screen broke")); };
}

const rejections: unknown[] = [];
const onRejection = (reason: unknown): void => { rejections.push(reason); };
let opened: InkRenderer | undefined;

async function open(onExit: () => void = () => {}) {
  const terminal = fakeTerminal();
  harness.terminal = terminal;
  const calls = {
    onExit: vi.fn(onExit), onInput: vi.fn(() => true), onAbort: vi.fn(), onPermissionRespond: vi.fn(), onShellCommand: vi.fn(),
  };
  const renderer = new InkRenderer({ ...calls, onFetchModels: vi.fn(), onSetModel: vi.fn(), locale: "ko", model: "claude-x" });
  opened = renderer;
  await vi.waitFor(() => expect(terminal.written()).toContain("❯"));
  const press = (key: string): void => { terminal.stdin.write(key); };
  const shows = (text: string) => vi.waitFor(() => expect(terminal.written()).toContain(text));
  const openApproval = async () => {
    renderer.onRunStart("run-1");
    renderer.showPermissionChallenge("req-1", CHALLENGE);
    await shows("/out/p01.txt");
  };
  return { renderer, calls, press, shows, openApproval };
}

beforeEach(() => {
  rejections.length = 0;
  process.on("unhandledRejection", onRejection);
});

afterEach(() => {
  opened?.stop();
  opened = undefined;
  harness.waitUntilExit = undefined;
  process.off("unhandledRejection", onRejection);
});

describe("T-2188 화면이 끝나면 onExit 를 한 번 부른다", () => {
  it("E1 첫 화면의 Ctrl+C", async () => {
    const { calls, press } = await open();
    press(CTRL_C);
    await screenEnded();
    expect(calls.onExit).toHaveBeenCalledTimes(1);
    expect(calls.onAbort).not.toHaveBeenCalled();
    expect(calls.onInput).not.toHaveBeenCalled();
  });

  it("E2 초안이 있을 때의 Ctrl+C 는 초안을 보내지 않고 닫는다", async () => {
    const { calls, press, shows } = await open();
    press("abc");
    await shows("abc");
    press(CTRL_C);
    await screenEnded();
    expect(calls.onExit).toHaveBeenCalledTimes(1);
    expect(calls.onInput).not.toHaveBeenCalled();
  });

  it("E3 실행 중의 Ctrl+C 는 중단 요청이 아니라 닫기다", async () => {
    const { renderer, calls, press, shows } = await open();
    renderer.onRunStart("run-1");
    await shows("waiting");
    press(CTRL_C);
    await screenEnded();
    expect(calls.onExit).toHaveBeenCalledTimes(1);
    expect(calls.onAbort).not.toHaveBeenCalled();
  });

  it("E4 승인 창의 Ctrl+C 는 답하지 않고 닫는다", async () => {
    const { calls, press, openApproval } = await open();
    await openApproval();
    press(CTRL_C);
    await screenEnded();
    expect(calls.onExit).toHaveBeenCalledTimes(1);
    expect(calls.onPermissionRespond).not.toHaveBeenCalled();
    expect(calls.onAbort).not.toHaveBeenCalled();
  });

  it.each([["첫 화면", false], ["승인 창", true]])("E5 kitty 형식 Ctrl+C — %s", async (_name, approval) => {
    const { calls, press, openApproval } = await open();
    if (approval) await openApproval();
    press(KITTY_CTRL_C);
    await screenEnded();
    expect(calls.onExit).toHaveBeenCalledTimes(1);
    expect(calls.onPermissionRespond).not.toHaveBeenCalled();
  });

  it("E6 /exit 는 두 번 부르지 않는다", async () => {
    const { calls, press, shows } = await open();
    press("/exit");
    await shows("/exit");
    press("\r");
    await screenEnded();
    expect(calls.onExit).toHaveBeenCalledTimes(1);
    expect(calls.onInput).not.toHaveBeenCalled();
  });

  it("E7 Ctrl+D 는 두 번 부르지 않는다", async () => {
    const { calls, press } = await open();
    press(CTRL_D);
    await screenEnded();
    expect(calls.onExit).toHaveBeenCalledTimes(1);
  });

  it("E8 onExit 안에서 stop() 을 불러도(shutdown 모양) 한 번이다", async () => {
    const { calls, press } = await open(() => opened?.stop());
    press(CTRL_C);
    await screenEnded();
    expect(calls.onExit).toHaveBeenCalledTimes(1);
  });

  it("E9 stop() 은 onExit 를 부르지 않는다", async () => {
    const { renderer, calls } = await open();
    renderer.stop();
    await screenEnded();
    expect(calls.onExit).not.toHaveBeenCalled();
  });

  it("E10 화면이 오류로 끝나도 부르고, 처리되지 않은 거부가 없다", async () => {
    const breakScreen = breakableScreen();
    const { calls } = await open();
    breakScreen();
    await screenEnded();
    expect(calls.onExit).toHaveBeenCalledTimes(1);
    expect(rejections).toEqual([]);
  });

  it("E11 stop() 뒤의 오류는 알리지 않는다", async () => {
    const breakScreen = breakableScreen();
    const { renderer, calls } = await open();
    renderer.stop();
    breakScreen();
    await screenEnded();
    expect(calls.onExit).not.toHaveBeenCalled();
    expect(rejections).toEqual([]);
  });
});
