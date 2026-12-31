import { describe, expect, it } from "vitest";
import {
  LOCAL_CONVERSATION_LABEL,
  conversationChannelLabel,
  conversationDrawsTables,
  offersGuide,
  ownerCommandsByChannel,
  parseBasePrompt,
  renderBasePrompt,
  renderConversationLine,
  renderModelLine,
  renderTodayLine,
  type BasePromptTemplate,
} from "../../../src/core/projects/base-prompt.js";
import { STRUCTURE_MAX_ROWS_PER_TABLE } from "../../../src/core/projects/file-contracts.js";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";
import { basePromptFixture } from "../../helpers/base-prompt-fixture.js";

/**
 * 계약 함수는 **여기 적은 고정 템플릿**으로 본다 — 실제 문장(`prompts/base-prompt.md`)이 바뀌어도 깨지지 않는다.
 * 실제 파일의 내용을 묻는 것은 `test/platform/projects/base-prompt-loader.test.ts` 한 곳에 모았다.
 */
const SECTIONS: ReadonlyArray<readonly [name: string, body: string]> = [
  ["identity", "너는 sponge다.\n프로젝트 단위로 일한다."],
  ["language", "FIXTURE_LANGUAGE {{responseLanguage}}"],
  ["languageAfterTools", "FIXTURE_LANGUAGE_AFTER_TOOLS {{responseLanguage}}"],
  ["projectLine", "프로젝트: {{project}}"],
  [
    "workspace",
    "## 작업 공간\n\n<sponge_workspace>\n프로젝트 폴더: {{projectDir}}\nSTRUCTURE.md 최대 {{structureMaxRows}}행. todo.md · memory.md\n</sponge_workspace>",
  ],
  ["shared", "## 공용 구역\n\nFIXTURE_SHARED 공용 구역: {{sharedDir}}\n- 이 프로젝트의 공유 폴더: {{projectSharedDir}}"],
  ["guide", "## sponge 사용법\n\nFIXTURE_GUIDE 아래 목록에서 읽고 답한다.\n- 추측하지 않는다.\n- 설정은 직접 바꾸지 않는다."],
  ["attitude", "## 기본 태도\n\n- 확실하지 않으면 묻는다."],
  ["conversationOwner", "대화: {{channel}} — 소유자 본인과의 1:1 대화"],
  ["conversationOwnerGuide", "FIXTURE_OWNER_GUIDE 거절하기 전에 가이드를 읽는다."],
  ["conversationScheduled", "대화: 예약 실행 — 소유자가 미리 등록해 둔 지시다. 결과는 소유자에게만 간다"],
  ["conversationThirdParty", "대화: {{channel}} — 소유자가 아닌 사람이 함께 있는 대화"],
  ["conversationNoTables", "FIXTURE_NO_TABLES {{channel}} 은 표를 못 보인다."],
  ["today", "FIXTURE_TODAY {{date}} ({{weekday}})"],
  ["model", "FIXTURE_MODEL {{model}}"],
];

function fixtureText(options: { omit?: string; replace?: Record<string, string> } = {}): string {
  return [
    "머리말 — 첫 표지 앞은 읽지 않는다.",
    ...SECTIONS.filter(([name]) => name !== options.omit).map(
      ([name, body]) => `<!-- section: ${name} -->\n${options.replace?.[name] ?? body}\n`,
    ),
  ].join("\n");
}

function template(): BasePromptTemplate {
  const parsed = parseBasePrompt(fixtureText());
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}

const DAILY = { name: "daily", dir: "/Users/u/.sponge/projects/daily" };
const LIVE_OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const SCHEDULED: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
const THIRD_PARTY: SessionTrust = { reach: "third-party", trust: "third-party" };

describe("parseBasePrompt", () => {
  it("A1 구획이 모두 있으면 본문을 글자 그대로 돌려준다", () => {
    const parsed = parseBasePrompt(fixtureText());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const body = (name: string): string => SECTIONS.find(([section]) => section === name)![1];
    expect(parsed.value.identity).toBe(body("identity"));
    expect(parsed.value.projectLine).toBe(body("projectLine"));
    expect(parsed.value.workspace).toBe(body("workspace"));
    expect(parsed.value.attitude).toBe(body("attitude"));
    expect(parsed.value.conversation).toEqual({
      owner: body("conversationOwner"),
      ownerGuide: body("conversationOwnerGuide"),
      scheduled: body("conversationScheduled"),
      thirdParty: body("conversationThirdParty"),
      noTables: body("conversationNoTables"),
    });
  });

  it.each(["identity", "projectLine", "workspace", "attitude"])("A2 구획 %s이(가) 없으면 그 이름을 담아 실패한다", (name) => {
    const parsed = parseBasePrompt(fixtureText({ omit: name }));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toContain(name);
  });

  it.each(["conversationOwner", "conversationScheduled", "conversationThirdParty"])("A3 대화 줄 %s만 없어도 그 줄을 가리켜 실패한다", (name) => {
    const parsed = parseBasePrompt(fixtureText({ omit: name }));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toContain(name);
  });

  it.each([["빈 문자열", ""], ["공백·개행뿐", " \n\n\t\n"]])("A4 %s은 던지지 않고 실패로 돌린다", (_label, text) => {
    expect(parseBasePrompt(text).ok).toBe(false);
  });

  it("A5 표지만 있고 본문이 빈 구획은 실패다 — 빈 지시로 조용히 돌지 않는다", () => {
    const parsed = parseBasePrompt(fixtureText({ replace: { identity: "" } }));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toContain("identity");
  });

  it("A6 표지가 깨진 임의 텍스트에도 던지지 않고, 같은 입력이면 같은 결과다", () => {
    const broken = "<!-- section: identity\n본문\n<!-- section: -->\n<!-- section: identity -->\nx\n<!-- section: identity -->\ny";
    for (const text of [broken, fixtureText(), "<!-- section: 모르는 이름 -->\nx"]) {
      expect(() => parseBasePrompt(text)).not.toThrow();
      expect(parseBasePrompt(text)).toEqual(parseBasePrompt(text));
    }
    expect(parseBasePrompt(broken).ok).toBe(false);
  });

  it("A7 채울 수 없는 자리표시가 있으면 실패다 — 조립 결과에 남지 않게 여기서 막는다", () => {
    const unknown = parseBasePrompt(fixtureText({ replace: { "attitude": "## 기본 태도\n\n{{unknown}}" } }));
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.reason).toContain("{{unknown}}");
    // 아는 이름이라도 그 구획에서 채울 값이 없으면 같다 — stable 본문은 채널을 모른다.
    expect(parseBasePrompt(fixtureText({ replace: { identity: "지금은 {{channel}}이다." } })).ok).toBe(false);
    expect(parseBasePrompt(fixtureText({ replace: { "conversationScheduled": "대화: {{channel}}" } })).ok).toBe(false);
  });

  it("모르는 구획 이름·두 번 나온 구획·두 줄짜리 대화 줄은 실패다", () => {
    expect(parseBasePrompt(`${fixtureText()}\n<!-- section: 공용 구역 -->\nx`).ok).toBe(false);
    expect(parseBasePrompt(`${fixtureText()}\n<!-- section: identity -->\nx`).ok).toBe(false);
    expect(parseBasePrompt(fixtureText({ replace: { "conversationScheduled": "대화: 예약 실행\n둘째 줄" } })).ok).toBe(false);
  });
});

describe("renderBasePrompt", () => {
  const owner = () => renderBasePrompt(template(), { project: DAILY, reach: "owner-only" });

  it("B1 소유자 세션 — 정체성 → 프로젝트 줄 → 작업 공간 → 기본 태도 순서이고 폴더 경로가 작업 공간 안에 있다", () => {
    const text = owner();
    const positions = ["너는 sponge다.", "프로젝트: daily", "## 작업 공간", "<sponge_workspace>", "</sponge_workspace>", "## 기본 태도"].map(
      (needle) => text.indexOf(needle),
    );
    expect(positions.every((index) => index >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    const workspace = text.slice(text.indexOf("<sponge_workspace>"), text.indexOf("</sponge_workspace>"));
    expect(workspace).toContain(DAILY.dir);
  });

  it("B2 조립 흔적이 남지 않는다", () => {
    for (const trace of ["{{", "}}", "<!-- section"]) expect(owner()).not.toContain(trace);
  });

  it("B3 제3자에게 닿는 세션 — 작업 공간이 통째로 없고 정체성·프로젝트 줄·기본 태도는 있다", () => {
    const text = renderBasePrompt(template(), { project: DAILY, reach: "third-party" });
    for (const absent of [DAILY.dir, "<sponge_workspace>", "## 작업 공간", "memory", "todo.md", "STRUCTURE.md"]) {
      expect(text, absent).not.toContain(absent);
    }
    for (const present of ["너는 sponge다.", "프로젝트: daily", "## 기본 태도"]) expect(text, present).toContain(present);
  });

  it("B4 등록되지 않은 프로젝트 — 정체성·기본 태도뿐이다 (언어 줄은 세션 부분 끝에 붙는다 — T-1905)", () => {
    const text = renderBasePrompt(template(), { reach: "owner-only" });
    expect(text).toBe(`${template().identity}\n\n${template().attitude}`);
    expect(text.split("\n").some((line) => line.startsWith("프로젝트:"))).toBe(false);
    expect(text).not.toContain("## 작업 공간");
  });

  it("B5 프로젝트가 없으면 reach와 무관하게 글자까지 같다", () => {
    expect(renderBasePrompt(template(), { reach: "third-party" })).toBe(renderBasePrompt(template(), { reach: "owner-only" }));
  });

  it("B6 같은 프로젝트·같은 reach면 언제나 같은 문자열이다 (캐시) — 인자에 채널·세션·시각이 없다", () => {
    expect(owner()).toBe(owner());
    const params: Parameters<typeof renderBasePrompt>[1] = { project: DAILY, reach: "owner-only" };
    // No locale either: the language line is placed per session, so the body is the same in every language (T-1905).
    expect(Object.keys(params).sort()).toEqual(["project", "reach"]);
  });

  it("B7 상한 숫자는 파일 계약의 값이 자리표시 자리에 들어간다", () => {
    expect(owner()).toContain(`최대 ${String(STRUCTURE_MAX_ROWS_PER_TABLE)}행`);
  });

  it("B8 이름·경로는 글자 그대로 들어간다 — 치환 특수문자와 공백이 풀리지 않는다", () => {
    const project = { name: "a$&b", dir: "/Users/홍 길동/$1/.sponge/projects/a" };
    const text = renderBasePrompt(template(), { project, reach: "owner-only" });
    expect(text).toContain(`프로젝트: ${project.name}`);
    expect(text).toContain(`프로젝트 폴더: ${project.dir}`);
    expect(text).not.toContain("{{");
  });
});

/**
 * 구획 "guide"과 가이드 목차 — 목차가 있을 때, 등록된 프로젝트의 소유자 세션에만 들어간다.
 * 케이스 번호는 run `20261011_guide-toc-read-path`의 합격선(B1~B13)이다. 위 describe의 B1~B9와는 다른 번호다.
 */
describe("renderBasePrompt — sponge 사용법과 가이드 목차", () => {
  const TOC = [
    "<sponge_guide>",
    "  <usage>문서 목록</usage>",
    "  <doc>",
    "    <title>게이트웨이</title>",
    "    <description>켜고 끄기</description>",
    "    <location>/opt/sponge/docs/03-gateway.md</location>",
    "  </doc>",
    "</sponge_guide>",
  ].join("\n");
  const GUIDE_PATH = "/opt/sponge/docs";
  const count = (text: string, needle: string): number => text.split(needle).length - 1;
  const render = (params: Parameters<typeof renderBasePrompt>[1]): string => renderBasePrompt(template(), params);
  const ABSENT = ["## sponge 사용법", "<sponge_guide>", "아래 목록에서", "FIXTURE_GUIDE", GUIDE_PATH];

  it("사용법 B1 소유자 세션 + 목차 — 헤딩 1회, 고정 문장, 목차가 글자 그대로. 작업 공간 뒤·기본 태도 앞", () => {
    const text = render({ project: DAILY, reach: "owner-only", guideToc: TOC });
    expect(count(text, "## sponge 사용법")).toBe(1);
    expect(text).toContain(`${template().guide}\n${TOC}`);
    const positions = ["</sponge_workspace>", "## sponge 사용법", "FIXTURE_GUIDE", "- 추측하지 않는다.", "- 설정은 직접 바꾸지 않는다.", "<sponge_guide>", "</sponge_guide>", "## 기본 태도"].map(
      (needle) => text.indexOf(needle),
    );
    expect(positions.every((index) => index >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("사용법 B2 목차를 주지 않으면 구획도 없다 — 결과가 목차 인자가 없던 때와 같다", () => {
    const without = render({ project: DAILY, reach: "owner-only" });
    for (const absent of ABSENT) expect(without, absent).not.toContain(absent);
    expect(render({ project: DAILY, reach: "owner-only", guideToc: undefined })).toBe(without);
    const t = template();
    expect(without).toBe(
      [t.identity, "프로젝트: daily", without.slice(without.indexOf("## 작업 공간"), without.indexOf("</sponge_workspace>") + "</sponge_workspace>".length), t.attitude].join("\n\n"),
    );
  });

  it("사용법 B3 제3자에게 닿는 세션 — 목차를 줘도 헤딩·블록·경로가 없다", () => {
    const text = render({ project: DAILY, reach: "third-party", guideToc: TOC });
    for (const absent of ABSENT) expect(text, absent).not.toContain(absent);
    expect(text).toBe(render({ project: DAILY, reach: "third-party" }));
  });

  it("사용법 B4 등록되지 않은 프로젝트 — 목차를 줘도 없고, 두 reach의 결과가 같다", () => {
    const owner = render({ reach: "owner-only", guideToc: TOC });
    const thirdParty = render({ reach: "third-party", guideToc: TOC });
    for (const absent of ABSENT) expect(owner, absent).not.toContain(absent);
    expect(thirdParty).toBe(owner);
    expect(owner).toBe(render({ reach: "owner-only" }));
  });

  it("사용법 B5 빈 목차 — 고정 문장만 나가지 않는다", () => {
    expect(render({ project: DAILY, reach: "owner-only", guideToc: "" })).toBe(render({ project: DAILY, reach: "owner-only" }));
  });

  it("사용법 B8 같은 project·reach·guideToc면 글자까지 같다", () => {
    const params = { locale: "ko", project: DAILY, reach: "owner-only", guideToc: TOC } as const;
    expect(render(params)).toBe(render(params));
  });

  it("사용법 B13 구획 \"sponge 사용법\"만 빠진 글은 그 이름을 대며 실패하고, 있으면 본문이 글자 그대로다", () => {
    const missing = parseBasePrompt(fixtureText({ omit: "guide" }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toContain("guide");
    const parsed = parseBasePrompt(fixtureText());
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.guide).toBe(SECTIONS.find(([name]) => name === "guide")![1]);
  });

  describe("사용법 B12 공용 고정 템플릿(test/helpers)의 구획 본문이 새지 않는다", () => {
    const fixture = basePromptFixture();
    const MARK = "FIXTURE_GUIDE";

    it("ⓐ 목차 없이 — 등록·미등록 × 두 reach 어디에도 없다", () => {
      for (const project of [DAILY, undefined]) {
        for (const reach of ["owner-only", "third-party"] as const) {
          expect(renderBasePrompt(fixture, { project, reach }), `${String(project?.name)} ${reach}`).not.toContain(MARK);
        }
      }
    });

    it("ⓑ 목차를 줘도 — 제3자·미등록에는 없다", () => {
      expect(renderBasePrompt(fixture, { project: DAILY, reach: "third-party", guideToc: TOC })).not.toContain(MARK);
      expect(renderBasePrompt(fixture, { reach: "owner-only", guideToc: TOC })).not.toContain(MARK);
    });

    it("ⓒ 목차를 준 등록된 소유자 세션에는 정확히 1회, 목차 블록보다 앞이다", () => {
      const text = renderBasePrompt(fixture, { project: DAILY, reach: "owner-only", guideToc: TOC });
      expect(count(text, MARK)).toBe(1);
      expect(text.indexOf(MARK)).toBeLessThan(text.indexOf("<sponge_guide>"));
    });
  });
});

describe("renderConversationLine", () => {
  const line = (channelType: "cli" | "telegram" | undefined, trust: SessionTrust): string =>
    renderConversationLine(template(), {
      channelLabel: conversationChannelLabel(channelType, () => "Telegram"),
      drawsTables: true,
      ownerCommands: [],
      trust,
    });

  it("C0 로컬 경로(cli·값 없음)는 기술자를 묻지 않고 CLI, 원격 채널은 기술자 라벨을 그대로 쓴다", () => {
    const asked: string[] = [];
    const labelOf = (channelType: "telegram"): string => {
      asked.push(channelType);
      return "Remote";
    };
    for (const channel of ["cli", undefined] as const) {
      expect(conversationChannelLabel(channel, labelOf)).toBe(LOCAL_CONVERSATION_LABEL);
    }
    expect(asked).toEqual([]);
    expect(conversationChannelLabel("telegram", labelOf)).toBe("Remote");
    expect(asked).toEqual(["telegram"]);
  });

  it("C1 CLI, 소유자 1:1 — 채널 값 없음도 CLI로 읽는다", () => {
    for (const channel of ["cli", undefined] as const) {
      expect(line(channel, LIVE_OWNER)).toBe("대화: CLI — 소유자 본인과의 1:1 대화");
    }
  });

  it("C2 Telegram, 소유자 1:1", () => {
    expect(line("telegram", LIVE_OWNER)).toBe("대화: Telegram — 소유자 본인과의 1:1 대화");
  });

  it("C3 예약 실행", () => {
    expect(line("cli", SCHEDULED)).toBe("대화: 예약 실행 — 소유자가 미리 등록해 둔 지시다. 결과는 소유자에게만 간다");
  });

  describe("예약 셸 네트워크 안내 없음 (T-1178)", () => {
    const BARE = "대화: 예약 실행 — 소유자가 미리 등록해 둔 지시다. 결과는 소유자에게만 간다";

    it("PM-25 P1 예약 대화 줄은 예약 줄 하나뿐이다 — 네트워크 문장이 붙지 않는다", () => {
      const out = renderConversationLine(template(), { channelLabel: "CLI", drawsTables: true, ownerCommands: [], trust: SCHEDULED });
      expect(out).toBe(BARE);
      expect(out).not.toContain("\n");
    });

    it("P2 거둔 구획 conversationScheduledNoNetwork 가 남은 템플릿은 모르는 구획으로 거부한다", () => {
      const stale = `${fixtureText()}\n<!-- section: conversationScheduledNoNetwork -->\n네트워크가 없다\n`;
      const parsed = parseBasePrompt(stale);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.reason).toContain("conversationScheduledNoNetwork");
    });
  });

  describe("소유자 줄 뒤의 가이드 문장 — 가이드가 실린 세션에만 (T-1901)", () => {
    const GUIDE = "FIXTURE_OWNER_GUIDE 거절하기 전에 가이드를 읽는다.";
    const render = (trust: SessionTrust, guideOffered?: boolean): string =>
      renderConversationLine(template(), {
        channelLabel: "CLI",
        drawsTables: true,
        ownerCommands: [],
        trust,
        ...(guideOffered === undefined ? {} : { guideOffered }),
      });

    it("G1 소유자 1:1 + guideOffered — 소유자 줄 뒤에 공백 하나로 한 번 붙는다", () => {
      const out = render(LIVE_OWNER, true);
      expect(out).toBe(`대화: CLI — 소유자 본인과의 1:1 대화 ${GUIDE}`);
      expect(out.split(GUIDE).length - 1).toBe(1);
    });

    it("G2 소유자 1:1 + guideOffered 거짓·생략 — 지금의 소유자 줄과 글자까지 같다", () => {
      expect(render(LIVE_OWNER, false)).toBe("대화: CLI — 소유자 본인과의 1:1 대화");
      expect(render(LIVE_OWNER)).toBe("대화: CLI — 소유자 본인과의 1:1 대화");
    });

    it("G3 예약·제3자 줄은 guideOffered 가 참이어도 거짓일 때와 글자까지 같다", () => {
      for (const trust of [SCHEDULED, THIRD_PARTY]) {
        expect(render(trust, true)).toBe(render(trust, false));
        expect(render(trust, true)).not.toContain(GUIDE);
      }
    });

    it("G4 구획 conversationOwnerGuide 가 없으면 그 이름을 담아 실패한다", () => {
      const missing = parseBasePrompt(fixtureText({ omit: "conversationOwnerGuide" }));
      expect(missing.ok).toBe(false);
      if (!missing.ok) expect(missing.reason).toContain("conversationOwnerGuide");
    });

    it("G5 offersGuide 는 등록 프로젝트·owner-only·목차가 모두 있을 때만 참이고, renderBasePrompt 가 사용법 구획을 싣는 조건과 같다", () => {
      const TOC = "<sponge_guide>FIXTURE_TOC</sponge_guide>";
      for (const project of [DAILY, undefined]) {
        for (const reach of ["owner-only", "third-party"] as const) {
          for (const guideToc of [TOC, undefined, ""]) {
            const offered = offersGuide({ project, reach, guideToc });
            expect(offered).toBe(project !== undefined && reach === "owner-only" && guideToc === TOC);
            const text = renderBasePrompt(template(), { project, reach, guideToc });
            expect(text.includes("FIXTURE_GUIDE"), `${String(project?.name)} ${reach} ${String(guideToc)}`).toBe(offered);
          }
        }
      }
    });
  });

  it("C4 제3자에게 닿는 세션", () => {
    expect(line("telegram", THIRD_PARTY)).toBe("대화: Telegram — 소유자가 아닌 사람이 함께 있는 대화");
  });

  it("C5 예약 실행은 채널을 말하지 않는다", () => {
    expect(line("cli", SCHEDULED)).toBe(line("telegram", SCHEDULED));
  });

  it("출력이 제3자에게 닿으면 입력 신뢰가 무엇이든 제3자 줄이 먼저 이긴다", () => {
    expect(line("telegram", { reach: "third-party", trust: "deferred-owner" })).toBe(line("telegram", THIRD_PARTY));
    expect(line("telegram", { reach: "third-party", trust: "live-owner" })).toBe(line("telegram", THIRD_PARTY));
  });

  it("C6·C7 한 줄이고 `대화: `로 시작하며 자리표시가 남지 않고, 같은 입력이면 같다", () => {
    const cases = [
      ["cli", LIVE_OWNER],
      ["telegram", LIVE_OWNER],
      ["cli", SCHEDULED],
      ["telegram", THIRD_PARTY],
    ] as const;
    for (const [channel, trust] of cases) {
      const text = line(channel, trust);
      expect(text.startsWith("대화: ")).toBe(true);
      expect(text).not.toContain("\n");
      expect(text).not.toContain("{{");
      expect(line(channel, trust)).toBe(text);
    }
  });
});

/**
 * 구획 "shared"(공용 구역)와 `<shared_projects>` 블록 — 작업 공간과 같은 세션에만 들어간다(명세 PM-10·PM-18).
 * 케이스 번호는 run `20261013_agent-harness-5-shared-zone`의 합격선이다.
 */
describe("renderBasePrompt — 공용 구역 (PM-18·PM-19)", () => {
  const SHARED_DIR = "/Users/u/.sponge/shared";
  const OWN = `${SHARED_DIR}/daily`;
  const BLOCK = [
    "<shared_projects>",
    "  <usage>다른 프로젝트 목록</usage>",
    "  <project>",
    "    <name>news</name>",
    `    <location>${SHARED_DIR}/news</location>`,
    "  </project>",
    "</shared_projects>",
  ].join("\n");
  const SHARED = { dir: SHARED_DIR, projectDir: OWN, projectsBlock: BLOCK };
  const render = (params: Parameters<typeof renderBasePrompt>[1]): string => renderBasePrompt(template(), params);
  const ABSENT = ["## 공용 구역", "FIXTURE_SHARED", "<shared_projects", SHARED_DIR, "news"];
  const count = (text: string, needle: string): number => text.split(needle).length - 1;

  it("PM-18 C-61 소유자 세션 — 구획이 1회 들어가고 두 경로가 채워지며 블록이 바로 아래에 붙는다. 작업 공간 뒤·기본 태도 앞", () => {
    const text = render({ project: DAILY, reach: "owner-only", shared: SHARED });
    expect(count(text, "## 공용 구역")).toBe(1);
    expect(text).toContain(`공용 구역: ${SHARED_DIR}\n- 이 프로젝트의 공유 폴더: ${OWN}\n${BLOCK}`);
    expect(text).not.toContain("{{");
    const positions = ["</sponge_workspace>", "## 공용 구역", "FIXTURE_SHARED", "<shared_projects>", "</shared_projects>", "## 기본 태도"].map(
      (needle) => text.indexOf(needle),
    );
    expect(positions.every((index) => index >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("C-61 가이드 목차도 함께 주면 공용 구역이 사용법보다 앞이다", () => {
    const text = render({ project: DAILY, reach: "owner-only", shared: SHARED, guideToc: "<sponge_guide>\n</sponge_guide>" });
    expect(text.indexOf("</shared_projects>")).toBeLessThan(text.indexOf("## sponge 사용법"));
    expect(text.indexOf("</sponge_guide>")).toBeLessThan(text.indexOf("## 기본 태도"));
  });

  it("C-61 블록이 없거나 비어도 구획의 고정 문장은 남는다 — 자기 공유 폴더를 말하는 문장이기 때문이다", () => {
    for (const projectsBlock of [undefined, ""]) {
      const text = render({ project: DAILY, reach: "owner-only", shared: { dir: SHARED_DIR, projectDir: OWN, projectsBlock } });
      expect(count(text, "## 공용 구역")).toBe(1);
      expect(text).toContain(OWN);
      expect(text).not.toContain("<shared_projects");
    }
  });

  it("PM-10 PM-18 C-61 제3자에게 닿는 세션 — 값을 줘도 구획·블록·경로·다른 프로젝트 이름이 없다 (R-15)", () => {
    const text = render({ project: DAILY, reach: "third-party", shared: SHARED });
    for (const absent of ABSENT) expect(text, absent).not.toContain(absent);
    expect(text).toBe(render({ project: DAILY, reach: "third-party" }));
  });

  it("C-63 등록되지 않은 프로젝트 — 값을 줘도 없고 두 reach의 결과가 같다", () => {
    const owner = render({ reach: "owner-only", shared: SHARED });
    for (const absent of ABSENT) expect(owner, absent).not.toContain(absent);
    expect(render({ reach: "third-party", shared: SHARED })).toBe(owner);
    expect(owner).toBe(render({ reach: "owner-only" }));
  });

  it("C-61 값을 주지 않으면 결과가 구획이 없던 때와 같다", () => {
    const without = render({ project: DAILY, reach: "owner-only" });
    for (const absent of ABSENT) expect(without, absent).not.toContain(absent);
    expect(render({ project: DAILY, reach: "owner-only", shared: undefined })).toBe(without);
  });

  it("C-61 같은 입력이면 글자까지 같다 (캐시) — 경로의 치환 특수문자도 풀리지 않는다", () => {
    const params = { locale: "ko", project: DAILY, reach: "owner-only", shared: SHARED } as const;
    expect(render(params)).toBe(render(params));
    const odd = render({ ...params, shared: { dir: "/Users/홍 길동/$1/shared", projectDir: "/Users/홍 길동/$&/shared/daily" } });
    expect(odd).toContain("공용 구역: /Users/홍 길동/$1/shared");
    expect(odd).toContain("이 프로젝트의 공유 폴더: /Users/홍 길동/$&/shared/daily");
  });

  it("구획 \"shared\"만 빠진 글은 그 이름을 대며 실패하고, 이 구획이 채울 수 없는 자리표시는 실패다", () => {
    const missing = parseBasePrompt(fixtureText({ omit: "shared" }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toContain("shared");
    expect(parseBasePrompt(fixtureText({ replace: { shared: "## 공용 구역\n{{projectDir}}" } })).ok).toBe(false);
    expect(parseBasePrompt(fixtureText({ replace: { workspace: "{{sharedDir}}" } })).ok).toBe(false);
  });
});

describe("도구 이름 자리표시 (T-1189)", () => {
  const withTool = (body: string) =>
    parseBasePrompt(fixtureText({ replace: { conversationScheduled: body } }));

  it("K4 절 본문의 {{tool:web_fetch}} 는 통과하고, 조립 결과에 원문 그대로 남는다 — 채우기는 session-executor 몫", () => {
    const parsed = withTool("네트워크가 없다 — {{tool:web_fetch}} 로 읽는다");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const line = renderConversationLine(parsed.value, { channelLabel: "CLI", drawsTables: true, ownerCommands: [], trust: SCHEDULED });
    expect(line).toContain("{{tool:web_fetch}} 로 읽는다");
  });

  it("K4 값을 채우는 절 안에서도 도구 자리표시는 건드리지 않는다", () => {
    const parsed = parseBasePrompt(
      fixtureText({ replace: { conversationOwner: "대화: {{channel}} — {{tool:skill_view}} 를 쓴다" } }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(renderConversationLine(parsed.value, { channelLabel: "CLI", drawsTables: true, ownerCommands: [], trust: LIVE_OWNER })).toBe(
      "대화: CLI — {{tool:skill_view}} 를 쓴다",
    );
  });

  it.each(["{{tool:}}", "{{tool:Web-Fetch}}", "{{tool:web fetch}}"])("K5 깨진 도구 자리표시 %s 는 거부한다", (bad) => {
    const parsed = withTool(`네트워크가 없다 — ${bad}`);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.reason).toContain(bad);
  });

  it("K6 절이 채울 수 없는 일반 자리표시는 지금처럼 거부한다 (회귀)", () => {
    const parsed = withTool("네트워크가 없다 — {{unknownVar}}");
    expect(parsed.ok).toBe(false);
  });
});

describe("소유자 대화 줄의 채널별 명령 목록 (T-1403)", () => {
  const withOwnerCommands = (): BasePromptTemplate => {
    const parsed = parseBasePrompt(
      fixtureText({ replace: { conversationOwner: "대화: {{channel}} — 소유자 1:1. 명령: {{ownerCommands}}." } }),
    );
    if (!parsed.ok) throw new Error(parsed.reason);
    return parsed.value;
  };
  const BY_CHANNEL = [
    { label: "CLI", commands: [{ name: "help", description: "Show help" }, { name: "exit", description: "Quit" }] },
    { label: "Telegram", commands: [{ name: "project", description: "List, switch projects" }, { name: "stop", description: "Stop the run" }] },
  ];
  const render = (trust: SessionTrust, channelLabel = "Telegram"): string =>
    renderConversationLine(withOwnerCommands(), {
      channelLabel,
      drawsTables: true,
      ownerCommands: BY_CHANNEL,
      trust,
    });

  it("C1·C2 소유자 줄은 채널마다 `이름: /a (뜻), /b (뜻)` 를 `; ` 로 잇고, 이 대화의 채널을 맨 앞에 둔다 (T-1443)", () => {
    expect(render(LIVE_OWNER)).toBe(
      "대화: Telegram — 소유자 1:1. 명령: Telegram: /project (List, switch projects), /stop (Stop the run); CLI: /help (Show help), /exit (Quit).",
    );
    expect(render(LIVE_OWNER, "CLI")).toBe(
      "대화: CLI — 소유자 1:1. 명령: CLI: /help (Show help), /exit (Quit); Telegram: /project (List, switch projects), /stop (Stop the run).",
    );
  });

  it("P1·P2 형식이 있는 명령은 이름과 뜻 사이에 형식을 싣고, 소유자 줄에만 나온다 (T-2104)", () => {
    const byChannel = [{
      label: "CLI",
      commands: [
        { name: "project", args: "[list|use <name>]", description: "Projects" },
        { name: "stop", description: "Stop the run" },
      ],
    }];
    const line = (trust: SessionTrust) =>
      renderConversationLine(withOwnerCommands(), { channelLabel: "CLI", drawsTables: true, ownerCommands: byChannel, trust });
    expect(line(LIVE_OWNER)).toBe(
      "대화: CLI — 소유자 1:1. 명령: CLI: /project [list|use <name>] (Projects), /stop (Stop the run).",
    );
    for (const trust of [SCHEDULED, THIRD_PARTY]) expect(line(trust)).not.toContain("use <name>");
  });

  it("C4 목록에 없는 채널 라벨이면 고정 순서 그대로 — 같은 입력엔 같은 출력", () => {
    expect(render(LIVE_OWNER, "Other")).toBe(
      "대화: Other — 소유자 1:1. 명령: CLI: /help (Show help), /exit (Quit); Telegram: /project (List, switch projects), /stop (Stop the run).",
    );
    expect(render(LIVE_OWNER, "Other")).toBe(render(LIVE_OWNER, "Other"));
  });

  it("T7 예약 실행·제3자 줄에는 목록이 없다", () => {
    for (const trust of [SCHEDULED, THIRD_PARTY]) {
      const line = render(trust);
      expect(line).not.toContain("/project");
      expect(line).not.toContain("{{");
    }
  });

  it.each(["conversationThirdParty", "conversationScheduled", "attitude"])(
    "T8 소유자 줄 밖의 %s 에 {{ownerCommands}} 가 있으면 그 절 이름을 담아 실패한다",
    (section) => {
      const parsed = parseBasePrompt(fixtureText({ replace: { [section]: "목록 {{ownerCommands}}" } }));
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.reason).toContain(section);
    },
  );

  it("C3 채널별 목록은 로컬 경로를 라벨과 같은 이름(CLI)으로 먼저, 원격 채널은 서술자의 라벨·목록으로 만든다", () => {
    const help = { name: "help", description: "Show help" };
    const stop = { name: "stop", description: "Stop the run" };
    const list = ownerCommandsByChannel([help], [{ conversationLabel: "Remote", ownerCommands: [stop] }]);
    expect(list).toEqual([
      { label: LOCAL_CONVERSATION_LABEL, commands: [help] },
      { label: "Remote", commands: [stop] },
    ]);
    for (const channel of ["cli", undefined] as const) {
      expect(conversationChannelLabel(channel, () => "Remote")).toBe(list[0]?.label);
    }
    expect(conversationChannelLabel("telegram", () => "Remote")).toBe(list[1]?.label);
    expect(new Set(list.map((entry) => entry.label)).size).toBe(list.length);
  });
});

describe("표를 못 그리는 채널의 대화 줄 (T-2011)", () => {
  const OWNER = "대화: Telegram — 소유자 본인과의 1:1 대화";
  const THIRD = "대화: Telegram — 소유자가 아닌 사람이 함께 있는 대화";
  const NO_TABLES = "FIXTURE_NO_TABLES Telegram 은 표를 못 보인다.";
  const GUIDE = "FIXTURE_OWNER_GUIDE 거절하기 전에 가이드를 읽는다.";
  const render = (trust: SessionTrust, drawsTables: boolean, guideOffered: boolean): string =>
    renderConversationLine(template(), { channelLabel: "Telegram", drawsTables, ownerCommands: [], trust, guideOffered });

  it("T-2011 S7 로컬 경로(cli·값 없음)는 묻지 않고 표를 그린다고 보고, 원격 채널은 기술자의 값을 그대로 쓴다", () => {
    const asked: string[] = [];
    const answer = (value: boolean) => (channelType: "telegram"): boolean => {
      asked.push(channelType);
      return value;
    };
    for (const channel of ["cli", undefined] as const) expect(conversationDrawsTables(channel, answer(false))).toBe(true);
    expect(asked).toEqual([]);
    expect(conversationDrawsTables("telegram", answer(false))).toBe(false);
    expect(conversationDrawsTables("telegram", answer(true))).toBe(true);
    expect(asked).toEqual(["telegram", "telegram"]);
  });

  it.each([
    ["S8 표를 그린다", true, false, OWNER],
    ["S9 표를 못 그린다", false, false, `${OWNER} ${NO_TABLES}`],
    ["S9 표를 그린다 + 가이드", true, true, `${OWNER} ${GUIDE}`],
    ["S9 표를 못 그린다 + 가이드 — 가이드 문장이 끝이다", false, true, `${OWNER} ${NO_TABLES} ${GUIDE}`],
  ])("T-2011 %s — 소유자 줄", (_label, drawsTables, guideOffered, expected) => {
    expect(render(LIVE_OWNER, drawsTables, guideOffered)).toBe(expected);
  });

  it("T-2011 S8·S9 제3자 줄에는 표 문장만 붙고 가이드 문장은 없다", () => {
    expect(render(THIRD_PARTY, true, true)).toBe(THIRD);
    expect(render(THIRD_PARTY, false, true)).toBe(`${THIRD} ${NO_TABLES}`);
  });

  it("T-2011 S5 예약 실행 줄은 채널이 표를 그리든 말든 같다", () => {
    expect(render(SCHEDULED, false, true)).toBe(render(SCHEDULED, true, true));
    expect(render(SCHEDULED, false, true)).not.toContain("FIXTURE_NO_TABLES");
  });

  it("T-2011 S9-b 표 문장 구획이 없거나 두 줄이면 그 이름을 담아 실패한다", () => {
    for (const text of [
      fixtureText({ omit: "conversationNoTables" }),
      fixtureText({ replace: { conversationNoTables: "{{channel}} 첫 줄\n둘째 줄" } }),
    ]) {
      const parsed = parseBasePrompt(text);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.reason).toContain("conversationNoTables");
    }
  });
});

describe("오늘 날짜 줄 (T-2019)", () => {
  it("TD-01 today 구획이 없거나 모르는 자리표시가 있으면 그 이름을 담아 실패한다", () => {
    const missing = parseBasePrompt(fixtureText({ omit: "today" }));
    const unknown = parseBasePrompt(fixtureText({ replace: { today: "{{date}} {{nope}}" } }));
    expect(missing.ok).toBe(false);
    expect(unknown.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toContain("today");
    if (!unknown.ok) expect(unknown.reason).toContain("nope");
  });

  it.each([
    ["실제 결함의 순간, 서울", "2026-12-13T22:19:00Z", "Asia/Seoul", "2026-12-14", "Monday"],
    ["같은 순간, 뉴욕", "2026-12-13T22:19:00Z", "America/New_York", "2026-12-13", "Sunday"],
    ["서울 자정 직전", "2026-12-13T14:59:59.999Z", "Asia/Seoul", "2026-12-13", "Sunday"],
    ["서울 자정", "2026-12-13T15:00:00.000Z", "Asia/Seoul", "2026-12-14", "Monday"],
    ["해가 바뀌는 자정", "2026-12-31T15:00:00Z", "Asia/Seoul", "2027-01-01", "Friday"],
  ])("TD-03 %s — 그 시간대의 날짜와 요일을 쓴다", (_label, iso, timeZone, date, weekday) => {
    expect(renderTodayLine(template(), { atMs: Date.parse(iso), timeZone })).toBe(`FIXTURE_TODAY ${date} (${weekday})`);
  });
});

describe("모델 이름 줄 (T-2402)", () => {
  it.each([
    ["구획이 없다", { omit: "model" }, "model"],
    ["모르는 자리표시가 있다", { replace: { model: "{{model}} {{nope}}" } }, "nope"],
    ["두 줄이다", { replace: { model: "a {{model}}\nb" } }, "model"],
  ])("AM-01 model 구획 — %s: 그 이름을 담아 실패한다", (_label, options, named) => {
    const parsed = parseBasePrompt(fixtureText(options));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toContain(named);
  });

  it.each(["claude-haiku-4-5", "openrouter:vendor/name", "a$&b$1$$"])("AM-03 받은 이름 %s 을 글자 그대로 한 번 싣는다", (model) => {
    expect(renderModelLine(template(), model)).toBe(`FIXTURE_MODEL ${model}`);
  });
});

describe("T-1838 신뢰 능력 칸 — 대화 줄 동등성", () => {
  const OWNER = "대화: Telegram — 소유자 본인과의 1:1 대화";
  const SCHEDULED_LINE = "대화: 예약 실행 — 소유자가 미리 등록해 둔 지시다. 결과는 소유자에게만 간다";
  const THIRD = "대화: Telegram — 소유자가 아닌 사람이 함께 있는 대화";
  const EXPECTED = {
    "live-owner": { "owner-only": OWNER, "third-party": THIRD },
    "deferred-owner": { "owner-only": SCHEDULED_LINE, "third-party": THIRD },
    "third-party": { "owner-only": OWNER, "third-party": THIRD },
  } as const;

  for (const trust of ["live-owner", "deferred-owner", "third-party"] as const) {
    for (const reach of ["owner-only", "third-party"] as const) {
      it(`T-1838 EQ-4 ${trust} · reach ${reach}`, () => {
        const out = renderConversationLine(template(), {
          channelLabel: conversationChannelLabel("telegram", () => "Telegram"),
          drawsTables: true,
          ownerCommands: [],
          trust: { reach, trust },
        });
        expect(out).toBe(EXPECTED[trust][reach]);
      });
    }
  }
});
