/**
 * T-2242 — Telegram 의 `/이름` 즉답의 **배선** (design §5 E1~E3): 실제 Gateway 조립·실제 내장 스킬·루프백 가짜 Bot API.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { telegramText } from "../../src/adapters/channels/telegram/telegram-text.js";
import { ProjectStore } from "../../src/platform/projects/store.js";
import { failureOf } from "../helpers/gateway-boot.js";
import { systemOf } from "../helpers/scripted-gateway.js";
import { DM, telegramKey, OWNER, useTelegramFakeGateway, type TelegramGateway } from "../helpers/telegram-fake-gateway.js";

const gw = useTelegramFakeGateway();
const OFF = telegramText("ko").run.skillTurnedOff("weather");

async function setEnabled(t: TelegramGateway, enabled: boolean): Promise<void> {
  const response = await t.client.request("skill.setEnabled", { sessionKey: telegramKey(OWNER, "alpha"), name: "weather", enabled });
  expect(failureOf(response), "skill.setEnabled").toBeUndefined();
}
const offCount = (t: TelegramGateway) => t.sent(DM).filter((x) => x === OFF).length;

describe("Telegram 의 꺼진 내장 스킬 `/이름` (T-2242)", () => {
  it("T-2242 E1·E2·E3 끄면 모델 없이 답하고, 켜거나 같은 이름의 프로젝트 스킬이 있으면 run 이 된다", async () => {
    const t = await gw.launchTelegram();
    await t.say(DM, "/project use alpha");
    await setEnabled(t, false);

    const before = gw.requests().length;
    const accepted = t.count("agent.run.accepted");
    await t.say(DM, "/weather 서울");
    expect(offCount(t)).toBe(1);
    expect(gw.requests().length).toBe(before);
    expect(t.count("agent.run.accepted")).toBe(accepted);
    await t.say(DM, "안녕");
    await t.untilFinalized(1);
    expect(JSON.stringify(gw.requests().slice(before))).not.toContain("/weather 서울");

    await setEnabled(t, true);
    await t.say(DM, "/weather 서울");
    await t.untilFinalized(2);
    expect(offCount(t)).toBe(1);

    await setEnabled(t, false);
    const store = new ProjectStore({ dataDir: process.env["SPONGE_DATA_DIR"]! });
    const dir = path.join(store.projectSkillsDir("alpha"), "weather");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: weather\ndescription: 프로젝트 날씨\n---\n\n본문\n");
    const approved = await t.client.request("skill.approve", { sessionKey: telegramKey(OWNER, "alpha"), name: "weather" });
    expect(failureOf(approved), "skill.approve").toBeUndefined();
    await t.say(DM, "/weather 서울");
    await t.untilFinalized(3);
    expect(offCount(t)).toBe(1);
    expect(systemOf(gw.requests().at(-1))).toContain("프로젝트 날씨");


    // 덮어쓴 프로젝트 스킬이 없는 대화에서는 여전히 꺼짐이다.
    const other = await t.client.request("project.new", { name: "beta" });
    expect(failureOf(other), "project.new").toBeUndefined();
    await t.say(DM, "/project use beta");
    await t.say(DM, "/weather 서울");
    expect(offCount(t)).toBe(2);
    t.expectIdle("E1~E3");
  });
});
