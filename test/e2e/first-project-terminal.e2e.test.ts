/**
 * T-2198 — 프로젝트가 없는 첫 `sponge chat` 의 질문을 실제 진입점(`bin/sponge.js`)과 진짜 터미널(tmux)에서 본다. 예전에는 사람이
 * 봤다(TC-CHAT-30 액션 1·2·3·5·6·7 — 이 파일로 옮김). 단언 옆 `[키]` 는 옮긴 기대값을 가리킨다. 실제 모델이 쓰는 설정 초안(액션 4)은
 * TC 에 남는다.
 *
 * 격리는 `setup-wizard-terminal.e2e.test.ts` 와 같다 — 홈·데이터 폴더·포트는 `gateway-lifecycle-sandbox.ts`, `PATH` 맨 앞의 가짜
 * `launchctl`·`systemctl`·`claude`. 키가 없어 모델은 불리지 않는다. tmux 가 없는 기계에서는 건너뛴다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CHAT_INPUT_LINE, CHAT_READY } from "../helpers/chat-screen.js";
import { canConnect } from "../helpers/gateway-boot.js";
import {
  BODY_CHECK_MARGIN_MS,
  COMMAND_TIMEOUT_MS,
  openSpongeTerminal,
  useLifecycleSandbox,
  type Sandbox,
} from "../helpers/gateway-lifecycle-sandbox.js";
import { spongeText } from "../../src/entrypoints/sponge/sponge-text.js";
import { TMUX_INSTALLED, type Terminal } from "../launchd/terminal.js";

const sandboxes = useLifecycleSandbox();
const TEXT = spongeText("ko").entry;
const QUESTION = TEXT.firstProjectChoice.trim().split("\n").at(-1)!;
const UP_MS = COMMAND_TIMEOUT_MS;
const testLimit = (commands: number): number => commands * COMMAND_TIMEOUT_MS + BODY_CHECK_MARGIN_MS;

interface World {
  readonly box: Sandbox;
  chat(): Promise<Terminal>;
  /** 만들어진 프로젝트 폴더 이름들. */
  projects(): string[];
}

async function makeWorld(): Promise<World> {
  const box = await sandboxes.make();
  const bin = path.join(box.home, "fake-bin");
  fs.mkdirSync(bin, { recursive: true });
  const script = ["#!/bin/sh", 'case "$(basename "$0") $*" in', '  "launchctl print "*) exit 113 ;;', "  systemctl*is-active*) echo inactive; exit 3 ;;", '  "claude "*) exit 1 ;;', "esac", "exit 0", ""].join("\n");
  for (const name of ["launchctl", "systemctl", "claude"]) fs.writeFileSync(path.join(bin, name), script, { mode: 0o755 });
  const env = { PATH: `${bin}:${process.env["PATH"] ?? ""}` };
  const configFile = path.join(box.dataDir, "config", "sponge.config.json");
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, `${JSON.stringify({ version: 1, language: "ko", defaultModel: "claude-haiku-4-5", channels: { cli: { enabled: true } }, providers: { claudecode: { enabled: true } } })}\n`);
  return {
    box,
    chat: () => openSpongeTerminal(box, env, "chat"),
    projects: () => {
      const dir = path.join(box.dataDir, "projects");
      return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => !name.startsWith(".")) : [];
    },
  };
}

/** `/exit` 로 닫는다. */
async function exitChat(chat: Terminal): Promise<void> {
  await chat.waitFor(CHAT_READY, UP_MS);
  await chat.type("/exit");
  await chat.press("Enter");
  expect(await chat.exit(UP_MS)).toBe(0);
}

describe.skipIf(!TMUX_INSTALLED)("sponge chat 첫 프로젝트 질문 — 진짜 터미널 (T-2198)", () => {
  it("CHAT-30 틀린 답·미리 친 글은 안내하고 다시 묻고, 잘못된 이름은 가볍게 시작한다", { timeout: testLimit(2) }, async () => {
    const w = await makeWorld();
    const chat = await w.chat();
    // 질문이 뜨기 전에 친 글도 답으로 소비되지 않는다.
    await chat.type("/help");
    await chat.press("Enter");
    await chat.waitFor(QUESTION, UP_MS);
    await chat.waitFor(TEXT.firstProjectInvalid.trim(), UP_MS); // [CHAT-30:1] 안내
    await chat.waitFor(/선택 \(기본 1\):[\s\S]*선택 \(기본 1\):/); // [CHAT-30:1] 같은 질문 다시
    expect(await chat.transcript()).not.toMatch(CHAT_INPUT_LINE);
    expect(w.projects()).toEqual([]);

    await chat.type("2");
    await chat.press("Enter");
    await chat.waitFor(TEXT.firstProjectName.trim().split("\n").at(-1)!, UP_MS); // [CHAT-30:2] 이름 질문
    await chat.type("Bad Name");
    await chat.press("Enter");
    await chat.waitFor(CHAT_READY, UP_MS); // [CHAT-30:2] 채팅 화면
    expect(await chat.transcript()).toContain(TEXT.firstProjectBadName.replace("[sponge] ", "").trim().replace(/\.$/, ""));
    await exitChat(chat);
  });

  it("CHAT-30 빈 입력은 질문 없이 채팅 화면으로 가고 daily 가 생긴다", { timeout: testLimit(2) }, async () => {
    const w = await makeWorld();
    const chat = await w.chat();
    await chat.waitFor(QUESTION, UP_MS);
    await chat.press("Enter");
    await chat.waitFor(CHAT_READY, UP_MS);
    expect(w.projects()).toEqual(["daily"]); // [CHAT-30:3]
    await exitChat(chat);
  });

  it.each([
    ["선택 질문에서 Ctrl+C", false, "\u0003"],
    ["이름 질문에서 Ctrl+C", true, "\u0003"],
    ["선택 질문에서 Ctrl+D", false, "\u0004"],
  ])("CHAT-30 %s 는 스택 없이 0 으로 끝나고 아무것도 띄우지 않는다", { timeout: testLimit(1) }, async (_name, atName, key) => {
    const w = await makeWorld();
    const chat = await w.chat();
    await chat.waitFor(QUESTION, UP_MS);
    if (atName) {
      await chat.type("2");
      await chat.press("Enter");
      await chat.waitFor(TEXT.firstProjectName.trim().split("\n").at(-1)!, UP_MS);
    }
    await chat.type(key);
    expect(await chat.exit(UP_MS)).toBe(0); // [CHAT-30:5~7] `echo $?` 0
    const text = await chat.transcript();
    for (const absent of ["AbortError", "ABORT_ERR", "\n    at "]) expect(text).not.toContain(absent);
    expect(text).not.toMatch(CHAT_INPUT_LINE);
    expect(text).not.toContain("Gateway");
    expect(w.projects()).toEqual([]);
    expect(await canConnect(w.box.port)).toBe(false);
    expect(fs.existsSync(w.box.pidFile)).toBe(false);
  });
});
