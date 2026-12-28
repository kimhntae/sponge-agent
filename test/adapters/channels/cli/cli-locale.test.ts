/**
 * 영어 설정의 CLI 대화 화면 — 문구만 바뀌고 구성·순서·응답 값은 그대로인가.
 *
 * 한국어 화면은 기존 테스트(같은 폴더와 `components/`)가 한글 단언으로 지킨다. 여기는 영어 쪽과,
 * 두 언어 사이에서 달라지면 안 되는 것(선택지·명령 목록·상태 전이)을 본다.
 */
import React from "react";
import { renderToString } from "ink";
import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { ReplEvents } from "../../../../src/adapters/channels/cli/components/repl-events.js";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";
import { BannerBox } from "../../../../src/adapters/channels/cli/components/BannerBox.js";
import { TokenWarning } from "../../../../src/adapters/channels/cli/components/TokenWarning.js";
import { setupText } from "../../../../src/adapters/channels/cli/components/setup/setup-text.js";
import { buildConfirmOptions, ConfirmDialog } from "../../../../src/adapters/channels/cli/components/ConfirmDialog.js";
import { ModelPicker } from "../../../../src/adapters/channels/cli/components/ModelPicker.js";
import { ChatEntryRow } from "../../../../src/adapters/channels/cli/components/ChatLog.js";
import { ReplApp } from "../../../../src/adapters/channels/cli/components/ReplApp.js";
import {
  createReplReducer,
  initialState,
  type ReplAction,
  type ReplState,
} from "../../../../src/adapters/channels/cli/components/repl-reducer.js";
import { SkillPicker } from "../../../../src/adapters/channels/cli/components/SkillPicker.js";
import { runSlashAction, type SlashActionContext } from "../../../../src/adapters/channels/cli/components/slash-actions.js";
import {
  computeCronActivitySegment,
  computeTrustSegment,
  StatusBar,
} from "../../../../src/adapters/channels/cli/components/StatusBar.js";
import { InkRenderer } from "../../../../src/adapters/channels/cli/ink-renderer.js";
import { buildMissedMessages } from "../../../../src/adapters/channels/cli/missed-notifications.js";
import { commandDescriptors, SlashCommandHandler } from "../../../../src/adapters/channels/cli/slash-handler.js";
import { WsReplClient } from "../../../../src/adapters/channels/cli/ws-repl-client.js";
import type { PermissionChallengeParams } from "../../../../src/contracts/gateway/payloads.js";
import { HANGUL } from "../../../helpers/copy-leaves.js";
import { displayWidth } from "../../../../src/adapters/channels/cli/usage-screen.js";
// The catalogs are imported, not read from disk, so a catalog edit selects this test under `vitest --changed` (T-1599).
import koCommand from "../../../../src/contracts/copy/ko/command.json" with { type: "json" };
import enCommand from "../../../../src/contracts/copy/en/command.json" with { type: "json" };

const COMMAND_CATALOGS = { ko: koCommand, en: enCommand } as const;

const KO = cliText("ko");
const EN = cliText("en");
const LOCALES = [
  ["ko", KO],
  ["en", EN],
] as const;

/** 2026-10-12 이전부터 있던 명령 순서 — 문구를 옮기며 바뀌면 안 된다. */
const COMMAND_ORDER = [
  "help", "clear", "resume", "session", "model", "project", "skills", "abort",
  "compact", "usage", "context", "grants", "bypass", "structure", "browser", "exit",
];

const outsideWrite: PermissionChallengeParams = {
  command: "write /outside/a.txt",
  kind: "bash",
  toolName: "bash",
  mode: "write",
  paths: [{ path: "/outside/a.txt", mode: "write" }],
  scopes: ["once", "session", "persistent"],
};

describe("명령 목록 — 언어와 무관하다", () => {
  it("L-05 이름·순서·인자 모양이 두 언어에서 같고 설명만 다르다", () => {
    const ko = commandDescriptors(KO.slash);
    const en = commandDescriptors(EN.slash);
    expect(ko.map((c) => c.name)).toEqual(COMMAND_ORDER);
    expect(en.map((c) => c.name)).toEqual(COMMAND_ORDER);
    expect(en.map((c) => c.args === undefined)).toEqual(ko.map((c) => c.args === undefined));
    // 사람 말이 든 인자 힌트는 /grants 하나뿐이다. 나머지는 글자까지 같다.
    for (const [i, command] of ko.entries()) {
      if (command.name !== "grants") expect(en[i]?.args).toBe(command.args);
    }
    expect(en.every((c) => c.description !== "" && !HANGUL.test(`${c.description}${c.args ?? ""}`))).toBe(true);
    expect(en.map((c) => c.description)).not.toEqual(ko.map((c) => c.description));
  });

  it("L-05 한국어 인자 힌트는 옮기기 전 그대로다", () => {
    const args = Object.fromEntries(commandDescriptors(KO.slash).map((c) => [c.name, c.args]));
    expect(args).toEqual({
      project: "[list|use <name>|new <name>|delete [<name>]]",
      skills: "[list|show <n>|approve <n> [--user]|new <n>|delete <n>|trash|restore <entry>|on|off <n>]",
      context: "[<key> <value>|clear]",
      grants: "[revoke <번호>]",
      bypass: "[on|off]",
      structure: "[apply [n,n]|reject|undo|rename <n> <path>]",
      browser: "login <url>|clear|history",
    });
  });

  it("L-06 /help 는 모든 명령을 같은 순서로 내고, 영어 출력에 한글이 없다", () => {
    const help = (text: typeof KO) => {
      const result = new SlashCommandHandler(text.slash).handle("/help", []);
      if (result.kind !== "output") throw new Error("help 는 output 이어야 한다");
      return result.text;
    };
    const commandNames = (out: string) => [...out.matchAll(/^ {2}\/([a-z-]+)/gm)].map((m) => m[1]);
    expect(commandNames(help(KO))).toEqual(COMMAND_ORDER);
    expect(commandNames(help(EN))).toEqual(COMMAND_ORDER);
    expect(HANGUL.test(help(EN))).toBe(false);
    expect(help(EN).split("\n")).toHaveLength(help(KO).split("\n").length);
    // 설명 열은 줄마다 같은 자리에서 시작한다.
    const columns = help(EN).split("\n").filter((l) => l.startsWith("  /")).map((l) => l.indexOf("— "));
    expect(new Set(columns).size).toBe(1);
  });

  it("T-331 L-05b /skills 힌트의 하위 명령은 잘못 쳤을 때 보이는 사용법(ko·en)과 같은 집합이다", () => {
    const tokens = (s: string) => new Set(s.match(/--user|\b(?:list|show|approve|new|delete|trash|restore|on|off)\b/g));
    const hint = commandDescriptors(KO.slash).find((c) => c.name === "skills")?.args ?? "";
    const expected = new Set(["list", "show", "approve", "--user", "new", "delete", "trash", "restore", "on", "off"]);
    expect(tokens(hint)).toEqual(expected);
    for (const locale of ["ko", "en"] as const) {
      const usage = COMMAND_CATALOGS[locale].skills.usage;
      expect(tokens(usage)).toEqual(expected);
    }
  });

  it("T-331 L-05c /project·/skills 설명이 삭제·휴지통·복구를 말한다", () => {
    expect(KO.slash.commands.project).toContain("삭제");
    expect(EN.slash.commands.project).toMatch(/delete/i);
    expect(KO.slash.commands.skills).toContain("휴지통");
    expect(KO.slash.commands.skills).toContain("복구");
    expect(EN.slash.commands.skills).toMatch(/trash/i);
    expect(EN.slash.commands.skills).toMatch(/restore/i);
  });

  it("T-331 L-06b 한국어 /help 도 모든 명령 줄의 '— ' 열이 하나다 (긴 /skills 힌트 포함)", () => {
    const result = new SlashCommandHandler(KO.slash).handle("/help", []);
    if (result.kind !== "output") throw new Error("help 는 output 이어야 한다");
    const lines = result.text.split("\n").filter((l) => l.startsWith("  /"));
    expect(lines.some((l) => l.includes("restore <entry>"))).toBe(true);
    const columns = lines.map((l) => displayWidth(l.slice(0, l.indexOf("— "))));
    expect(new Set(columns).size).toBe(1);
  });

  it("L-16 자동완성 후보의 이름과 종류는 두 언어에서 같다", () => {
    const names = (text: typeof KO) =>
      new SlashCommandHandler(text.slash).listCommands().map((c) => `${c.kind}:${c.name}`);
    expect(names(EN)).toEqual(names(KO));
    expect(names(EN)).toEqual(COMMAND_ORDER.map((n) => `builtin:${n}`));
  });

  it("명령 분기는 언어와 무관하다", () => {
    const kinds = (text: typeof KO) =>
      COMMAND_ORDER.map((name) => new SlashCommandHandler(text.slash).handle(`/${name} x`, []).kind);
    expect(kinds(EN)).toEqual(kinds(KO));
  });
});

describe("승인 대화상자", () => {
  it("L-13 선택지의 개수·순서·응답 값은 두 언어에서 같다", () => {
    for (const challenge of [outsideWrite, { command: "rm x" }, { command: "", scopes: ["once"] as const }]) {
      const ko = buildConfirmOptions(challenge as PermissionChallengeParams, KO.confirm);
      const en = buildConfirmOptions(challenge as PermissionChallengeParams, EN.confirm);
      expect(en.map((o) => o.answer)).toEqual(ko.map((o) => o.answer));
      expect(en.at(-1)?.answer).toBe("deny");
    }
    expect(buildConfirmOptions(outsideWrite, EN.confirm).map((o) => o.answer)).toEqual([
      "once", "session", "persistent", "deny",
    ]);
  });

  it("L-08 영어 선택지에 한글이 없다", () => {
    const labels = buildConfirmOptions(outsideWrite, EN.confirm).map((o) => o.label);
    expect(labels.every((l) => l !== "" && !HANGUL.test(l))).toBe(true);
  });

  it("L-10 한국어 화면은 옮기기 전 문구 그대로다", () => {
    const out = renderToString(React.createElement(ConfirmDialog, { challenge: outsideWrite, onSelect: vi.fn(), text: KO.confirm }));
    expect(out).toContain("프로젝트 폴더 밖 접근 승인 — bash · 쓰기");
    expect(out).toContain("[쓰기] /outside/a.txt");
    expect(out).toContain("한 번: 이 명령만 별도 셸에서 실행 (셸의 환경변수 없음)");
    expect(out).toContain("▶ 한 번 허용");
    expect(out).toContain("이 세션 동안 허용");
    expect(out).toContain("영구 허용 (/grants 로 해제)");
    expect(out).toContain("↑↓ 선택  Enter 확인  Esc 거부");
    const plain = renderToString(React.createElement(ConfirmDialog, { challenge: { command: "rm x" }, onSelect: vi.fn(), text: KO.confirm }));
    expect(plain).toContain("실행 허가 필요");
  });

  it("L-19 영어 화면에 한글이 없고 경로와 명령은 그대로 보인다", () => {
    const out = renderToString(React.createElement(ConfirmDialog, { challenge: outsideWrite, onSelect: vi.fn(), text: EN.confirm }));
    expect(HANGUL.test(out)).toBe(false);
    expect(out).toContain("/outside/a.txt");
    expect(out).toContain("bash · write");
    const noTool = renderToString(
      React.createElement(ConfirmDialog, {
        challenge: { ...outsideWrite, toolName: undefined, mode: undefined } as PermissionChallengeParams,
        onSelect: vi.fn(),
        text: EN.confirm,
      }),
    );
    expect(HANGUL.test(noTool)).toBe(false);
  });
});

describe("선택기·배너·상태 표시줄", () => {
  const models = [{ profileId: "p1", model: "claude-x", provider: "anthropic", isDefault: true }] as never;
  const skills = [
    { name: "deploy", tier: "active" as const, description: "ship it" },
    { name: "draft-one", tier: "pending" as const },
  ];
  const statusProps = {
    tokenInput: 10,
    tokenOutput: 20,
    runStartTime: null,
    sessionTrust: { reach: "third-party", trust: "third-party" } as never,
    cronJobs: [{ jobId: "j1", running: true }],
    bypassOn: true,
    telegramBound: true,
  };

  it("L-10 한국어 화면은 옮기기 전 문구 그대로다", () => {
    const modelPicker = (cancelDisabled: boolean) =>
      renderToString(React.createElement(ModelPicker, { models, onSelect: vi.fn(), onCancel: vi.fn(), cancelDisabled, text: KO.modelPicker }));
    expect(modelPicker(false)).toContain("모델 선택 (↑↓ 탐색, Enter 확정, Esc 취소)");
    expect(modelPicker(true)).toContain("모델 선택 (↑↓ 탐색, Enter 확정)");

    const skillPicker = renderToString(React.createElement(SkillPicker, { skills, onSelect: vi.fn(), onCancel: vi.fn(), text: KO.skillPicker }));
    expect(skillPicker).toContain("스킬 선택 (↑↓ 탐색, Enter 입력창에 채우기 · 초안은 조회, Esc 취소)");
    expect(skillPicker).toContain("draft-one ✎ 초안");

    const banner = renderToString(React.createElement(BannerBox, { version: "0.1.0", workspaceDir: "~/p", text: KO }));
    expect(banner).toContain("작업 폴더: ~/p");
  });

  it("L-19 영어 화면에 한글이 없다", () => {
    const outputs = [
      renderToString(React.createElement(ModelPicker, { models, onSelect: vi.fn(), onCancel: vi.fn(), text: EN.modelPicker, warning: EN.repl.savedModelUnavailable("p0") })),
      renderToString(React.createElement(ModelPicker, { models, onSelect: vi.fn(), onCancel: vi.fn(), cancelDisabled: true, text: EN.modelPicker })),
      renderToString(React.createElement(SkillPicker, { skills, onSelect: vi.fn(), onCancel: vi.fn(), text: EN.skillPicker })),
      renderToString(React.createElement(BannerBox, { version: "0.1.0", workspaceDir: "~/p", text: EN })),
      renderToString(React.createElement(StatusBar, { ...statusProps, text: EN.status }), { columns: 200 }),
    ];
    for (const out of outputs) {
      expect(out.trim()).not.toBe("");
      expect(HANGUL.test(out)).toBe(false);
    }
    expect(outputs[2]).toContain("draft-one ✎ draft");
    expect(outputs[3]).toContain("~/p");
  });

  it("L-15 상태 표시줄의 기호와 식별자는 두 언어가 같다", () => {
    for (const [, text] of LOCALES) {
      const status = renderToString(React.createElement(StatusBar, { ...statusProps, text: text.status }), { columns: 200 });
      expect(status).toContain("● BYPASS");
      expect(status).toContain("⇄ telegram");
      expect(status).toContain("🔒 ");
      expect(status).toContain(" off");
      expect(status).toContain("⟳ ");
    }
  });

  it("L-08 상태 계산은 언어와 무관하게 같은 때 값을 낸다", () => {
    const now = 1_000_000;
    const cases = [
      [],
      [{ jobId: "j", running: true }],
      [{ jobId: "j", running: false }],
      [{ jobId: "j", running: false, nextRunAtMs: now + 5 * 60_000 }],
      [{ jobId: "j", running: false, nextRunAtMs: now + 30 * 60_000 }],
    ];
    for (const jobs of cases) {
      const ko = computeCronActivitySegment(jobs, "project:daily:cli:main", now, KO.status);
      const en = computeCronActivitySegment(jobs, "project:daily:cli:main", now, EN.status);
      expect(en === null).toBe(ko === null);
      if (en !== null) expect(HANGUL.test(en)).toBe(false);
    }
    expect(computeCronActivitySegment(cases[3], "project:daily:cli:main", now, EN.status)).toBe("⟳ schedule in 5m");
    expect(computeTrustSegment({ reach: "third-party", trust: "third-party" }, EN.status)).toBe("🔒 memory·write off");
    // 2026-10-18 T-084: PM-25 개정(#640) — 예약 실행도 기억을 받지 않는다(이전 기대값 "🔒 write off").
    expect(computeTrustSegment({ reach: "owner-only", trust: "deferred-owner" }, EN.status)).toBe("🔒 memory·write off");
    expect(computeTrustSegment({ reach: "owner-only", trust: "live-owner" }, EN.status)).toBeNull();
  });
});

describe("놓친 결과", () => {
  const item = { kind: "cronResult" as const, sessionKey: "project:main:cli:main", ts: Date.UTC(2026, 9, 13, 3, 4), text: "done" };

  it("L-08·L-11 머리줄과 항목의 종류 라벨만 언어를 따르고 본문은 그대로다 (T-235 개정)", () => {
    const ko = buildMissedMessages({ items: [item], dropped: 2 }, KO.missed);
    const en = buildMissedMessages({ items: [item], dropped: 2 }, EN.missed);
    expect(ko[0]?.text).toBe("📬 놓친 결과 1건 (그 전에 2건 더 있었음)");
    expect(en[0]?.text).toBe("📬 1 missed result (2 more before that)");
    expect(ko[1]?.text).toMatch(/^\[\d\d-\d\d \d\d:\d\d · 예약 결과\] done$/);
    expect(en[1]?.text).toBe(ko[1]!.text.replace("예약 결과", "scheduled result"));
    expect(en.map((m) => m.text).join("")).not.toMatch(/[가-힣]/);
    expect(buildMissedMessages({ items: [item, item], dropped: 0 }, EN.missed)[0]?.text).toBe("📬 2 missed results");
    expect(buildMissedMessages(undefined, EN.missed)).toEqual([]);
  });
});

describe("리듀서 — 전이는 언어와 무관하다", () => {
  const actions: ReplAction[] = [
    { type: "RUN_START" },
    { type: "TOOL_START", toolUseId: "t1", toolName: "bash", input: { command: "ls" } },
    { type: "RUN_END", error: "boom" },
    {
      type: "DEFAULT_MODEL_MISMATCH_BLOCKED",
      savedProfileId: "gone",
      fallbackProfileId: "p1",
      profiles: [],
      originalMessage: "hi",
    },
    { type: "COMPACT_START" },
    { type: "COMPACT_DONE", summary: "" },
  ];

  /** 화면 항목에서 문구와 난수 ID 를 지운 뼈대. */
  const skeleton = (state: ReplState) => ({
    ...state,
    entries: state.entries.map((e) => ({ type: e.type, ...("status" in e ? { status: e.status } : {}) })),
  });

  const run = (text: typeof KO) => {
    const reducer = createReplReducer(text.repl);
    const states: ReplState[] = [];
    let state = initialState("p1");
    for (const action of actions) {
      state = reducer(state, action);
      states.push(state);
    }
    return states;
  };

  it("L-12 같은 액션 열을 넣으면 문구를 뺀 상태가 두 언어에서 같다", () => {
    expect(run(EN).map(skeleton)).toEqual(run(KO).map(skeleton));
  });

  it("L-09 영어 리듀서가 만든 화면 항목에 한글이 없다", () => {
    const texts = (states: ReplState[]) =>
      states.flatMap((s) => s.entries.flatMap((e) => ("text" in e ? [e.text] : "output" in e && e.output ? [e.output] : [])));
    const en = texts(run(EN));
    expect(en.filter((t) => HANGUL.test(t))).toEqual([]);
    expect(en).toContain("(the run ended before a result arrived)");
    expect(en).toContain("[error] boom");
    expect(en.some((t) => t.startsWith("⚠️ ") && t.includes("(gone)"))).toBe(true);
    expect(en).toContain(EN.repl.compactDone);
  });

  it("L-10 한국어 리듀서의 문구는 옮기기 전 그대로다", () => {
    const states = run(KO);
    const tool = states[2]?.entries.find((e) => e.type === "tool");
    expect(tool && "output" in tool ? tool.output : undefined).toBe("(run이 끝나 결과를 받지 못했습니다)");
    expect(states[3]?.entries.at(-1)).toMatchObject({
      type: "system",
      text: "⚠️ 저장된 모델(gone)을 더 이상 사용할 수 없습니다 — 새 모델을 선택해주세요.",
    });
    // T-005 D5: the history stays, so the boundary line is the newest entry, one more than before.
    expect(states[5]?.entries.at(-1)).toMatchObject({ text: "[compact] 같은 세션에서 컨텍스트를 압축했습니다 (요약 없음)." });
    expect(states[5]?.entries.length).toBe((states[4]?.entries.length ?? 0) + 1);
  });

  it("요약이 있으면 두 언어 모두 요약을 그대로 싣는다", () => {
    for (const [, text] of LOCALES) {
      const state = createReplReducer(text.repl)(initialState(), { type: "COMPACT_DONE", summary: "요약 본문" });
      expect(state.entries).toMatchObject([{ text: "[compact] 요약 본문" }]);
    }
  });
});

describe("슬래시 액션 — 영어 설정", () => {
  function ctxFor(text: typeof KO, state: Partial<ReplState> = {}) {
    const dispatched: ReplAction[] = [];
    const ctx: SlashActionContext = {
      state: { ...initialState(), ...state },
      text: text.repl,
      dispatch: (a) => { dispatched.push(a); },
      resetScreen: vi.fn(),
      runAbort: vi.fn(),
      exitApp: vi.fn(),
      fetchModels: vi.fn(),
      sendMessage: vi.fn(),
      keepInput: vi.fn(),
      shellCommand: vi.fn(),
    };
    return { ctx, dispatched };
  }

  it("L-08 쓸 수 없는 명령과 미해결 세션 키 안내가 영어로 나가고, 보내는 액션은 한국어 때와 같다", () => {
    const results = [
      { kind: "usage" }, { kind: "context", args: "" },
      { kind: "grants", args: "" }, { kind: "bypass", args: "" }, { kind: "structure", args: "" }, { kind: "session-info" },
    ] as const;
    for (const result of results) {
      const en = ctxFor(EN);
      const ko = ctxFor(KO);
      runSlashAction(result, en.ctx);
      runSlashAction(result, ko.ctx);
      expect(en.dispatched.map((a) => a.type)).toEqual(ko.dispatched.map((a) => a.type));
      const text = en.dispatched.flatMap((a) => ("text" in a ? [a.text] : [])).join("\n");
      expect(text).not.toBe("");
      expect(HANGUL.test(text)).toBe(false);
    }
    const running = ctxFor(EN, { isRunning: true });
    runSlashAction({ kind: "compact" }, running.ctx);
    expect(running.dispatched).toEqual([
      { type: "COMPACT_PENDING" },
      { type: "ADD_SYSTEM_ENTRY", text: EN.repl.compactAfterRun },
    ]);
    const key = ctxFor(EN);
    runSlashAction({ kind: "session-info" }, key.ctx);
    expect(key.dispatched).toEqual([{ type: "ADD_SYSTEM_ENTRY", text: "sessionKey: (unresolved)" }]);
  });
});

describe("예약 등록의 경고·안내는 화면에 한 번만 나온다", () => {
  const EN_WARN = "⚠️ Pre-check: the policy may block these tools in the scheduled run — bash.";
  const EN_NOTE = "This schedule runs only while the Gateway is up.";
  const USER = {
    ko: { warn: "⚠️ 사전 점검: 예약 실행 시 다음 도구가 정책에 막힐 수 있습니다 — bash.", note: "이 예약은 Gateway 가 떠 있는 동안만 실행됩니다." },
    en: { warn: EN_WARN, note: EN_NOTE },
  };
  const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

  it.each(["ko", "en"] as const)("S-3 %s — 경고 1번·안내 1번, 도구 블록에는 등록 확인만 남는다", (locale) => {
    const reducer = createReplReducer(cliText(locale).repl);
    const actions: ReplAction[] = [
      { type: "RUN_START" },
      { type: "TOOL_START", toolUseId: "t1", toolName: "cron_create" },
      { type: "SYSTEM_MESSAGE", text: USER[locale].warn, severity: "warning", toolResultText: EN_WARN },
      { type: "SYSTEM_MESSAGE", text: USER[locale].note, severity: "info", toolResultText: `ℹ️ ${EN_NOTE}` },
      { type: "TOOL_DONE", toolUseId: "t1", isError: false, output: `✅ Scheduled (id: cron:1)\n${EN_WARN}\nℹ️ ${EN_NOTE}` },
    ];
    const state = actions.reduce(reducer, initialState());
    const screen = state.entries
      .map((entry) => renderToString(React.createElement(ChatEntryRow, { entry, earlierAttemptLabel: cliText("ko").repl.toolEarlierAttempt }), { columns: 200 }))
      .join("\n");

    expect(count(screen, USER[locale].warn)).toBe(1);
    expect(count(screen, USER[locale].note)).toBe(1);
    expect(screen).toContain("Scheduled (id: cron:1)");
    expect(screen).not.toContain("ℹ️ ");
    if (locale === "ko") expect(screen).not.toContain("Pre-check");
  });
});

describe("대화 화면 전체", () => {
  const props = (locale: "ko" | "en") => ({
    emitter: new EventEmitter<ReplEvents>(),
    onSendMessage: vi.fn(),
    onShellCommand: vi.fn(),
    onRespondPermission: vi.fn(),
    onFetchModels: vi.fn(),
    onSetModel: vi.fn(),
    onAbort: vi.fn(),
    onExit: vi.fn(),
    slashHandler: new SlashCommandHandler(cliText(locale).slash),
    model: "claude-x",
    sessionKey: "project:main:cli:main",
    version: "0.1.0",
    locale,
  });

  it("L-19 영어 설정의 첫 화면에 한글이 없다", () => {
    const out = renderToString(React.createElement(ReplApp, props("en")), { columns: 120 });
    expect(out.trim()).not.toBe("");
    expect(HANGUL.test(out)).toBe(false);
  });

  it("L-20 언어는 필수 인자다 — 빠뜨리면 컴파일되지 않는다", () => {
    const { locale: _locale, ...withoutLocale } = props("en");
    // @ts-expect-error locale 이 없으면 ReplApp 을 만들 수 없다
    React.createElement(ReplApp, withoutLocale);
    // @ts-expect-error 문구 없이 슬래시 핸들러를 만들 수 없다
    const makeHandler = () => new SlashCommandHandler();
    // @ts-expect-error 언어 없이 클라이언트를 만들 수 없다
    const makeClient = () => new WsReplClient();
    const makeRenderer = () =>
      // @ts-expect-error locale 이 없으면 렌더러를 만들 수 없다
      new InkRenderer({ onInput: vi.fn(), onPermissionRespond: vi.fn(), onFetchModels: vi.fn(), onSetModel: vi.fn(), onAbort: vi.fn(), onShellCommand: vi.fn(), onExit: vi.fn() });
    expect([makeHandler, makeClient, makeRenderer]).toHaveLength(3);
  });
});

describe("T-337 문구 파일을 거치지 않던 줄 — 경고·배너·생각 중", () => {
  const warning = (level: "none" | "warn" | "danger", percentRemaining: number) => ({
    level,
    occupiedTokens: 0,
    windowTokens: 0,
    percentUsed: 100 - percentRemaining,
    percentRemaining,
  });

  it("C-1 새 문구가 두 언어에 있고 언어를 따른다", () => {
    for (const [locale, text] of LOCALES) {
      const values = [text.banner.tagline, text.repl.thinking, ...Object.values(setupLabels(locale))];
      for (const value of values) {
        expect(value, locale).not.toBe("");
        expect(HANGUL.test(value), `${locale}: ${value}`).toBe(locale === "ko");
      }
    }
  });

  it("C-2 경고 템플릿에 퍼센트가 들어가고 자리표시자가 남지 않는다", () => {
    for (const [locale, text] of LOCALES) {
      const line = text.contextWarning(37);
      expect(line).toContain("37");
      expect(line).not.toContain("{{");
      expect(HANGUL.test(line), locale).toBe(locale === "ko");
    }
  });

  it("C-3 배너 모델 템플릿에 모델 이름이 들어가고 자리표시자가 남지 않는다", () => {
    for (const [, text] of LOCALES) {
      const line = text.banner.model("claude-x");
      expect(line).toContain("claude-x");
      expect(line).not.toContain("{{");
    }
  });

  it("W-1·W-2 경고 줄은 퍼센트를 그 언어 문구로 보인다", () => {
    const ko = renderToString(React.createElement(TokenWarning, { warning: warning("warn", 12), text: KO }));
    const en = renderToString(React.createElement(TokenWarning, { warning: warning("danger", 12), text: EN }));
    expect(ko).toContain("12");
    expect(HANGUL.test(ko)).toBe(true);
    expect(ko).not.toMatch(/context/i);
    expect(en).toContain("12");
    expect(HANGUL.test(en)).toBe(false);
  });

  it("W-3 경고 수준이 아니면 아무것도 그리지 않는다", () => {
    for (const [, text] of LOCALES) {
      expect(renderToString(React.createElement(TokenWarning, { warning: warning("none", 100), text }))).toBe("");
    }
  });

  it("B-1·B-2 배너 태그라인·모델 줄이 언어를 따르고 명령 안내 줄은 그대로다", () => {
    const ko = renderToString(React.createElement(BannerBox, { model: "claude-x", version: "0.1.0", workspaceDir: "~/p", text: KO }));
    const en = renderToString(React.createElement(BannerBox, { model: "claude-x", version: "0.1.0", workspaceDir: "~/p", text: EN }));
    expect(ko).toContain(KO.banner.tagline);
    expect(ko).not.toContain("personal AI agent on your computer");
    expect(ko).not.toContain("model:");
    expect(ko).toContain("작업 폴더: ~/p");
    expect(HANGUL.test(en)).toBe(false);
    for (const out of [ko, en]) {
      expect(out).toContain("claude-x");
      expect(out).toContain("/help · /clear · /exit · ctrl+c");
    }
  });
});

function setupLabels(locale: "ko" | "en") {
  const { providerLabel, defaultModelLabel, channelsLabel, webSearchLabel } = setupText(locale).review;
  return { providerLabel, defaultModelLabel, channelsLabel, webSearchLabel };
}
