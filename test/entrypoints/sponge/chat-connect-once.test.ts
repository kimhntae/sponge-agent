/**
 * T-1849 — `sponge chat` 의 접속 줄·⚠ 경고가 사용자 터미널에 **한 번만** 보인다. 빈 대화(새 사용자의 첫 화면)와
 * 기록 있는 대화 둘 다.
 *
 * 터미널에는 부모(`sponge chat`)의 stderr 와 CLI 자식의 화면(stdout)이 함께 찍힌다. 이 테스트는 그 둘을 한 문자열로
 * 모은다: 부모 흐름(`runChatFlow`)을 대역 Gateway 로 돌리고, `runCli` 가 받은 목록으로 실제 Ink ReplApp 을 TTY 흉내
 * stdout 에 마운트한다. 기록 있는 대화는 화면이 스크롤백을 지우고(`\x1b[3J`) 다시 그리므로 그 뒤만 남는다.
 */
import React from "react";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { render as inkRender } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runChatFlow } from "../../../src/entrypoints/sponge/commands/chat.js";
import { formatChannelPollingWarnings, type GatewayCommandDeps, type GatewayStatusQuery } from "../../../src/entrypoints/sponge/commands/gateway.js";
import { spongeText } from "../../../src/entrypoints/sponge/sponge-text.js";
import { ReplApp } from "../../../src/adapters/channels/cli/components/ReplApp.js";
import type { ReplEvents } from "../../../src/adapters/channels/cli/components/repl-events.js";
import type { ChatEntry } from "../../../src/adapters/channels/cli/components/ChatLog.js";
import { cliText } from "../../../src/adapters/channels/cli/cli-text.js";
import { SlashCommandHandler } from "../../../src/adapters/channels/cli/slash-handler.js";
import type { ChatConnectNotice } from "../../../src/contracts/channels/chat-connect-notices.js";

const KO = spongeText("ko");
const LOG = "/home/u/.sponge/gateway.log";
const SCROLLBACK_CLEAR = "\u001b[3J";
const CHANNELS = { telegram: { polling: "failed" as const, restarts: 3 } };
const CONNECTED = "[sponge] Gateway 연결됨 (세션 모드)";
const WARNING = formatChannelPollingWarnings(KO.gateway, CHANNELS, LOG)[0]!;
const HISTORY: ChatEntry[] = [
  { id: "h-u1", type: "user", text: "history-user-line" },
  { id: "h-a1", type: "assistant", text: "history-assistant-line" },
];

/** 떠서 응답하는 같은 빌드의 세션 모드 Gateway 하나 — 폴링이 멈춘 채널이 있다. */
function gatewayDeps(stderr: (text: string) => void): GatewayCommandDeps {
  const status: GatewayStatusQuery = {
    kind: "ok",
    status: { uptime: 5, activeSessions: 0, pid: 4242, keepAlive: [], channels: CHANNELS },
  };
  return {
    text: KO,
    manager: {
      status: async () => ({ ok: true, value: { status: "ok", installed: false, running: false, definitionPath: "/p" } }),
      start: async () => ({ ok: true, value: { status: "started", definitionPath: "/p" } }),
      install: async () => ({ ok: true, value: { status: "installed", definitionPath: "/p" } }),
      uninstall: async () => ({ ok: true, value: { status: "not-installed" } }),
      availability: async () => ({ available: true }),
      definitionFreshness: () => "current",
    },
    platform: "darwin",
    env: { PATH: "/p", PORT: "3555" },
    homeDir: "/home/u",
    nodePath: "/node",
    loaderPath: "/loader",
    gatewayEntryPath: "/gateway.ts",
    gatewayLogPath: LOG,
    bootLogPath: "/home/u/.sponge/gateway-boot.log",
    readBootLogTail: () => [],
    gatewayLogSize: () => 0,
    loadAverage: () => undefined,
    readProcess: () => ({ running: true, pid: 4242 }),
    isPortOpen: async () => true,
    stopProcess: () => ({ ok: false, reason: "not-running" }),
    queryStatus: async () => status,
    spawnDetached: () => {
      throw new Error("떠 있는 Gateway 에는 띄우지 않는다");
    },
    waitUntilUp: async () => true,
    waitUntilStopped: async () => true,
    corruptConfigNotice: async () => undefined,
    now: () => 0,
    sleep: async () => undefined,
    stdout: () => undefined,
    screen: {},
    stderr,
  };
}

type FakeStdout = PassThrough & { columns: number; rows: number; isTTY: boolean };

/** 넘겨받은 줄로 CLI 화면을 띄운다 — `src/entrypoints/cli/index.ts` 가 Ink 렌더러에 넘기는 것과 같은 prop. */
function mountScreen(connectNotices: readonly ChatConnectNotice[], onStdout: (text: string) => void) {
  const noop = (): void => {};
  const stdout = new PassThrough() as FakeStdout;
  stdout.columns = 160;
  stdout.rows = 40;
  stdout.isTTY = true;
  stdout.on("data", (chunk: Buffer) => onStdout(chunk.toString()));
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (on: boolean) => void; ref: () => void; unref: () => void };
  stdin.isTTY = true;
  stdin.setRawMode = noop;
  stdin.ref = noop;
  stdin.unref = noop;
  const emitter = new EventEmitter<ReplEvents>();
  const app = inkRender(
    React.createElement(ReplApp, {
      emitter,
      onSendMessage: vi.fn(),
      onShellCommand: vi.fn(),
      onRespondPermission: vi.fn(),
      onFetchModels: vi.fn(),
      onSetModel: vi.fn(),
      onAbort: vi.fn(),
      onExit: vi.fn(),
      slashHandler: new SlashCommandHandler(cliText("ko").slash),
      model: "claude-x",
      version: "0.1.0",
      locale: "ko",
      connectNotices,
    }),
    { stdout: stdout as never, stdin: stdin as never, exitOnCtrlC: false, patchConsole: false },
  );
  return { app, emitter };
}

const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

describe("T-1849 sponge chat — 접속 줄·⚠ 는 터미널에 한 번 (stderr + CLI 화면)", () => {
  let unmount: (() => void) | undefined;
  afterEach(() => {
    unmount?.();
    unmount = undefined;
  });

  /** 부모 흐름을 돌려 CLI 화면을 띄우고, `open` 으로 대화를 연다. 터미널(부모 stderr + 화면) 글자를 돌려준다. */
  async function openChat(open: (emitter: EventEmitter<ReplEvents>) => void, settled: (terminal: string) => boolean) {
    let terminal = "";
    let parentStderr = "";
    await runChatFlow({
      gateway: gatewayDeps(() => undefined),
      stderr: (text) => {
        parentStderr += text;
        terminal += text;
      },
      runCli: async (notices) => {
        const screen = mountScreen(notices, (text) => {
          terminal += text;
        });
        unmount = () => screen.app.unmount();
        open(screen.emitter);
        await vi.waitFor(() => expect(settled(terminal)).toBe(true));
        return 0;
      },
    });
    // 종료 줄은 CLI 가 끝난 뒤의 부모 stderr — 화면 뒤에 붙는다. 스크롤백을 지운 다음 남은 글자가 사용자가 보는 터미널.
    return { parentStderr, shown: terminal.slice(terminal.lastIndexOf(SCROLLBACK_CLEAR) + 1) };
  }

  it("T-1849 CN-26 ① 빈 대화(새 사용자의 첫 화면): 접속 줄·⚠ 가 각각 정확히 한 번 — 부모 stderr 에는 없다", async () => {
    const { parentStderr, shown } = await openChat(
      (emitter) => emitter.emit("workspaceChanged", "~/p"),
      (terminal) => terminal.includes(CONNECTED),
    );
    expect(shown).not.toContain(SCROLLBACK_CLEAR);
    expect(count(shown, CONNECTED)).toBe(1);
    expect(count(shown, WARNING)).toBe(1);
    expect(parentStderr).not.toContain(CONNECTED);
    expect(parentStderr).not.toContain(WARNING);
  });

  it("T-1849 CN-26 ② 기록 있는 대화(다시 그리기로 스크롤백을 지움): 접속 줄·⚠ 가 각각 정확히 한 번 — 부모 stderr 에는 없다", async () => {
    const { parentStderr, shown } = await openChat(
      (emitter) => {
        emitter.emit("workspaceChanged", "~/p");
        emitter.emit("sessionRestored", HISTORY, "resume");
      },
      (terminal) => terminal.includes(SCROLLBACK_CLEAR) && terminal.slice(terminal.lastIndexOf(SCROLLBACK_CLEAR)).includes("history-assistant-line"),
    );
    expect(count(shown, CONNECTED)).toBe(1);
    expect(count(shown, WARNING)).toBe(1);
    expect(shown.indexOf(CONNECTED)).toBeLessThan(shown.indexOf("history-user-line"));
    expect(parentStderr).not.toContain(CONNECTED);
    expect(parentStderr).not.toContain(WARNING);
  });
});
