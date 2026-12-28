/**
 * T-2319 — 설정 없는 `sponge chat` 의 위자드를 취소하면 chat 이 거기서 끝나는지, 실제 진입점(`bin/sponge.js`)과 진짜 터미널(tmux)에서
 * 본다. TTY 없는 경우(`command-dispatch.e2e.test.ts`)는 위자드가 화면을 쥐지 않아, 취소 뒤 프로세스가 끝나지 않는 것을 보지 못한다.
 *
 * 격리는 `setup-wizard-terminal.e2e.test.ts` 와 같다 — 홈·데이터 폴더·포트는 `gateway-lifecycle-sandbox.ts`, `PATH` 맨 앞의 가짜
 * `launchctl`·`systemctl`·`claude`. tmux 가 없는 기계에서는 건너뛴다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { canConnect } from "../helpers/gateway-boot.js";
import {
  BODY_CHECK_MARGIN_MS,
  COMMAND_TIMEOUT_MS,
  openSpongeTerminal,
  useLifecycleSandbox,
} from "../helpers/gateway-lifecycle-sandbox.js";
import { picked } from "../helpers/setup-walk.js";
import { spongeText } from "../../src/entrypoints/sponge/sponge-text.js";
import { TMUX_INSTALLED } from "../launchd/terminal.js";

const sandboxes = useLifecycleSandbox();
const TEXT = spongeText("ko");
const FIRST_PROJECT = TEXT.entry.firstProjectChoice.trim().split("\n").at(-1)!;

describe.skipIf(!TMUX_INSTALLED)("저장하지 못한 위자드 뒤의 sponge chat — 진짜 터미널", () => {
  it("T-2319 위자드를 취소한 chat 은 1로 끝나며 첫 프로젝트·Gateway 로 넘어가지 않는다", { timeout: COMMAND_TIMEOUT_MS + BODY_CHECK_MARGIN_MS }, async () => {
    const box = await sandboxes.make();
    const bin = path.join(box.home, "fake-bin");
    fs.mkdirSync(bin, { recursive: true });
    const script = ["#!/bin/sh", 'case "$(basename "$0") $*" in', '  "launchctl print "*) exit 113 ;;', "  systemctl*is-active*) echo inactive; exit 3 ;;", '  "claude "*) exit 1 ;;', "esac", "exit 0", ""].join("\n");
    for (const name of ["launchctl", "systemctl", "claude"]) fs.writeFileSync(path.join(bin, name), script, { mode: 0o755 });
    // 셸의 `CLAUDE_CODE_PROVIDER=1` 은 위자드를 건너뛰게 한다.
    const env = { PATH: `${bin}:${process.env["PATH"] ?? ""}`, CLAUDE_CODE_PROVIDER: "" };

    const chat = await openSpongeTerminal(box, env, "chat");
    await chat.waitFor(picked("한국어"), COMMAND_TIMEOUT_MS);
    await chat.press("C-c");

    const code = await chat.exit(COMMAND_TIMEOUT_MS);
    const text = await chat.transcript();
    expect(code, text).toBe(1);
    expect(text).toContain(TEXT.setup.cancelled.trim());
    expect(text).not.toContain(FIRST_PROJECT);
    expect(text).not.toMatch(/^❯/m);
    expect(text).not.toContain("Gateway 시작");
    expect(await canConnect(box.port)).toBe(false);
    expect(fs.existsSync(box.pidFile)).toBe(false);
    expect(fs.existsSync(path.join(box.dataDir, "config", "sponge.config.json"))).toBe(false);
    expect(fs.existsSync(path.join(box.dataDir, "projects"))).toBe(false);
  });
});
