/**
 * T-2401 — CLI 에만 있는 명령 안내의 **배선** (design §5 E1): 실제 Gateway 조립·루프백 가짜 Bot API.
 */
import { describe, expect, it } from "vitest";
import { CLI_OWNER_COMMANDS } from "../../src/adapters/channels/cli/builtin-commands.js";
import { TELEGRAM_OWNER_COMMANDS } from "../../src/adapters/channels/telegram/commands.js";
import { telegramText } from "../../src/adapters/channels/telegram/telegram-text.js";
import { DM, useTelegramFakeGateway } from "../helpers/telegram-fake-gateway.js";

const gw = useTelegramFakeGateway();
const ONLY = telegramText("ko").run.cliOnly;
const telegramNames: readonly string[] = TELEGRAM_OWNER_COMMANDS;
const cliOnly = CLI_OWNER_COMMANDS.filter((name) => !telegramNames.includes(name));

describe("Telegram 에 친 CLI 전용 명령 (T-2401)", () => {
  it("T-2401 E1 실제 조립에서 모델 없이 CLI 전용이라고 답한다", async () => {
    const t = await gw.launchTelegram();
    await t.say(DM, "/project use alpha");
    const before = gw.requests().length;
    const accepted = t.count("agent.run.accepted");
    for (const name of cliOnly) await t.say(DM, `/${name}`);
    expect(cliOnly.length).toBeGreaterThan(0);
    expect(t.sent(DM).filter((x) => x === ONLY)).toHaveLength(cliOnly.length);
    expect(gw.requests().length).toBe(before);
    expect(t.count("agent.run.accepted")).toBe(accepted);
    await t.say(DM, "안녕");
    await t.untilFinalized(1);
    for (const name of cliOnly) expect(JSON.stringify(gw.requests().slice(before))).not.toContain(`"/${name}"`);
    t.expectIdle("E1");
  });
});
