import { describe, expect, it } from "vitest";
import { commandText } from "../../../src/entrypoints/cli/command-text.js";
import { cliText } from "../../../src/adapters/channels/cli/cli-text.js";
import { formatSkillList, formatSkillShow } from "../../../src/entrypoints/cli/skill-command.js";
import { skillNewInstruction } from "../../../src/app/skills/skill-new-turn.js";
import { HANGUL } from "../../helpers/copy-leaves.js";

describe("슬래시 명령 응답 문구 — ko·en 두 벌", () => {
  // /project·/grants·/bypass 문구는 core/commands/owner-command-text.ts 로 옮겼다 — 그 검사는 owner-command-text.test.ts.
  it("값이 들어가는 문구는 두 언어 모두 그 값을 담는다", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = commandText(locale);
      expect(text.connectFailed("ws://localhost:3000", "ECONNREFUSED")).toContain("ws://localhost:3000");
      expect(text.connectFailed("ws://localhost:3000", "ECONNREFUSED")).toContain("ECONNREFUSED");
      expect(text.connectFailed("u", "e").endsWith("\n")).toBe(true);
      expect(text.connectFailed("u", "e").split("\n")).toHaveLength(5);
      // T-1851 — 연결은 된 뒤 session.init 이 거절된 안내. 사유를 담고, 연결 실패라고 말하지 않는다.
      const refused = text.sessionInitFailed("사유X");
      expect(refused).toContain("사유X");
      expect(refused).not.toContain("{{");
      expect(refused.startsWith("[sponge]")).toBe(true);
      expect(refused.endsWith("\n")).toBe(true);
      expect(refused).not.toContain("연결할 수 없습니다");
      expect(refused.toLowerCase()).not.toContain("cannot connect");
      expect(refused.toLowerCase()).not.toContain("could not connect");
      expect(text.contextBreakdown.window(200000, 12)).toContain("200000");
      expect(text.contextBreakdown.window(200000, 12)).toContain("12%");
      expect(text.contextBreakdown.counts(9, 41)).toContain("9");
      expect(text.contextBreakdown.counts(9, 41)).toContain("41");
      expect(text.context.set("lang")).toContain("lang");
      expect(text.context.listHeader(4)).toContain("4");
      expect(text.skills.draftRequested("deploy")).toContain("/skills approve deploy");
      expect(text.skills.promotionFailed("EACCES")).toContain("EACCES");
      // T-1173 run-end draft question.
      expect(text.skills.draftAskTitle("deploy")).toContain("deploy");
      expect(text.skills.draftKept("deploy")).toContain("/skills approve deploy");
      expect(text.skills.draftSessionChanged("deploy")).toContain("/skills approve deploy");
      expect(text.skills.draftAskYes.length).toBeGreaterThan(0);
      expect(text.skills.draftAskNo.length).toBeGreaterThan(0);
    }
  });

  it("/usage 스크롤 안내는 두 언어 모두 위치·키를 담고 자리표시자가 남지 않는다", () => {
    for (const locale of ["ko", "en"] as const) {
      const hint = commandText(locale).usage.scrollHint(12, 31);
      expect(hint).toContain("(12/31)");
      expect(hint).not.toContain("{{");
      for (const key of ["↑↓", "esc", "q"]) expect(hint.split(/\s+/)).toContain(key);
    }
    expect(HANGUL.test(commandText("en").usage.scrollHint(1, 2))).toBe(false);
  });

  it("/help 의 /usage 설명은 셋째 장(시스템 작업)까지 말한다", () => {
    expect(cliText("ko").slash.commands.usage).toContain("시스템 작업");
    expect(cliText("en").slash.commands.usage).toContain("background job");
  });

  it("사용법 줄은 명령 모양을 두 언어에서 똑같이 담는다", () => {
    const ko = commandText("ko");
    const en = commandText("en");
    const shape = (s: string) => s.slice(s.indexOf("/"));
    expect(shape(en.context.usage)).toBe(shape(ko.context.usage));
    expect(shape(en.skills.usage)).toBe(shape(ko.skills.usage));
    expect(shape(en.skills.usageNew)).toBe(shape(ko.skills.usageNew));
    // T-2321 — 이름 뒤 글은 목적으로 전달되므로 사용법에 보이고, "전달되지 않았다"는 문구는 없다.
    for (const text of [ko, en]) {
      expect(text.skills.usage).toContain("new <name> [purpose]");
      expect(text.skills.usageNew).toContain("new <skill-name> [purpose]");
      expect(text.skills).not.toHaveProperty("draftTextNotSent");
    }
  });
});

describe("/skills 출력 — 영어 설정", () => {
  const en = commandText("en").skills;
  const ko = commandText("ko").skills;

  it("L-08 목록과 조회 출력에 한글이 없고, 줄 구성은 한국어와 같다", () => {
    const list = formatSkillList(["a", "b"], ["c"], en);
    expect(HANGUL.test(list)).toBe(false);
    expect(list.split("\n")).toHaveLength(formatSkillList(["a", "b"], ["c"], ko).split("\n").length);
    expect(list).toContain("  ✓ a");
    expect(list).toContain("  • c");
    expect(HANGUL.test(formatSkillList([], [], en))).toBe(false);

    const draft = formatSkillShow("deploy", "pending", "BODY", en);
    expect(HANGUL.test(draft)).toBe(false);
    expect(draft).toContain("BODY");
    expect(draft).toContain("/skills approve deploy");
    expect(formatSkillShow("deploy", "active", "BODY", en)).not.toContain("/skills approve");
  });
});

describe("/skills new 지시문 — 모델이 읽는 문구", () => {
  it("L-07 언어 설정을 받지 않는다 — 인자는 스킬 이름 하나다", () => {
    expect(skillNewInstruction.length).toBe(1);
    expect(skillNewInstruction("x")).toContain("skill_create");
  });
});
