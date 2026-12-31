/**
 * T-2433 G — 실제 진입점(`bin/sponge.js`)을 진짜 터미널(tmux)에서 돌려 평문 키를 옮기고, 다시 열고, Gateway 를 띄운다.
 * 자리는 늘 전용 파일이다(`secrets.store: "file"` 을 미리 적는다) — `security` 는 절대 경로로 불려 대역을 끼울 수 없다.
 * 업체는 groq 다 — 위자드가 키를 온라인으로 확인하지 않는 업체라 바깥에 요청이 나가지 않는다.
 * tmux 가 없는 기계에서는 건너뛴다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { BODY_CHECK_MARGIN_MS, COMMAND_TIMEOUT_MS, bootLogTail, expectServing, openSpongeTerminal, sponge, useLifecycleSandbox, type Sandbox } from "../helpers/gateway-lifecycle-sandbox.js";
import { REVIEW, RUN_MODE, picked } from "../helpers/setup-walk.js";
import { TMUX_INSTALLED, type Terminal } from "../launchd/terminal.js";

const KEY = "FAKE-move-keys-e2e";
const PLACE = "키를 보관할 자리";
const sandboxes = useLifecycleSandbox();

/** 첫 화면부터 끝까지 Enter 만 친다. */
async function enterThrough(setup: Terminal): Promise<void> {
  const screens = [picked("한국어"), "Enter로 설정 시작", "AI 공급자 선택", "설정됨 — 그대로 두려면 Enter", "기본 모델 선택", "Space로 web_search 토글", "내장 스킬 선택", "Space로 Telegram 토글", RUN_MODE, PLACE, REVIEW];
  for (const wanted of screens) {
    const shown = await setup.waitFor(wanted);
    expect(shown.includes(KEY)).toBe(false);
    // 위자드는 화면을 지우며 그려, 지나간 화면은 끝난 뒤의 기록에 없다. 그래서 여기서 본다.
    if (wanted === PLACE) {
      expect(shown).toContain("(●) 전용 파일");
      expect(shown).toContain("provider.groq");
    }
    await setup.press("Enter");
  }
  const code = await setup.exit(COMMAND_TIMEOUT_MS);
  const all = await setup.transcript();
  expect(all.includes(KEY)).toBe(false);
  expect(code, all).toBe(0);
}

describe.skipIf(!TMUX_INSTALLED)("sponge setup 이 평문 키를 옮긴다 — 실제 진입점 (T-2433)", () => {
  it("G1~G3 옮기고, 다시 열어도 묻지 않고, 그 키로 Gateway 가 뜬다", { timeout: 4 * COMMAND_TIMEOUT_MS + BODY_CHECK_MARGIN_MS }, async () => {
    const box: Sandbox = await sandboxes.make();
    const layout = dataLayout(box.dataDir);
    fs.mkdirSync(path.dirname(layout.configFile), { recursive: true });
    fs.writeFileSync(layout.configFile, JSON.stringify({
      version: 1,
      language: "ko",
      providers: { groq: { apiKey: KEY } },
      defaultModel: "groq:openai/gpt-oss-120b",
      channels: { cli: { enabled: true } },
      tools: { web: { search: { enabled: true } } },
      secrets: { store: "file" },
    }));

    await enterThrough(await openSpongeTerminal(box, {}, "setup"));
    const config = fs.readFileSync(layout.configFile, "utf-8");
    expect(config.includes(KEY)).toBe(false);
    expect(JSON.parse(config)).toMatchObject({ version: 1, providers: { groq: {} }, secrets: { store: "file" } });
    expect(fs.statSync(layout.secretValuesFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(layout.secretListFile, "utf-8")).secrets).toMatchObject([{ name: "provider.groq", place: "file" }]);

    await enterThrough(await openSpongeTerminal(box, {}, "setup"));

    const started = await sponge(box, "gateway", "start");
    expect(started.status, `${started.stderr}\n${bootLogTail(box)}`).toBe(0);
    await expectServing(box);
    const log = fs.readFileSync(layout.gatewayLogFile, "utf-8");
    expect(log).not.toMatch(/config_value_plain|config_value_unused/);
    expect(log.includes(KEY)).toBe(false);
    const providers = log.split("\n").filter((line) => /"env\.|provider/.test(line)).join("\n");
    expect(providers).toContain("groq");
  });
});
