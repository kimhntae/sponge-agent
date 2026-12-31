/**
 * T-2244 — Telegram `/skills on|off` 의 **배선** (design §5 E1·E2): 실제 Gateway 조립·실제 내장 스킬·실제 설정 파일·루프백 가짜 Bot API.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { telegramText } from "../../src/adapters/channels/telegram/telegram-text.js";
import type { BuiltinSkillItem } from "../../src/contracts/skills/builtin-admin.js";
import { ownerCommandText } from "../../src/core/commands/owner-command-text.js";
import { getDefaultConfigPath, getDefaultUserSkillsDir } from "../../src/platform/config/default-paths.js";
import { failureOf } from "../helpers/gateway-boot.js";
import { systemOf } from "../helpers/scripted-gateway.js";
import { DM, inGroup, OWNER, telegramKey, useTelegramFakeGateway, type TelegramGateway } from "../helpers/telegram-fake-gateway.js";

const gw = useTelegramFakeGateway();
const T = ownerCommandText("ko").skills;
const OFF_NOTICE = telegramText("ko").run.skillTurnedOff("weather");
const GROUP = -1002244;

async function weatherEnabled(t: TelegramGateway): Promise<boolean | undefined> {
  const response = await t.client.request("skill.list", { sessionKey: telegramKey(OWNER, "alpha") });
  expect(failureOf(response), "skill.list").toBeUndefined();
  const { builtin } = (response as { payload: { builtin: BuiltinSkillItem[] } }).payload;
  return builtin.find((skill) => skill.name === "weather")?.enabled;
}
const configBytes = () => fs.readFileSync(getDefaultConfigPath(), "utf8");

describe("Telegram `/skills on|off` (T-2244)", () => {
  it("T-2244 E1 소유자 1:1 에서 끄면 다음 턴의 목록에서 빠지고, 켜면 다시 쓰인다", async () => {
    const t = await gw.launchTelegram();
    await t.say(DM, "/project use alpha");
    const before = gw.requests().length;

    await t.say(DM, "/skills off weather");
    expect(t.sent(DM).at(-1)).toBe(T.builtin.turnedOff("weather"));
    expect(await weatherEnabled(t)).toBe(false);
    await t.say(DM, "/skills");
    expect(t.sent(DM).at(-1)!.split("\n")).toContain(T.builtin.listBuiltinOff("weather"));
    await t.say(DM, "/skills show weather");
    // T-2388: the list shows the name, so it can be read — sponge's reason above the marked source.
    expect(t.sent(DM).join("\n")).toContain("\n지금 쓰이지 않습니다 — 꺼져 있습니다. 켜기: /skills on weather\n│ ");
    expect(t.sent(DM).join("\n")).toContain("│ name: weather");
    await t.say(DM, "/weather 서울");
    expect(t.sent(DM).at(-1)).toBe(OFF_NOTICE);
    expect(gw.requests().length).toBe(before);

    await t.say(DM, "안녕");
    await t.untilFinalized(1);
    expect(systemOf(gw.requests().at(-1))).toContain("web-access");
    expect(systemOf(gw.requests().at(-1))).not.toMatch(/weather/);

    await t.say(DM, "/skills on weather");
    expect(t.sent(DM).at(-1)).toContain(T.builtin.turnedOn("weather"));
    expect(await weatherEnabled(t)).toBe(true);
    await t.say(DM, "/weather 서울");
    await t.untilFinalized(2);
    expect(t.sent(DM).filter((text) => text === OFF_NOTICE)).toHaveLength(1);
    expect(systemOf(gw.requests().at(-1))).toMatch(/weather/);
    t.expectIdle("E1");
  });

  it("T-2244 E2 그룹에서는 소유자도 다른 사람도 바꾸지 못한다 — 설정 파일이 그대로다", async () => {
    const t = await gw.launchTelegram({ telegram: { allowedChatIds: [GROUP] } });
    await t.say(DM, "/project use alpha");
    const people = [inGroup(GROUP, OWNER), inGroup(GROUP, 5151)];
    const nothingChanges = async (command: string, enabled: boolean) => {
      const bytes = configBytes();
      for (const person of people) {
        await t.say(person, command);
        expect(configBytes()).toBe(bytes);
        expect(await weatherEnabled(t)).toBe(enabled);
      }
    };
    await nothingChanges("/skills off weather", true);
    const untouched = configBytes();
    await t.say(DM, "/skills off weather");
    expect(configBytes()).not.toBe(untouched);
    await nothingChanges("/skills on weather", false);
    expect(t.everythingTo(GROUP).filter((text) => text === T.ownerDmOnly).length).toBeGreaterThanOrEqual(2);
    expect(t.count("agent.run.accepted")).toBe(0);
  });

  it("T-2420 E2 조건을 못 채운 공용 스킬은 /skills 와 /skills show 가 사유를 말한다", async () => {
    const t = await gw.launchTelegram({
      prepare: () => {
        const dir = path.join(getDefaultUserSkillsDir(), "s-gated");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "SKILL.md"), '---\nname: s-gated\ndescription: d\nmetadata: {"sponge": {"requires": {"bins": ["t2420-no-such-bin"]}}}\n---\n공용 본문\n');
      },
    });
    await t.say(DM, "/project use alpha");
    await t.say(DM, "/skills");
    expect(t.sent(DM).at(-1)!.split("\n")).toContain("  ⚠ s-gated (공용 · 조건이 맞지 않아 쓰이지 않음) — 없는 실행 파일: t2420-no-such-bin");
    await t.say(DM, "/skills show s-gated");
    expect(t.sent(DM).at(-1)).toContain("\n아직 조건이 맞지 않아 쓰이지 않습니다 — 없는 실행 파일: t2420-no-such-bin\n│ ");
    expect(t.sent(DM).at(-1)).toContain("│ 공용 본문");
  });
});
