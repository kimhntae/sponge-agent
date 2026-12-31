/**
 * 설치 화면의 로고 캐릭터 (T-2096) — 환영 화면에서는 큰 캐릭터가 블록 글자 옆에서 손을 흔들고, 결과 화면에서는 작은 캐릭터가
 * 성공·실패 표정으로 선다. 색을 못 내거나 좁은 터미널은 예전 화면 그대로다.
 */
import React from "react";
import { render, renderToString } from "ink";
import { describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { SMALL_SCREENS, pixelRows, smallCharacter } from "../../../../../../src/adapters/channels/cli/character-art.js";
import { WELCOME_FRAMES } from "../../../../../../src/adapters/channels/cli/character-motion.js";
import { SetupResult } from "../../../../../../src/adapters/channels/cli/components/setup/SetupResult.js";
import { setupText } from "../../../../../../src/adapters/channels/cli/components/setup/setup-text.js";
import { SETUP_CHARACTER_MIN_COLUMNS, WizardLogo } from "../../../../../../src/adapters/channels/cli/components/setup/WizardLogo.js";
import { WizardApp } from "../../../../../../src/adapters/channels/cli/setup-wizard.js";
import { telegramSetupDescriptor } from "../../../../../../src/adapters/channels/telegram/setup-descriptor.js";
import type { SetupEnvironment } from "../../../../../../src/core/setup/run-mode.js";
import { saveNotExpected } from "../../../../../helpers/open-setup.js";
import { IDLE_CLAIM_PAUSE } from "../../../../../helpers/setup-gateway-port.js";
import { prefillFromRaw } from "../../../../../helpers/wizard-prefill.js";
import { lastScreen } from "../../../../../helpers/ink-screen.js";

const noop = () => {};
/** 도트판이 터미널에 찍히는 글자 — 줄마다. */
const cells = (grid: readonly string[]): string[] => pixelRows(grid).map((runs) => runs.map((r) => r.text).join(""));
/** 반 칸 글자. 블록 글자 로고는 꽉 찬 칸과 선만 쓰므로, 이 글자가 있으면 캐릭터가 그려진 것이다. */
const HALF_BLOCK = /[▀▄]/;

describe("T-2096 환영 화면의 캐릭터", () => {
  const logo = (props: object, columns = 100): string[] =>
    renderToString(React.createElement(WizardLogo, { version: "0.1.0", tagline: "TAGLINE", ...props }), { columns }).split("\n");
  const grid = WELCOME_FRAMES[0].grid;

  it("캐릭터 여섯 줄이 블록 글자 여섯 줄 왼쪽에 같은 높이로 서고, 그 아래 줄들은 글자에 맞춰 시작한다", () => {
    const plain = logo({});
    const drawn = logo({ character: grid });
    const art = cells(grid);
    expect(art).toHaveLength(6);
    // 블록 글자는 줄마다 들여쓰기가 다르다(첫 줄은 한 칸 안쪽). 덩어리의 왼쪽 끝을 기준으로 줄을 자른다.
    const indent = (lines: string[]): number => Math.min(...lines.slice(0, 6).map((line) => line.length - line.trimStart().length));
    const plainIndent = indent(plain);
    for (const [y, row] of art.entries()) {
      expect(drawn[y], `row ${y}`).toContain(`${row}   ${plain[y]!.slice(plainIndent)}`);
    }
    // 캐릭터(14칸)와 간격(3칸) 다음이 글자 덩어리의 왼쪽 끝이고, 표어와 소개가 거기서 시작한다.
    const lettersStart = Math.min(...drawn.slice(0, 6).map((line, y) => line.indexOf(art[y]!))) + 14 + 3;
    expect(drawn.find((line) => line.includes("grab the best."))!.indexOf("grab")).toBe(lettersStart);
    expect(drawn.find((line) => line.includes("TAGLINE"))!.indexOf("TAGLINE")).toBe(lettersStart);
    expect(drawn).toHaveLength(plain.length);
  });

  it("캐릭터를 주지 않으면 반 칸 글자가 없다 — 예전 화면이다", () => {
    expect(logo({}).join("\n")).not.toMatch(HALF_BLOCK);
  });
});

describe("T-2096 결과 화면의 캐릭터", () => {
  const text = setupText("ko");
  const ok = { mode: "session", gateway: { state: "verified", pid: 41 }, gatewayLogPath: "/l" };
  const failed = { mode: "session", gateway: { state: "failed" }, failure: { kind: "no-response", detail: "DETAIL" }, gatewayLogPath: "/l" };
  const result = (outcome: object, character: boolean): string[] =>
    renderToString(React.createElement(SetupResult, { outcome, onDone: noop, text, character } as never), { columns: 100 }).split("\n");

  it.each([
    ["적용했으면 기쁜 표정", ok, SMALL_SCREENS.happy],
    ["적용하지 못했으면 슬픈 표정", failed, SMALL_SCREENS.sad],
  ] as const)("%s — 캐릭터 네 줄이 문구 왼쪽에 서고 문구는 빠짐없이 남는다", (_name, outcome, screen) => {
    const plain = result(outcome, false).filter((line) => line.trim() !== "");
    const drawn = result(outcome, true);
    const top = drawn.findIndex((line) => line.trim() !== "");
    for (const [y, row] of cells(smallCharacter(screen)).entries()) {
      expect(drawn[top + y]!.startsWith(`  ${row}`), `row ${y}`).toBe(true);
    }
    // 문구는 같은 순서로 다 있고, 모두 캐릭터 오른쪽(2 + 10 + 2 칸 뒤)에서 시작한다.
    let from = 0;
    for (const line of plain) {
      const at = drawn.findIndex((candidate, i) => i >= from && candidate.includes(line.trim()));
      expect(at, line).toBeGreaterThanOrEqual(from);
      expect(drawn[at]!.indexOf(line.trim())).toBeGreaterThanOrEqual(14);
      from = at + 1;
    }
  });

  it("캐릭터를 주지 않으면 반 칸 글자가 없다 — 예전 화면이다", () => {
    expect(result(ok, false).join("\n")).not.toMatch(HALF_BLOCK);
    expect(renderToString(React.createElement(SetupResult, { outcome: ok, onDone: noop, text } as never), { columns: 100 })).toBe(
      result(ok, false).join("\n"),
    );
  });
});

// ── 위자드 전체: 어느 터미널에서 캐릭터가 나오는가 ─────────────────────────────────────

const env: SetupEnvironment = { installed: false, gatewayRunning: false, service: { available: true } };

/** ink 가 쓰는 만큼만 흉내 낸 터미널. `colorDepth` 가 없으면 색 깊이를 모르는 출력(파이프)이다. */
function start(columns: number, colorDepth: number | undefined) {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean; getColorDepth?: () => number };
  stdout.columns = columns;
  stdout.rows = 40;
  stdout.isTTY = true;
  if (colorDepth !== undefined) stdout.getColorDepth = () => colorDepth;
  const last = lastScreen(stdout);
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (on: boolean) => void; ref: () => void; unref: () => void };
  stdin.isTTY = true;
  stdin.setRawMode = noop;
  stdin.ref = noop;
  stdin.unref = noop;
  const app = render(
    React.createElement(WizardApp, {
      onDone: noop,
      onAbort: noop,
      configPath: "/tmp/does-not-matter/sponge.config.json",
      environment: env,
      gateway: { probe: async () => env, apply: vi.fn(), ...IDLE_CLAIM_PAUSE },
      prefill: prefillFromRaw({}, telegramSetupDescriptor),
      saveSetup: saveNotExpected,
      channelSetup: telegramSetupDescriptor,
      createClaimBot: () => {
        throw new Error("claim step not expected");
      },
      randomBytes: (size: number) => new Uint8Array(size),
      defaultLanguage: "ko",
      fetchLiveModels: async () => [],
    }),
    { stdout: stdout as never, stdin: stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false },
  );
  return { app, frame: () => stripVTControlCharacters(last()), press: (keys: string) => stdin.write(keys) };
}

describe("T-2096 위자드의 환영 화면", () => {
  const hint = setupText("ko").welcomeHint;

  it("색을 내는 넓은 터미널 — 캐릭터가 나오고 손을 흔든다(그림이 바뀐다)", async () => {
    const wizard = start(100, 24);
    try {
      await vi.waitFor(() => expect(wizard.frame()).toContain("한국어"));
      wizard.press("\r");
      await vi.waitFor(() => expect(wizard.frame()).toContain(hint));
      const first = wizard.frame();
      expect(first).toMatch(HALF_BLOCK);
      await vi.waitFor(() => {
        expect(wizard.frame()).toContain(hint);
        expect(wizard.frame()).not.toBe(first);
      }, { timeout: 3000 });
      // 다음 단계로 가면 캐릭터는 사라지고 움직임도 멈춘다.
      wizard.press("\r");
      await vi.waitFor(() => expect(wizard.frame()).toContain(setupText("ko").provider.title));
      expect(wizard.frame()).not.toMatch(HALF_BLOCK);
    } finally {
      wizard.app.unmount();
    }
  });

  it.each([
    ["색 깊이를 모르는 출력", 100, undefined],
    ["색이 16개뿐인 터미널", 100, 4],
    ["한 칸 모자란 폭", SETUP_CHARACTER_MIN_COLUMNS - 1, 24],
  ] as const)("%s — 블록 글자만 나온다", async (_name, columns, depth) => {
    const wizard = start(columns, depth);
    try {
      await vi.waitFor(() => expect(wizard.frame()).toContain("한국어"));
      wizard.press("\r");
      await vi.waitFor(() => expect(wizard.frame()).toContain(hint));
      expect(wizard.frame()).toContain("██████╗");
      expect(wizard.frame()).not.toMatch(HALF_BLOCK);
    } finally {
      wizard.app.unmount();
    }
  });

  it("가장 좁은 폭 — 캐릭터가 나오고, 줄이 접히지 않으며 맨 왼쪽 칸을 비운다", async () => {
    const wizard = start(SETUP_CHARACTER_MIN_COLUMNS, 24);
    try {
      await vi.waitFor(() => expect(wizard.frame()).toContain("한국어"));
      wizard.press("\r");
      await vi.waitFor(() => expect(wizard.frame()).toContain(hint));
      const lines = wizard.frame().split("\n");
      const art = lines.filter((line) => HALF_BLOCK.test(line) || line.includes("╗") || line.includes("╝"));
      expect(art).toHaveLength(6);
      for (const line of art) {
        expect(line[0]).toBe(" ");
        expect(line.length).toBeLessThanOrEqual(SETUP_CHARACTER_MIN_COLUMNS);
      }
      // 비우는 것은 한 칸뿐이다 — 내린 왼팔이 둘째 칸에 닿는다.
      expect(art.some((line) => line[1] !== " ")).toBe(true);
    } finally {
      wizard.app.unmount();
    }
  });
});
