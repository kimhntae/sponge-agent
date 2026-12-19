/**
 * 시작 배너 — 명령 안내와 캐릭터 배너(T-2084).
 *
 * 명령 안내가 실제 등록된 명령만 가리키는지.
 *
 * 2026-09-28 — `/new`를 `/clear`로 통합(PR #177)한 뒤에도 배너에 `/new`가 남아, 사용자가 치면
 * 등록되지 않은 명령으로 모델에게 그대로 전달됐다(통합 확인 FAIL). 배너는 JSX 문자열이라
 * `COMMAND_DESCRIPTORS`와 자동으로 묶이지 않으므로, 그린 배너에서 안내를 읽어 대조한다.
 */
import React from "react";
import { renderToString } from "ink";
import { describe, expect, it } from "vitest";
import { BANNER_CHARACTER } from "../../../../../src/adapters/channels/cli/character-art.js";
import { BannerBox, CHARACTER_MIN_COLUMNS } from "../../../../../src/adapters/channels/cli/components/BannerBox.js";
import { SlashCommandHandler } from "../../../../../src/adapters/channels/cli/slash-handler.js";
import stringWidth from "string-width";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";

describe("BannerBox — 명령 안내", () => {
  it.each([
    ["ko", false],
    ["en", false],
    ["ko", true],
    ["en", true],
  ] as const)("%s 배너(캐릭터 %s)가 안내하는 /명령은 전부 등록된 명령이다", (locale, character) => {
    const text = cliText(locale);
    // 작업 폴더를 주지 않아 화면의 `/` 는 명령 안내뿐이다. 줄이 접혀도 읽도록 통째로 본다.
    const hint = renderToString(React.createElement(BannerBox, { version: "0.1.0", ...(character ? { character: BANNER_CHARACTER } : {}), text }));
    const hinted = [...hint.matchAll(/\/([a-z][a-z-]*)/g)].map((m) => m[1]!);
    const registered = new Set(new SlashCommandHandler(text.slash).listCommands().map((c) => c.name));

    expect(hinted.length).toBeGreaterThan(0);
    expect(hinted.filter((name) => !registered.has(name))).toEqual([]);
  });
});

describe("BannerBox — 캐릭터 (T-2084)", () => {
  const props = { model: "claude-x", version: "0.1.0", workspaceDir: "~/p" };
  const draw = (locale: "ko" | "en", extra: object = {}, columns = 100): string[] =>
    renderToString(React.createElement(BannerBox, { ...props, ...extra, character: BANNER_CHARACTER, text: cliText(locale) }), { columns })
      .split("\n")
      .filter((line) => line.trim() !== "");

  it("캐릭터 네 줄 옆에 이름·모델·작업 폴더·명령 안내가 한 줄씩 있고, 테두리는 없다", () => {
    const text = cliText("ko");
    const lines = draw("ko");
    expect(lines).toHaveLength(BANNER_CHARACTER.length / 2);
    expect(lines[0]).toContain(`🧽 sponge  v0.1.0  ${text.banner.tagline}`);
    expect(lines[1]).toContain(text.banner.model("claude-x"));
    expect(lines[2]).toContain(text.workspaceDir("~/p"));
    expect(lines[3]).toContain("/help · /clear · /exit · ctrl+c");
    expect(lines.join("")).not.toMatch(/[╭╮╰╯│]/);
  });

  it("맨 왼쪽 칸은 비운다 — 그 칸의 배경색이 창 여백까지 번진다", () => {
    for (const line of draw("ko")) expect(line[0]).toBe(" ");
  });

  it.each(["ko", "en"] as const)("%s — 가장 좁은 폭에서도 글이 접히지 않는다", (locale) => {
    const lines = draw(locale, {}, CHARACTER_MIN_COLUMNS);
    expect(lines).toHaveLength(BANNER_CHARACTER.length / 2);
    for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(CHARACTER_MIN_COLUMNS);
  });

  it("모델과 작업 폴더를 모르면 그 줄만 빠진다", () => {
    const out = draw("ko", { model: undefined, workspaceDir: undefined }).join("\n");
    expect(out).toContain("🧽 sponge");
    expect(out).toContain("/help");
    expect(out).not.toContain("모델:");
    expect(out).not.toContain("작업 폴더:");
  });
});
