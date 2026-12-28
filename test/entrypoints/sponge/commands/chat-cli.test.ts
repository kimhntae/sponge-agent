import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it } from "vitest";
import { runChatCli } from "../../../../src/entrypoints/sponge/commands/chat-cli.js";
import type { ChatConnectNotice } from "../../../../src/contracts/channels/chat-connect-notices.js";

const NOTICES: ChatConnectNotice[] = [
  { text: "A", severity: "info" },
  { text: "B", severity: "warning" },
];
const EMFILE = Object.assign(new Error("spawn node EMFILE"), { code: "EMFILE" });
const FAILED = "A\nB\nFAIL spawn node EMFILE\n";

function run(events: (child: EventEmitter) => void, notices: ChatConnectNotice[] = NOTICES) {
  const child = new EventEmitter();
  const written: string[] = [];
  const code = runChatCli(
    () => {
      process.nextTick(() => events(child));
      return child as unknown as ChildProcess;
    },
    { notices, stderr: (text) => written.push(text), text: (error) => `FAIL ${error}` },
  );
  return { code, stderr: () => written.join("") };
}

describe("runChatCli — `sponge chat` 의 CLI 자식", () => {
  it.each([0, 3])("T-2357 CS-1 종료 코드 %i 를 그대로 돌려주고 아무것도 쓰지 않는다", async (exit) => {
    const r = run((child) => child.emit("exit", exit, null));
    expect(await r.code).toBe(exit);
    expect(r.stderr()).toBe("");
  });

  it.each([
    ["SIGHUP", 129],
    ["SIGINT", 130],
    ["SIGKILL", 137],
    ["SIGTERM", 143],
  ] as const)("T-2357 CS-2 %s 로 끝나면 %i", async (signal, expected) => {
    const r = run((child) => child.emit("exit", null, signal));
    expect(await r.code).toBe(expected);
    expect(r.stderr()).toBe("");
  });

  it("T-2357 CS-3 `error` 만 오면 1, 접속 줄 뒤에 이유 한 줄", async () => {
    const r = run((child) => child.emit("error", EMFILE));
    expect(await r.code).toBe(1);
    expect(r.stderr()).toBe(FAILED);
  });

  it("T-2357 CS-4 spawn 이 바로 던져도 같다", async () => {
    const written: string[] = [];
    const code = runChatCli(
      () => {
        throw EMFILE;
      },
      { notices: NOTICES, stderr: (text) => written.push(text), text: (error) => `FAIL ${error}` },
    );
    expect(await code).toBe(1);
    expect(written.join("")).toBe(FAILED);
  });

  it("T-2357 CS-5 `error` 뒤에 `exit` 가 와도 한 번만 알린다", async () => {
    const r = run((child) => {
      child.emit("error", EMFILE);
      child.emit("exit", -24, null);
    });
    expect(await r.code).toBe(1);
    expect(r.stderr()).toBe(FAILED);
  });

  it("T-2357 CS-6 이미 찍힌 줄은 다시 쓰지 않는다", async () => {
    const r = run((child) => child.emit("error", EMFILE), [{ text: "P", severity: "warning", printed: true }, ...NOTICES]);
    expect(await r.code).toBe(1);
    expect(r.stderr()).toBe(FAILED);
  });

  it("T-2357 CS-7 넘길 줄이 없으면 이유 한 줄뿐이다", async () => {
    const r = run((child) => child.emit("error", EMFILE), []);
    expect(await r.code).toBe(1);
    expect(r.stderr()).toBe("FAIL spawn node EMFILE\n");
  });
});
