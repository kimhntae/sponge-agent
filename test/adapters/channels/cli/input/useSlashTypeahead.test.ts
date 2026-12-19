import { describe, it, expect } from "vitest";
import {
  isTypeaheadActive,
  matchCommands,
  acceptCommand,
  applyAccept,
  findActiveToken,
  matchSuggestions,
  resolveEnterAt,
  enterAction,
  resolveEnter,
  MAX_SUGGESTIONS,
  argsHintFor,
  commandHintText,
} from "../../../../../src/adapters/channels/cli/input/useSlashTypeahead.js";
import type { CommandDescriptor } from "../../../../../src/adapters/channels/cli/slash-handler.js";
import { SlashCommandHandler } from "../../../../../src/adapters/channels/cli/slash-handler.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { displayWidth } from "../../../../../src/adapters/channels/cli/usage-screen.js";

const COMMANDS: CommandDescriptor[] = [
  { name: "help", description: "도움말" },
  { name: "clear", description: "초기화" },
  { name: "compact", description: "압축" },
  { name: "model", description: "모델" },
];

describe("isTypeaheadActive", () => {
  it("active for '/' prefix without a space", () => {
    expect(isTypeaheadActive("/")).toBe(true);
    expect(isTypeaheadActive("/he")).toBe(true);
  });

  it("inactive once a space is typed (argument stage)", () => {
    expect(isTypeaheadActive("/help ")).toBe(false);
    expect(isTypeaheadActive("/model gpt")).toBe(false);
  });

  it("inactive for non-slash input", () => {
    expect(isTypeaheadActive("abc")).toBe(false);
    expect(isTypeaheadActive("")).toBe(false);
  });
});

describe("AC-5: matchCommands", () => {
  it("prefix-matches command names", () => {
    expect(matchCommands("/c", COMMANDS).map((c) => c.name)).toEqual(["clear", "compact"]);
  });

  it("'/' alone lists all commands", () => {
    expect(matchCommands("/", COMMANDS).map((c) => c.name)).toEqual([
      "help", "clear", "compact", "model",
    ]);
  });

  it("case-insensitive", () => {
    expect(matchCommands("/HE", COMMANDS).map((c) => c.name)).toEqual(["help"]);
  });

  it("returns empty when inactive or no match", () => {
    expect(matchCommands("abc", COMMANDS)).toEqual([]);
    expect(matchCommands("/zzz", COMMANDS)).toEqual([]);
  });

  it("caps at MAX_SUGGESTIONS", () => {
    const many: CommandDescriptor[] = Array.from({ length: 20 }, (_, i) => ({
      name: `cmd${i}`,
      description: "x",
    }));
    expect(matchCommands("/cmd", many)).toHaveLength(MAX_SUGGESTIONS);
  });
});

describe("acceptCommand", () => {
  it("produces '/name ' ready for arguments", () => {
    expect(acceptCommand({ name: "help", description: "x" })).toBe("/help ");
  });
});

describe("enterAction — 후보 Enter 정책", () => {
  it("스킬은 자동완성(제출하지 않음)", () => {
    expect(enterAction({ name: "naver-stock", description: "", kind: "skill" })).toBe("complete");
  });
  it("빌트인은 즉시 실행", () => {
    expect(enterAction({ name: "clear", description: "", kind: "builtin" })).toBe("run");
  });
  it("kind가 없으면 실행 쪽(현행 동작 유지)", () => {
    expect(enterAction({ name: "x", description: "" })).toBe("run");
  });
});

describe("resolveEnter — 버퍼에 대한 Enter 한 번의 결과", () => {
  const WITH_SKILL: CommandDescriptor[] = [
    { name: "exit", description: "종료" },
    { name: "clear", description: "초기화" },
    { name: "naver-stock", description: "", kind: "skill" },
  ];

  it("빌트인 이름이 온전히 들어 있으면 그 명령을 전송한다", () => {
    expect(resolveEnter("/exit", WITH_SKILL)).toEqual({ kind: "submit", text: "/exit" });
  });

  it("접두만 있으면 선택된 후보를 확정해 전송한다", () => {
    expect(resolveEnter("/e", WITH_SKILL)).toEqual({ kind: "submit", text: "/exit" });
    expect(resolveEnter("/", WITH_SKILL, 1)).toEqual({ kind: "submit", text: "/clear" });
  });

  it("스킬 후보는 전송하지 않고 `/이름 `으로 채운다", () => {
    expect(resolveEnter("/naver", WITH_SKILL)).toEqual({ kind: "fill", text: "/naver-stock " });
  });

  it("후보가 없으면 버퍼를 그대로 전송한다", () => {
    expect(resolveEnter("안녕하세요", WITH_SKILL)).toEqual({ kind: "submit", text: "안녕하세요" });
    expect(resolveEnter("/project list", WITH_SKILL)).toEqual({ kind: "submit", text: "/project list" });
    expect(resolveEnter("/nope", WITH_SKILL)).toEqual({ kind: "submit", text: "/nope" });
  });
});

describe("T-051 중간 위치 스킬 이름 후보", () => {
  const MIXED: CommandDescriptor[] = [
    { name: "help", description: "도움말", kind: "builtin" },
    { name: "deploy", description: "배포", kind: "skill" },
    { name: "리뷰", description: "리뷰", kind: "skill" },
  ];

  it("findActiveToken — 커서가 `/` 뒤에 있는 단어만", () => {
    expect(findActiveToken("hi /de", 6)).toEqual({ start: 3, end: 6, leading: false });
    expect(findActiveToken("hi /de", 3)).toBeNull();
    expect(findActiveToken("hi de", 5)).toBeNull();
    expect(findActiveToken("/de", 3)).toEqual({ start: 0, end: 3, leading: true });
    expect(findActiveToken("hi /deploy x", 6)).toEqual({ start: 3, end: 10, leading: false });
  });

  it("중간에서는 스킬만 후보이고 내장 명령은 빠진다", () => {
    expect(matchSuggestions("do /", 4, MIXED).suggestions.map((c) => c.name)).toEqual(["deploy", "리뷰"]);
    expect(matchSuggestions("do /he", 6, MIXED).suggestions).toEqual([]);
  });

  it("맨 앞은 기존 규칙 그대로 — 내장 명령도 후보", () => {
    expect(matchSuggestions("/he", 3, MIXED).suggestions.map((c) => c.name)).toEqual(["help"]);
  });

  it("셸 모드(midEnabled=false)에서는 중간 후보가 없다", () => {
    expect(matchSuggestions("do /de", 6, MIXED, false).suggestions).toEqual([]);
  });

  it("applyAccept — 그 토큰만 치환하고 앞뒤를 보존한다", () => {
    const text = "a /de b";
    const { token, suggestions } = matchSuggestions(text, 5, MIXED);
    expect(applyAccept(text, token!, suggestions[0]!)).toEqual({ text: "a /deploy b", pos: 10 });
  });

  it("applyAccept — 뒤에 공백이 없으면 하나 붙인다", () => {
    const text = "a /de";
    const { token, suggestions } = matchSuggestions(text, 5, MIXED);
    expect(applyAccept(text, token!, suggestions[0]!)).toEqual({ text: "a /deploy ", pos: 10 });
  });

  it("resolveEnterAt — 중간 후보 Enter 는 제출하지 않고 채운다", () => {
    expect(resolveEnterAt("a /de", 5, MIXED)).toEqual({ kind: "fill", text: "a /deploy ", pos: 10 });
  });

  it("resolveEnterAt — 후보가 없으면 버퍼를 그대로 제출, 맨 앞은 resolveEnter 와 같다", () => {
    expect(resolveEnterAt("a /zzz", 6, MIXED)).toEqual({ kind: "submit", text: "a /zzz" });
    expect(resolveEnterAt("/he", 3, MIXED)).toEqual(resolveEnter("/he", MIXED, 0));
    expect(resolveEnterAt("/deploy x /de", 13, MIXED)).toEqual({ kind: "fill", text: "/deploy x /deploy ", pos: 18 });
  });
});

describe("인자를 치는 동안의 형식 안내 (T-2104)", () => {
  const builtins = new SlashCommandHandler(cliText("ko").slash).listCommands();
  const commands: CommandDescriptor[] = [...builtins, { name: "deploy", description: "배포", args: "<곳>", kind: "skill" }];

  it.each([
    ["/project ", "project"],
    ["/project de", "project"],
    ["/project  new a", "project"],
    ["/skills ", "skills"],
    ["/grants ", "grants"],
  ])("U1·U3 '%s' → /%s 의 안내, 후보는 없고 Enter 는 친 그대로", (buffer, name) => {
    expect(argsHintFor(buffer, commands)?.name).toBe(name);
    expect(matchSuggestions(buffer, buffer.length, commands).suggestions).toEqual([]);
    expect(resolveEnter(buffer, commands)).toEqual({ kind: "submit", text: buffer });
  });

  it.each(["/project", "/projec ", "/Project ", "/clear ", "/deploy ", "!/project ", "! /project ", "hi /project ", ""])(
    "U2 '%s' 에는 안내가 없다",
    (buffer) => {
      expect(argsHintFor(buffer, commands)).toBeUndefined();
    },
  );

  it.each([200, 80, 60, 40, 30])("U4 폭 %i 을 넘지 않고, 좁으면 설명부터 잘린다", (width) => {
    for (const command of builtins.filter((c) => c.args !== undefined)) {
      const full = ` ${command.args}  ${command.description}`;
      const text = commandHintText(command, width);
      expect(displayWidth(`/${command.name}${text}`), command.name).toBeLessThanOrEqual(width);
      expect(text).not.toContain("\n");
      if (width === 200) expect(text).toBe(full);
      else if (text !== full) expect(full.startsWith(text.slice(0, -1)), command.name).toBe(true);
    }
  });
});
