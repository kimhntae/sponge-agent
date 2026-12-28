/**
 * T-2357 — 진짜 `sponge/index.ts` 가 CLI 를 띄우지 못할 때. 실제 파일 한도를 낮추지 않고 `spawn` 을 가짜로 바꾼다.
 * 모듈을 읽으면 명령이 실행되므로 `argv` 를 바꾼 뒤 import 한다.
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONNECT_NOTICES_ENV } from "../../../src/entrypoints/cli/connect-notices.js";

interface SpawnCall {
  readonly command: string;
  readonly options: { readonly stdio?: unknown; readonly env?: Record<string, string | undefined> };
}

const world = vi.hoisted(() => ({
  calls: [] as SpawnCall[],
  start: undefined as undefined | (() => unknown),
  notices: [
    { text: "A", severity: "info" },
    { text: "B", severity: "warning" },
  ],
}));

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: (command: string, _args: string[], options: SpawnCall["options"]) => {
    world.calls.push({ command, options });
    return world.start?.();
  },
}));
vi.mock("../../../src/platform/config/wizard-config-store.js", async (original) => ({
  ...(await original<typeof import("../../../src/platform/config/wizard-config-store.js")>()),
  needsSetup: async () => false,
}));
vi.mock("../../../src/entrypoints/sponge/commands/chat.js", () => ({
  runChatFlow: (deps: { runCli: (notices: unknown) => Promise<number> }) => deps.runCli(world.notices),
}));

const EMFILE = Object.assign(new Error("spawn node EMFILE"), { code: "EMFILE" });

function fakeChild(event: "error" | "exit", ...args: unknown[]): EventEmitter {
  const child = new EventEmitter();
  process.nextTick(() => child.emit(event, ...args));
  return child;
}

const argv = process.argv;
const exitCode = process.exitCode;
let written: string[];

beforeEach(() => {
  vi.resetModules();
  world.calls.length = 0;
  written = [];
  process.argv = ["node", "sponge", "chat"];
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    written.push(String(text));
    return true;
  });
  // The chat command registers SIGINT/SIGTERM handlers that would outlive the test.
  vi.spyOn(process, "on").mockImplementation(() => process);
});

afterEach(() => {
  process.argv = argv;
  process.exitCode = exitCode;
  vi.restoreAllMocks();
});

async function chat(): Promise<number | string | null | undefined> {
  await import("../../../src/entrypoints/sponge/index.js");
  return process.exitCode;
}

describe("sponge chat — CLI 를 띄우지 못할 때", () => {
  it.each([
    ["`error` 이벤트", () => fakeChild("error", EMFILE)],
    [
      "동기 throw",
      () => {
        throw EMFILE;
      },
    ],
  ])("T-2357 CS-10 %s — 종료 코드 1, 이유 한 번, 스택 없음", async (_name, start) => {
    world.start = start;
    expect(await chat()).toBe(1);
    const stderr = written.join("");
    expect(stderr.split("spawn node EMFILE")).toHaveLength(2);
    expect(stderr).not.toMatch(/^\s+at /m);
  });

  it("T-2357 CS-11 뜨면 그 종료 코드, stdio 는 물려주고 접속 줄은 env 로 넘긴다", async () => {
    world.start = () => fakeChild("exit", 7, null);
    expect(await chat()).toBe(7);
    expect(world.calls).toHaveLength(1);
    const [call] = world.calls;
    expect(call?.command).toBe(process.execPath);
    expect(call?.options.stdio).toBe("inherit");
    expect(JSON.parse(call?.options.env?.[CONNECT_NOTICES_ENV] ?? "null")).toEqual(world.notices);
    expect(call?.options.env?.["PATH"]).toBe(process.env["PATH"]);
  });
});
