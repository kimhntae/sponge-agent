/**
 * T-2395 §5 IN·SD·LV — `sponge chat` 입력창의 사진 첨부. 실제 Ink 로 ReplApp 을 그리고 stdin 키를 넣는다.
 */
import React from "react";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render as inkRender } from "ink";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ReplApp } from "../../../../../src/adapters/channels/cli/components/ReplApp.js";
import type { ReplEvents } from "../../../../../src/adapters/channels/cli/components/repl-events.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { createDroppedPictureReader } from "../../../../../src/adapters/channels/cli/input/dropped-pictures.js";
import { shownLine, type Outgoing } from "../../../../../src/adapters/channels/cli/outgoing.js";
import { SlashCommandHandler } from "../../../../../src/adapters/channels/cli/slash-handler.js";
import type { ModelProfileEntry, PermissionChallengeParams } from "../../../../../src/contracts/gateway/payloads.js";
import { TerminalScreen } from "../../../../helpers/terminal-screen.js";
import { png } from "../../../../helpers/photo-bytes.js";

const TEXT = cliText("ko");
const ENTER = "\r";
const BACKSPACE = "\u007f";
const ESC = "\u001b";
const LEFT = "\u001b[D";
const MODELS: ModelProfileEntry[] = [{ profileId: "p/alpha", provider: "p", model: "alpha-model", isDefault: true }];
const CHALLENGE: PermissionChallengeParams = { command: "rm x", toolName: "bash" };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let dir = "";
let one = "";
let two = "";
const make = (name: string): string => {
  const path = join(dir, name);
  writeFileSync(path, png(name));
  return path;
};
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sponge-repl-pictures-"));
  one = make("one.png");
  two = make("two two.png");
});
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

const mounted: { unmount: () => void }[] = [];
afterEach(() => { for (const app of mounted.splice(0)) app.unmount(); });

async function mount(options: { rows?: number; online?: { value: boolean }; reader?: boolean } = {}) {
  const rows = options.rows ?? 30;
  const columns = 80;
  const noop = (): void => {};
  const stdout = Object.assign(new PassThrough(), { columns, rows, isTTY: true });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop, ref: noop, unref: noop });
  const screen = new TerminalScreen(rows, columns);
  stdout.on("data", (chunk: Buffer) => screen.write(chunk.toString()));
  const emitter = new EventEmitter<ReplEvents>();
  const onShellCommand = vi.fn();
  const onSendMessage = vi.fn((_message: Outgoing, _model?: string, onNotSent?: () => void) => {
    if (options.online?.value === false) {
      onNotSent?.();
      return false;
    }
    return true;
  });
  const app = inkRender(
    React.createElement(ReplApp, {
      emitter,
      onSendMessage,
      onShellCommand,
      onRespondPermission: vi.fn(),
      onFetchModels: vi.fn(),
      onSetModel: vi.fn(),
      onAbort: vi.fn(),
      onExit: vi.fn(),
      slashHandler: new SlashCommandHandler(TEXT.slash),
      model: "claude-x",
      version: "0.1.0",
      locale: "ko",
      ...(options.reader === false ? {} : { readDroppedPictures: createDroppedPictureReader({ homeDir: dir }) }),
    }),
    { stdout: stdout as never, stdin: stdin as never, exitOnCtrlC: false, patchConsole: false, interactive: true },
  );
  mounted.push(app);
  const all = () => screen.all().join("\n");
  emitter.emit("workspaceChanged", "/work/t2395-ws");
  await vi.waitFor(() => expect(all()).toContain("t2395-ws"));
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      stdin.write(key);
      await sleep(60);
    }
  };
  return {
    emitter,
    onShellCommand,
    onSendMessage,
    press,
    all,
    now: () => screen.screen().join("\n"),
    paste: async (text: string) => press(`\u001b[200~${text}\u001b[201~`),
    sent: (): Outgoing[] => onSendMessage.mock.calls.map((call) => call[0]),
    count: (part: string) => screen.all().filter((row) => row.includes(part)).length,
  };
}

const picturesOf = (message: Outgoing | undefined): number => (typeof message === "object" ? message.pictures.length : 0);

describe("ReplApp 사진 첨부 (T-2395)", () => {
  it("IN1 경로를 붙여넣으면 첨부 줄이 되고 친 글은 남는다", async () => {
    const m = await mount();
    await m.press("hi ");
    await m.paste(`${one} `);
    expect(m.now()).toContain("📎 one.png");
    expect(m.now()).toContain(TEXT.input.removePicture);
    expect(m.now()).not.toContain(dir);
    expect(m.now()).toContain("❯ hi");
  });

  it("IN2 표시 없는 터미널의 한 덩어리, 두 조각으로 갈려 온 붙여넣기", async () => {
    const m = await mount();
    await m.press(one);
    expect(m.now()).toContain("📎 one.png");
    await m.press(`\u001b[200~${two.slice(0, 10)}`, `${two.slice(10)}\u001b[201~`);
    expect(m.now()).toContain("📎 two two.png");
  });

  it("IN3·IN4 한 글자씩 친 경로와 ! 초안의 경로는 글이다", async () => {
    const m = await mount();
    await m.press(..."/tmp/x.png");
    expect(m.now()).not.toContain("📎");
    await m.press(ESC, ESC);
    await m.press("!", "open ");
    await m.paste(one);
    expect(m.now()).not.toContain("📎");
    await m.press(ENTER);
    expect(m.onShellCommand).toHaveBeenCalledWith(`open ${one}`);
  });

  it("IN5 붙여넣기와 Enter 가 한 덩어리", async () => {
    const m = await mount();
    await m.press(`\u001b[200~${one}\u001b[201~\r`);
    expect(m.sent()).toHaveLength(1);
    expect(picturesOf(m.sent()[0])).toBe(1);
  });

  it("IN6·SD6 글과 사진 2장을 보내고, 다음 메시지는 글자열", async () => {
    const m = await mount();
    await m.paste(`${one}\n${two}`);
    await m.press("이거 봐", ENTER);
    const first = m.sent()[0];
    expect(first).toMatchObject({ text: "이거 봐", shown: "[사진 2장] 이거 봐" });
    expect(typeof first === "object" && first.pictures.map((p) => Buffer.from(p.data, "base64"))).toEqual([png("one.png"), png("two two.png")]);
    expect(m.now()).toContain("[사진 2장] 이거 봐");
    expect(m.now()).not.toContain("📎");
    await m.press("다음", ENTER);
    expect(m.sent()[1]).toBe("다음");
  });

  it("IN7·IN8 사진만, 아무것도 없음, 글만", async () => {
    const m = await mount();
    await m.press(ENTER);
    expect(m.sent()).toHaveLength(0);
    await m.paste(one);
    await m.press(ENTER);
    expect(m.sent()[0]).toMatchObject({ text: "", shown: "[사진 1장]" });
    await m.press("글만", ENTER);
    expect(m.sent()[1]).toBe("글만");
  });

  it("IN9·IN10 맨 앞 Backspace 는 마지막부터 떼고, Esc 두 번은 모두 비운다", async () => {
    const m = await mount();
    await m.paste(`${one}\n${two}`);
    await m.press("ab", LEFT, BACKSPACE);
    expect(m.now()).toContain("📎 two two.png");
    expect(m.now()).toContain("❯ b");
    await m.press(BACKSPACE);
    expect(m.now()).not.toContain("📎 two two.png");
    expect(m.now()).toContain("📎 one.png");
    await m.press(BACKSPACE);
    expect(m.now()).not.toContain("📎");
    await m.paste(one);
    await m.press(ESC, ESC);
    expect(m.now()).not.toContain("📎");
    await m.press("x", ENTER);
    expect(m.sent()[0]).toBe("x");
  });

  it("IN11·TX1 거절은 이름과 이유를 말하고 아무것도 넣지 않는다", async () => {
    const m = await mount();
    const bad = join(dir, "bad.png");
    writeFileSync(bad, "nope");
    await m.paste(bad);
    expect(m.all()).toContain(TEXT.repl.pictureRejected.format("bad.png"));
    expect(m.now()).not.toContain(dir);
    for (const locale of ["ko", "en"] as const) {
      const lines = (["format", "size", "count", "unreadable"] as const).map((r) => cliText(locale).repl.pictureRejected[r]("f.png"));
      expect(new Set([...lines, cliText(locale).connection.picturesNotDelivered]).size).toBe(5);
      for (const line of lines) expect(line).toContain("f.png");
    }
  });

  it("IN12·IN13 명령·! 에는 안 가고 남으며, 모르는 / 메시지에는 실린다", async () => {
    const m = await mount();
    await m.paste(one);
    await m.press("/help", ENTER);
    await m.press("!", "ls", ENTER);
    expect(m.sent()).toHaveLength(0);
    expect(m.now()).toContain("📎 one.png");
    await m.press("/translate-this 지금", ENTER);
    expect(picturesOf(m.sent()[0])).toBe(1);
  });

  it("IN14 승인 창이 떴다 닫혀도 첨부가 남는다", async () => {
    const m = await mount();
    await m.paste(one);
    m.emitter.emit("permissionChallenge", "req-1", CHALLENGE);
    await sleep(100);
    m.emitter.emit("permissionSettled", "req-1", undefined);
    await sleep(100);
    expect(m.now()).toContain("📎 one.png");
    await m.press(ENTER);
    expect(picturesOf(m.sent()[0])).toBe(1);
  });

  it("IN15 못 보내면 첨부도 남고 다시 보낼 때 한 번 나간다", async () => {
    const online = { value: false };
    const m = await mount({ online });
    await m.paste(one);
    await m.press("x", ENTER);
    expect(m.now()).toContain("📎 one.png");
    expect(m.now()).toContain("❯ x");
    online.value = true;
    await m.press(ENTER);
    expect(m.sent()).toHaveLength(2);
    expect(picturesOf(m.sent()[1])).toBe(1);
    expect(m.now()).not.toContain("📎");
  });

  it("IN16 읽는 함수가 없으면 경로는 글", async () => {
    const m = await mount({ reader: false });
    await m.paste(one);
    await m.press(ENTER);
    expect(m.sent()[0]).toBe(one);
  });

  it("SD1 run 중 사진 메시지는 화면 줄로 기다린다", async () => {
    const m = await mount();
    m.emitter.emit("runStart", "r1");
    await sleep(60);
    await m.paste(one);
    await m.press("대기", ENTER);
    expect(picturesOf(m.sent()[0])).toBe(1);
    expect(m.now()).toContain("⏳ [사진 1장] 대기");
  });

  it("SD2·SD3 압축 중 잡아 둔 줄은 순서대로 자기 사진만 갖고, 못 보낸 줄만 사용자 줄이 된다", async () => {
    const online = { value: true };
    const m = await mount({ online });
    await m.press("/compact", ENTER);
    await m.paste(one);
    await m.press("첫", ENTER);
    await m.press("둘", ENTER);
    await m.paste(two);
    await m.press("셋", ENTER);
    expect(m.sent()).toHaveLength(0);
    expect(m.now()).toContain("⏳ [사진 1장] 첫");
    m.onSendMessage.mockImplementation((message: Outgoing, _model?: string, onNotSent?: () => void) => {
      if (message !== "둘") return true;
      onNotSent?.();
      return false;
    });
    m.emitter.emit("compacted", "요약");
    await vi.waitFor(() => expect(m.sent()).toHaveLength(3));
    expect(m.sent().map((s) => [shownLine(s), picturesOf(s)])).toEqual([["[사진 1장] 첫", 1], ["둘", 0], ["[사진 1장] 셋", 1]]);
  });

  it("SD4 모델 불일치 뒤 다시 보내도 같은 사진이 한 번, 표시는 한 번", async () => {
    const m = await mount();
    await m.paste(one);
    await m.press("다시", ENTER);
    const first = m.sent()[0]!;
    m.emitter.emit("defaultModelMismatchBlocked", { savedProfileId: "p/gone", fallbackProfileId: "p/alpha", profiles: MODELS, originalMessage: first });
    await sleep(100);
    m.emitter.emit("modelSet", "p/alpha", "alpha-model");
    await vi.waitFor(() => expect(m.sent()).toHaveLength(2));
    expect(m.sent()[1]).toBe(first);
    expect(shownLine(first)).toBe("[사진 1장] 다시");
  });

  it("SD5 새 사진 메시지로 바뀌면 새 것만 다시 나가고 알림 앞에 앞 화면 줄", async () => {
    const m = await mount();
    const rejects: ((reason: "default-model-mismatch") => void)[] = [];
    m.onSendMessage.mockImplementation((...args: unknown[]) => {
      rejects.push(args[3] as (reason: "default-model-mismatch") => void);
      return true;
    });
    m.emitter.emit("runStart", "r1");
    await sleep(60);
    await m.paste(one);
    await m.press("앞", ENTER);
    await m.paste(two);
    await m.press("뒤", ENTER);
    for (const i of [0, 1]) {
      m.emitter.emit("defaultModelMismatchBlocked", { savedProfileId: "p/gone", fallbackProfileId: "p/alpha", profiles: MODELS, originalMessage: m.sent()[i]! });
      rejects[i]!("default-model-mismatch");
      await sleep(100);
    }
    expect(m.all()).toContain("[사진 1장] 앞");
    expect(m.all()).toContain(TEXT.repl.heldMessageReplaced);
    m.emitter.emit("runEnd", "r1", "completed", undefined, undefined);
    m.emitter.emit("modelSet", "p/alpha", "alpha-model");
    await vi.waitFor(() => expect(m.sent()).toHaveLength(3));
    expect(m.sent()[2]).toBe(m.sent()[1]);
  });

  it("LV1·LV2·LV3 낮은 터미널의 첨부 10장, 떼기 뒤 찌꺼기 없음, 긴 이름은 한 행", async () => {
    const m = await mount({ rows: 12 });
    const many = Array.from({ length: 10 }, (_, i) => make(`p${i}.png`));
    await m.paste(many.join("\n"));
    await m.press("x".repeat(400));
    expect(m.count("📎")).toBe(1);
    expect(m.now()).toContain("claude-x");
    await m.press(ESC, ESC);
    expect(m.now()).not.toContain("📎");
    const long = make(`${"긴이름".repeat(27)}.png`);
    await m.paste(long);
    expect(m.now().split("\n").filter((row) => row.includes("긴이름"))).toHaveLength(1);
  });
});
