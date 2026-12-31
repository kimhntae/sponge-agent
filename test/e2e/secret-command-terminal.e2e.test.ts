/**
 * T-2430 I1·I2·I6 — `sponge secret` 을 실제 진입점(`bin/sponge.js`)과 진짜 터미널(tmux)에서 본다. 격리 데이터 폴더의 설정이
 * `secrets.store: "file"` 이라 키체인에는 닿지 않는다. tmux 가 없는 기계에서는 터미널 케이스를 건너뛴다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { secretText } from "../../src/core/secrets/secret-text.js";
import { BODY_CHECK_MARGIN_MS, COMMAND_TIMEOUT_MS, openSpongeTerminal, sponge, useLifecycleSandbox, type Sandbox } from "../helpers/gateway-lifecycle-sandbox.js";
import { TMUX_INSTALLED } from "../launchd/terminal.js";

const sandboxes = useLifecycleSandbox();
const TEXT = secretText("ko");
const VALUE = "FAKE-SECRET-Zq81-terminal-Wx07";
const TIMEOUT = { timeout: 3 * COMMAND_TIMEOUT_MS + BODY_CHECK_MARGIN_MS };

async function fileStoreBox(): Promise<Sandbox> {
  const box = await sandboxes.make();
  const { configFile } = dataLayout(box.dataDir);
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify({ language: "ko", secrets: { store: "file" } }));
  return box;
}

describe.skipIf(!TMUX_INSTALLED)("sponge secret — 진짜 터미널 (T-2430)", () => {
  it("I1 넣은 값은 저장되고 화면 어디에도, 일부도 보이지 않으며, 확인하고 지운다", TIMEOUT, async () => {
    const box = await fileStoreBox();
    const layout = dataLayout(box.dataDir);
    const set = await openSpongeTerminal(box, {}, "secret", "set", "provider.anthropic");
    await set.waitFor(TEXT.prompt("Anthropic").trim(), COMMAND_TIMEOUT_MS);
    await set.type(VALUE);
    await set.press("Enter");
    const code = await set.exit(COMMAND_TIMEOUT_MS);
    const shown = await set.transcript();
    expect(code, shown).toBe(0);
    for (const part of [VALUE, VALUE.slice(0, 8), VALUE.slice(-4), "Zq81"]) expect(shown).not.toContain(part);
    expect(shown).toContain(TEXT.saved("provider.anthropic", TEXT.place.file).trim());
    expect(fs.readFileSync(layout.secretValuesFile, "utf-8")).toContain(VALUE);

    const rm = await openSpongeTerminal(box, {}, "secret", "rm", "provider.anthropic");
    await rm.waitFor(TEXT.removeAsk.question.trim(), COMMAND_TIMEOUT_MS);
    await rm.type("y");
    await rm.press("Enter");
    expect(await rm.exit(COMMAND_TIMEOUT_MS)).toBe(0);
    expect(fs.readFileSync(layout.secretValuesFile, "utf-8")).not.toContain(VALUE);
  });

  it("I6 입력 중 Ctrl+C 는 아무것도 저장하지 않고 끝난다", TIMEOUT, async () => {
    const box = await fileStoreBox();
    const set = await openSpongeTerminal(box, {}, "secret", "set", "provider.anthropic");
    await set.waitFor(TEXT.prompt("Anthropic").trim(), COMMAND_TIMEOUT_MS);
    await set.type(VALUE);
    await set.press("C-c");
    expect(await set.exit(COMMAND_TIMEOUT_MS)).toBe(1);
    const shown = await set.transcript();
    expect(shown).toContain(TEXT.cancelled.trim());
    expect(shown).not.toContain("Zq81");
    expect(fs.existsSync(dataLayout(box.dataDir).secretListFile)).toBe(false);
  });
});

describe("sponge secret — 터미널이 아닐 때 (T-2430)", () => {
  it("I2 set 은 거부하고, list 와 help 는 된다", TIMEOUT, async () => {
    const box = await fileStoreBox();
    const [set, list, help] = await Promise.all([
      sponge(box, "secret", "set", "provider.anthropic"),
      sponge(box, "secret", "list"),
      sponge(box, "secret"),
    ]);
    expect([set.status, set.stderr.includes(TEXT.needsTerminal.trim())]).toEqual([1, true]);
    expect([list.status, list.stdout.includes(TEXT.listEmpty.trim())]).toEqual([0, true]);
    expect([help.status, help.stderr.includes("provider.anthropic")]).toEqual([1, true]);
    expect(fs.existsSync(dataLayout(box.dataDir).secretListFile)).toBe(false);
  });
});
