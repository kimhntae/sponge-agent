/**
 * 소유자 명령 4개의 인자 문법 한 벌 — TG·CLI·서비스가 같은 함수로 푼다 (명령 통합 D4).
 */
import { describe, expect, it } from "vitest";
import {
  parseBrowserCommand,
  parseBypassCommand,
  parseGrantsCommand,
  parseOwnerCommand,
  parseProjectCommand,
  parseSkillsCommand,
  splitSlashCommand,
  textAfterName,
} from "../../../src/core/commands/owner-command-parse.js";

describe("splitSlashCommand", () => {
  it("`@bot` 접미는 접미 없는 입력과 같은 결과다", () => {
    expect(splitSlashCommand("/bypass@spongebot on")).toEqual(splitSlashCommand("/bypass on"));
    expect(splitSlashCommand("/project@spongebot use a")).toEqual({ name: "project", args: "use a" });
    expect(splitSlashCommand("/grants@spongebot")).toEqual({ name: "grants", args: "" });
  });

  it("다른 이름이 붙은 명령은 그 명령이 아니다", () => {
    expect(splitSlashCommand("/grantsfoo")).toEqual({ name: "grantsfoo", args: "" });
    expect(splitSlashCommand("hello /grants")).toBeUndefined();
  });
});

describe("parseGrantsCommand", () => {
  it("빈 인자는 목록, revoke <n> 은 철회", () => {
    expect(parseGrantsCommand("")).toEqual({ ok: true, value: { kind: "list" } });
    expect(parseGrantsCommand(" revoke  2 ")).toEqual({ ok: true, value: { kind: "revoke", n: 2 } });
  });

  it.each(["revoke", "revoke 0", "revoke 1.5", "revoke x", "frob", "revoke 1 2"])("잘못된 인자 %j 는 사용법", (args) => {
    expect(parseGrantsCommand(args)).toEqual({ ok: false });
  });
});

describe("parseBypassCommand", () => {
  it("빈 인자는 상태, on·off 는 설정", () => {
    expect(parseBypassCommand("")).toEqual({ ok: true, value: { kind: "get" } });
    expect(parseBypassCommand("on")).toEqual({ ok: true, value: { kind: "set", on: true } });
    expect(parseBypassCommand(" off ")).toEqual({ ok: true, value: { kind: "set", on: false } });
  });

  it.each(["maybe", "ON", "on off"])("잘못된 인자 %j 는 사용법", (args) => {
    expect(parseBypassCommand(args)).toEqual({ ok: false });
  });
});

describe("parseProjectCommand", () => {
  it("빈 인자는 고르기, list 는 목록, use·new·delete 는 이름을 받는다 (T-334)", () => {
    expect(parseProjectCommand("")).toEqual({ ok: true, value: { kind: "pick" } });
    expect(parseProjectCommand("list")).toEqual({ ok: true, value: { kind: "list" } });
    expect(parseProjectCommand("use a")).toEqual({ ok: true, value: { kind: "use", name: "a" } });
    expect(parseProjectCommand("new b")).toEqual({ ok: true, value: { kind: "new", name: "b" } });
    expect(parseProjectCommand("delete c")).toEqual({ ok: true, value: { kind: "delete", name: "c" } });
  });

  it.each(["frob", "use", "new", "use a b", "delete a b", "list x"])("잘못된 인자 %j 는 사용법 (P5·P7)", (args) => {
    expect(parseProjectCommand(args)).toEqual({ ok: false });
  });

  it("P2 new 의 이름 뒤 말은 따옴표 없이 설명이 된다 (T-162)", () => {
    expect(parseProjectCommand("new crawl 웹 크롤링 스크립트와 결과 정리")).toEqual({
      ok: true,
      value: { kind: "new", name: "crawl", description: "웹 크롤링 스크립트와 결과 정리" },
    });
  });

  it("P3 설명의 안쪽 공백은 그대로, 양끝만 자른다", () => {
    expect(parseProjectCommand("new crawl   웹  크롤링   ")).toEqual({
      ok: true,
      value: { kind: "new", name: "crawl", description: "웹  크롤링" },
    });
  });

  it("P1·P4 설명이 없거나 공백뿐이면 description 을 싣지 않는다", () => {
    expect(parseProjectCommand("new crawl")).toEqual({ ok: true, value: { kind: "new", name: "crawl" } });
    expect(parseProjectCommand("new crawl    ")).toEqual({ ok: true, value: { kind: "new", name: "crawl" } });
  });

  it("P6 이름 검증은 그대로 받는 쪽 몫 — 설명이 있어도 이름은 첫 단어", () => {
    expect(parseProjectCommand("new Bad! 설명")).toEqual({ ok: true, value: { kind: "new", name: "Bad!", description: "설명" } });
  });
});

describe("textAfterName — `new <이름>` 뒤의 글 (T-2321)", () => {
  it("N1 양끝만 자르고, 글이 없으면 빈 문자열이다", () => {
    expect(textAfterName("new crawl   웹  크롤링   ")).toBe("웹  크롤링");
    expect(textAfterName("new crawl 첫 줄\n둘째 줄")).toBe("첫 줄\n둘째 줄");
    expect(textAfterName("new crawl")).toBe("");
    expect(textAfterName("new crawl  \t ")).toBe("");
  });
});

describe("parseSkillsCommand (T-067)", () => {
  it("T-2244 P1 on·off 는 원하는 상태와 이름 하나로 읽는다", () => {
    expect(parseSkillsCommand("on weather")).toEqual({ ok: true, value: { kind: "switch", name: "weather", enabled: true } });
    expect(parseSkillsCommand("off web-access")).toEqual({ ok: true, value: { kind: "switch", name: "web-access", enabled: false } });
  });

  it.each(["on", "off", "on a b", "off a --user", "on --user a", "toggle a"])("T-2244 P2 %j 는 사용법", (args) => {
    expect(parseSkillsCommand(args)).toEqual({ ok: false });
  });

  it("SKC-09 빈 인자·list 는 목록, show·approve 는 이름 하나를 받는다", () => {
    expect(parseSkillsCommand("")).toEqual({ ok: true, value: { kind: "list" } });
    expect(parseSkillsCommand("list")).toEqual({ ok: true, value: { kind: "list" } });
    expect(parseSkillsCommand("show a")).toEqual({ ok: true, value: { kind: "show", name: "a" } });
    expect(parseSkillsCommand("approve samsung-news-update")).toEqual({
      ok: true,
      value: { kind: "approve", name: "samsung-news-update" },
    });
  });

  it.each(["approve --user x", "approve x --user", "delete x", "trash", "restore x", "new x", "approve", "show", "approve a b", "list x"])(
    "SKC-10 채널이 받지 않는 인자 %j 는 사용법 (조용히 좁혀 실행하지 않는다)",
    (args) => {
      expect(parseSkillsCommand(args)).toEqual({ ok: false });
    },
  );
});

describe("parseOwnerCommand (T-121) — 기존 parse 함수를 감쌀 뿐 문법은 같다", () => {
  it("P-1~P-4 성공한 표본은 각 명령 이름을 단 요청이다", () => {
    expect(parseOwnerCommand("grants", "revoke 3")).toEqual({ ok: true, value: { name: "grants", command: { kind: "revoke", n: 3 } } });
    expect(parseOwnerCommand("bypass", "on")).toEqual({ ok: true, value: { name: "bypass", command: { kind: "set", on: true } } });
    expect(parseOwnerCommand("project", "use a")).toEqual({ ok: true, value: { name: "project", command: { kind: "use", name: "a" } } });
    expect(parseOwnerCommand("structure", "")).toEqual({ ok: true, value: { name: "structure", command: { kind: "show" } } });
    expect(parseOwnerCommand("grants", "revoke x")).toEqual({ ok: false });
  });
});

describe("parseProjectCommand — 보기·전환·삭제 분리 (T-334 §5 P1~P7)", () => {
  it.each<[string, string, unknown]>([
    ["P1", "", { kind: "pick" }],
    ["P2", "list", { kind: "list" }],
    ["P3", "delete", { kind: "delete" }],
    ["P4", "delete foo", { kind: "delete", name: "foo" }],
  ])("%s /project %j", (_id, args, value) => {
    expect(parseProjectCommand(args)).toEqual({ ok: true, value });
  });

  it("T-2058 P-4 친 글자는 확인이 될 수 없다 — 파서의 어느 결과에도 confirmed 가 없다", () => {
    for (const args of ["delete a", "delete a confirmed", "delete a --confirmed", "delete a confirmed:true"]) {
      expect(JSON.stringify(parseProjectCommand(args)), args).not.toContain('"confirmed":');
    }
  });

  it("P3 이름 없는 delete 에는 name 키가 없다", () => {
    const parsed = parseProjectCommand("delete");
    expect(parsed.ok && "name" in parsed.value).toBe(false);
  });

  it.each([
    ["P5", "list x"],
    ["P6", "delete a b"],
    ["P5", "pick"],
  ])("%s /project %s 는 파싱 실패(사용법)", (_id, args) => {
    expect(parseProjectCommand(args)).toEqual({ ok: false });
    expect(parseOwnerCommand("project", args)).toEqual({ ok: false });
  });

  it("P7 use·new 는 그대로 (회귀)", () => {
    expect(parseProjectCommand("use foo")).toEqual({ ok: true, value: { kind: "use", name: "foo" } });
    expect(parseProjectCommand("new foo")).toEqual({ ok: true, value: { kind: "new", name: "foo" } });
    expect(parseProjectCommand("new foo 설명")).toEqual({ ok: true, value: { kind: "new", name: "foo", description: "설명" } });
  });
});

describe("parseBrowserCommand — /browser login·clear (T-1471)", () => {
  it("login 은 주소 하나를 그대로 받는다", () => {
    expect(parseBrowserCommand("login https://nid.naver.com/")).toEqual({ ok: true, value: { kind: "login", url: "https://nid.naver.com/" } });
    expect(parseOwnerCommand("browser", "login https://a.com")).toEqual({
      ok: true,
      value: { name: "browser", command: { kind: "login", url: "https://a.com" } },
    });
  });

  it("H-01 history 는 인자 없이 받고, 개수 인자는 문법 오류 (T-1501 D7)", () => {
    expect(parseBrowserCommand("history")).toEqual({ ok: true, value: { kind: "history" } });
    expect(parseOwnerCommand("browser", " history ")).toEqual({ ok: true, value: { name: "browser", command: { kind: "history" } } });
    expect(parseBrowserCommand("history 100")).toEqual({ ok: false });
  });

  it("clear 는 인자 없이 받는다", () => {
    expect(parseBrowserCommand("clear")).toEqual({ ok: true, value: { kind: "clear" } });
    expect(parseOwnerCommand("browser", " clear ")).toEqual({ ok: true, value: { name: "browser", command: { kind: "clear" } } });
  });

  it.each([
    ["인자 없음", ""],
    ["모르는 하위 명령", "open https://a.com"],
    ["주소 없는 login", "login"],
    ["주소 둘", "login https://a.com https://b.com"],
    ["인자 있는 clear", "clear x"],
  ])("%s 는 파싱 실패(사용법)", (_name, args) => {
    expect(parseBrowserCommand(args)).toEqual({ ok: false });
    expect(parseOwnerCommand("browser", args)).toEqual({ ok: false });
  });
});
