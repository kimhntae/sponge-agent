/**
 * T-2433 C·P — 키를 저장소로 옮기는 화면. 실제 `WizardApp` 을 가짜 터미널로 끝까지 돌린다: 설정은 임시 폴더의 파일, 키체인은
 * `FakeSecurity` 다. 값은 지어낸 표식(`FAKE-…`)이고, 화면 기록 전체에 그것이 없는지 본다.
 */
import fs from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { runSetupWizard } from "../../../../src/adapters/channels/cli/setup-wizard.js";
import { setupText } from "../../../../src/adapters/channels/cli/components/setup/setup-text.js";
import { telegramSetupDescriptor } from "../../../../src/adapters/channels/telegram/setup-descriptor.js";
import type { SetupGatewayOutcome } from "../../../../src/core/setup/run-mode.js";
import { FAKE_TOKEN, type FakeUser } from "../../../helpers/fake-telegram-api.js";
import { DOWN, ENTER, ESC, SAVED_OWNER, nthCode, startClaimWizard, type ClaimWizard, type ClaimWizardOptions } from "../../../helpers/owner-claim-wizard.js";
import { IDLE_CLAIM_PAUSE } from "../../../helpers/setup-gateway-port.js";

const CTRL_C = "\u0003";
const ME: FakeUser = { chatId: 7_123_456_789 };
const NAMES = ["provider.anthropic", "telegram.bot-token", "search.brave"];
const VALUES = ["FAKE-anthropic", "1:FAKE-telegram", "FAKE-brave"];
const FULL = (language: "ko" | "en" = "ko") => ({
  version: 1,
  language,
  providers: { anthropic: { apiKey: VALUES[0] }, claudecode: { enabled: true } },
  defaultModel: "cc-haiku",
  channels: { cli: { enabled: true }, telegram: { enabled: true, botToken: VALUES[1], ownerId: SAVED_OWNER } },
  tools: { web: { search: { enabled: true, brave: { apiKey: VALUES[2] } } } },
});
const seedAll: ClaimWizardOptions["seed"] = async ({ stored }) => {
  for (const [at, name] of NAMES.entries()) await stored.save({ name, alias: "default" }, VALUES[at]!, "keychain");
};

/** Enter 만 쳐서 `until` 화면까지. 지나온 화면을 이름으로 준다. */
async function walkTo(wizard: ClaimWizard, until: "secretPlace" | "review"): Promise<Record<string, string>> {
  const { text } = wizard;
  const screens: [string, string][] = [
    ["language", "(●)"],
    ["welcome", text.welcomeHint],
    ["provider", text.provider.title],
    ["apiKey", text.stepTitle.apikey],
    ["model", text.model.title],
    ["tools", text.tools.title],
    ["skills", text.skills.title],
    ["channel", text.channel.title],
    ["runMode", text.runMode.title],
    ["secretPlace", text.secretPlace.title],
    ["review", text.review.hint],
  ];
  const frames: Record<string, string> = {};
  for (const [name, wanted] of screens) {
    await wizard.see(wanted);
    frames[name] = wizard.frame();
    if (name === until) return frames;
    wizard.press(ENTER);
  }
  return frames;
}
const drawn = (wizard: ClaimWizard) => stripVTControlCharacters(wizard.raw());
const secretFiles = (wizard: ClaimWizard) =>
  (fs.readdirSync(wizard.dir, { recursive: true }) as string[]).filter((file) => /secret/.test(path.basename(file)));
const saved = (wizard: ClaimWizard) => vi.waitFor(() => expect(wizard.onDone).toHaveBeenCalledTimes(1));
const noticesOf = (wizard: ClaimWizard) => ((wizard.onDone.mock.calls[0]?.[0] as SetupGatewayOutcome).notices ?? []).join("");

describe("보관 자리 화면 (T-2433)", () => {
  it.each(["ko", "en"] as const)("C1·C2 옮길 이름과 되돌아갈 때의 일을 말하고, 값은 끝까지 화면에 없다 (%s)", async (language) => {
    const wizard = await startClaimWizard({ config: FULL(language), language });
    const { text } = wizard;
    const frames = await walkTo(wizard, "secretPlace");
    const shown = frames["secretPlace"]!;
    for (const name of NAMES) expect(shown).toContain(name);
    expect(shown).toContain(text.secretPlace.olderVersion);
    expect(shown).toContain(`(●) ${text.secretPlace.place.keychain}`);
    expect(shown).toContain(`( ) ${text.secretPlace.place.file}`);
    expect(shown).not.toContain(text.secretPlace.fileWarning);
    wizard.press(DOWN);
    await wizard.see(text.secretPlace.fileWarning);
    wizard.press(DOWN);
    await wizard.see(`(●) ${text.secretPlace.place.keychain}`);
    wizard.press(ENTER);
    await wizard.see(text.review.hint);
    wizard.press(ENTER);
    await saved(wizard);
    expect(drawn(wizard)).toContain("provider.anthropic");
    for (const value of VALUES) expect(drawn(wizard)).not.toContain(value);
    expect(wizard.file()).not.toContain("FAKE-");
    expect(noticesOf(wizard)).toBe("");
  });

  it("C3 여기서 Ctrl+C 하면 설정도 저장소도 그대로다", async () => {
    const wizard = await startClaimWizard({ config: FULL() });
    const before = wizard.file();
    await walkTo(wizard, "secretPlace");
    wizard.press(CTRL_C);
    await vi.waitFor(() => expect(wizard.onAbort).toHaveBeenCalled());
    expect(wizard.file()).toBe(before);
    expect(wizard.security.calls).toEqual([]);
    expect(secretFiles(wizard)).toEqual([]);
  });

  it("C4 보관이 실패하면 이름과 이유를 말하고 적용하지 않으며, Esc 로 돌아와 다시 Enter 하면 된다", async () => {
    const wizard = await startClaimWizard({ config: FULL() });
    const before = wizard.file();
    await walkTo(wizard, "review");
    wizard.security.locked = true;
    wizard.press(ENTER);
    await wizard.see("provider.anthropic 값을 보관하지 못했습니다");
    expect(wizard.frame()).not.toContain("설정이 저장되었습니다");
    expect(wizard.apply).not.toHaveBeenCalled();
    expect(wizard.file()).toBe(before);
    wizard.security.locked = false;
    wizard.press(ESC);
    await wizard.see(wizard.text.review.hint);
    wizard.press(ENTER);
    await saved(wizard);
    expect(wizard.file()).not.toContain("FAKE-");
  });

  it("C5·C7 못 읽는 값은 화면마다 그렇게 보이고, 끝난 뒤 이름과 할 일을 말한다", async () => {
    const { anthropic: _key, ...providers } = FULL().providers;
    const wizard = await startClaimWizard({
      config: { ...FULL(), providers, channels: { telegram: { enabled: true, ownerId: SAVED_OWNER } }, tools: {} },
      seed: async (at) => {
        await seedAll(at);
        at.security.locked = true;
      },
    });
    const { text } = wizard;
    const frames = await walkTo(wizard, "review");
    for (const name of ["apiKey", "tools", "channel"]) {
      expect(frames[name], name).toContain(text.keptUnreadable);
      expect(frames[name], name).not.toContain(text.keptSecret);
    }
    expect(frames["review"]).toContain(text.review.unreadableLabel);
    for (const name of NAMES) expect(frames["review"]).toContain(name);
    wizard.press(ENTER);
    await saved(wizard);
    for (const name of NAMES) expect(noticesOf(wizard)).toContain(name);
    expect(noticesOf(wizard)).toContain("sponge setup");
    expect(wizard.security.calls.some((call) => call.args[0] === "-i" && call.stdin === undefined)).toBe(false);
    wizard.security.locked = false;
    expect(await wizard.stored.read("provider.anthropic")).toEqual({ kind: "found", value: VALUES[0] });
  });

  it("C6 저장이 키를 인용한 오류로 실패해도 화면에 값이 없다", async () => {
    const wizard = await startClaimWizard({
      config: FULL(),
      wrapSave: () => async () => {
        throw new Error(`could not write ${VALUES.join(" / ")}`);
      },
    });
    await walkTo(wizard, "review");
    wizard.press(ENTER);
    await wizard.see("could not write ***");
    for (const value of VALUES) expect(drawn(wizard)).not.toContain(value);
  });

  it("C7 연 사이에 바뀐 값을 남겼으면 끝난 뒤 말한다", async () => {
    const wizard = await startClaimWizard({ config: FULL() });
    await walkTo(wizard, "review");
    fs.writeFileSync(wizard.configPath, JSON.stringify({ ...FULL(), providers: { anthropic: { apiKey: "FAKE-edited" } } }));
    wizard.press(ENTER);
    await saved(wizard);
    expect(noticesOf(wizard)).toContain("provider.anthropic");
    expect(noticesOf(wizard)).toContain("설정하는 동안");
    expect(noticesOf(wizard)).not.toContain("FAKE-");
    expect(wizard.file()).toContain("FAKE-edited");
  });
});

describe("Telegram 소유자와 보관 (T-2433)", () => {
  /** 새 토큰을 넣고 내 글을 "네" 로 확인해 실행 방식 화면까지. */
  async function claimed(options: ClaimWizardOptions = {}): Promise<ClaimWizard> {
    const wizard = await startClaimWizard(options);
    const { text } = wizard;
    await wizard.toChannel();
    await wizard.enterToken();
    const code = await wizard.waitForCode(1);
    wizard.api.say(ME, code);
    await wizard.see(text.claim.confirm.question);
    wizard.press(DOWN);
    await wizard.see(`> (●) ${text.claim.confirm.yes}`);
    wizard.press(ENTER);
    await wizard.see(text.runMode.title);
    wizard.press(ENTER);
    await wizard.see(text.secretPlace.title);
    return wizard;
  }

  it("PM-31 P1 새 코드를 보내고 네를 고른 뒤 보관 자리 화면에서 Ctrl+C 하면 아무것도 바뀌지 않는다", async () => {
    const wizard = await claimed();
    const before = wizard.file();
    expect(before).not.toContain(String(ME.chatId));
    wizard.press(CTRL_C);
    await vi.waitFor(() => expect(wizard.onAbort).toHaveBeenCalled());
    expect(wizard.file()).toBe(before);
    expect(wizard.security.calls).toEqual([]);
  });

  it.each([
    ["예전 소유자가 있으면 그대로다", undefined, SAVED_OWNER],
    ["처음 설치면 칸이 없다", { enabled: false }, undefined],
  ] as const)("PM-31 P2 네 뒤 보관이 실패하면 — %s", async (_name, telegram, owner) => {
    const wizard = await claimed(telegram ? { telegram } : {});
    wizard.press(ENTER);
    await wizard.see(wizard.text.review.hint);
    wizard.security.locked = true;
    wizard.press(ENTER);
    await wizard.see("telegram.bot-token 값을 보관하지 못했습니다");
    expect(wizard.savedTelegram()["ownerId"]).toBe(owner);
    expect(wizard.apply).not.toHaveBeenCalled();
  });

  it("PM-31 P3 보관한 토큰을 그대로 두면 다시 묻지 않고, 새로 치면 확인을 거친다", async () => {
    const options: ClaimWizardOptions = { telegram: { enabled: true, ownerId: SAVED_OWNER }, seed: async ({ stored }) => {
      await stored.save({ name: "telegram.bot-token", alias: "default" }, VALUES[1]!, "keychain");
    } };
    const kept = await startClaimWizard(options);
    await kept.toChannel();
    kept.press(ENTER);
    await kept.see(kept.text.runMode.title);
    kept.press(ENTER);
    await kept.see(kept.text.secretPlace.title);
    kept.press(ENTER);
    await kept.see(kept.text.review.hint);
    kept.press(ENTER);
    await saved(kept);
    expect(kept.createClaimBot).not.toHaveBeenCalled();
    expect(kept.savedTelegram()).toEqual({ enabled: true, ownerId: SAVED_OWNER });

    const changed = await startClaimWizard(options);
    await changed.toChannel();
    await changed.enterToken();
    expect(await changed.waitForCode(1)).toBe(nthCode(1));
    expect(changed.createClaimBot).toHaveBeenCalledWith(FAKE_TOKEN);
  });
});

describe("터미널이 아닌 곳 (T-2433)", () => {
  it("E4 지금의 거부 문구로 끝나고 저장소를 열지 않는다", async () => {
    const openSetup = vi.fn();
    const wizard = await startClaimWizard({ config: FULL() });
    const isTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    try {
      await expect(
        runSetupWizard({
          configPath: wizard.configPath,
          openSetup,
          gateway: { probe: vi.fn(), apply: vi.fn(), ...IDLE_CLAIM_PAUSE },
          channelSetup: telegramSetupDescriptor,
          createClaimBot: vi.fn(),
          randomBytes: (size) => new Uint8Array(size),
          checkProviderKey: vi.fn(),
          listBuiltinSkills: async () => [],
          fetchLiveModels: async () => [],
        }),
      ).rejects.toThrow(setupText("ko").needsTty);
      expect(openSetup).not.toHaveBeenCalled();
    } finally {
      if (isTTY) Object.defineProperty(process.stdin, "isTTY", isTTY);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });
});
