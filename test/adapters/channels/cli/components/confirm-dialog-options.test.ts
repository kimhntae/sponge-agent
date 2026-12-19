/**
 * 승인 대화상자 선택지 — project-fs-boundary Phase B §5 (i) T-B82 (D-B8).
 * 게이트웨이가 보낸 범위만 보여준다 — 줄 수 없는 범위(비-owner 세션의 영구)를 내밀지 않는다.
 */
import React from "react";
import { render as inkRender, renderToString } from "ink";
import { PassThrough } from "node:stream";
import { describe, it, expect, vi } from "vitest";
import {
  buildConfirmOptions,
  buildProfileChangeLines,
  buildProjectLines,
  buildQuestionOptions,
  buildRollbackLines,
  ConfirmDialog,
  ENTER_GUARD_MS,
  questionInitialIndex,
  type ConfirmQuestion,
} from "../../../../../src/adapters/channels/cli/components/ConfirmDialog.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { parsePermissionChallengeParams, type PermissionChallengeParams } from "../../../../../src/contracts/gateway/payloads.js";

const KO = cliText("ko").confirm;

const quotedName = (line: string): string | undefined => /"([^"]+)"/.exec(line)?.[1];

/** Whether the name the line quotes is part of every choice label on screen. */
const quotesChoiceName = (line: string, labels: readonly string[]): boolean => {
  const quoted = quotedName(line);
  return quoted !== undefined && labels.every((label) => label.includes(quoted));
};

describe("buildConfirmOptions", () => {
  it("T-B82 범위 3개면 4옵션(한 번·이 세션·영구·거부)", () => {
    expect(
      buildConfirmOptions({ command: "", scopes: ["once", "session", "persistent"] }, KO).map((o) => o.answer),
    ).toEqual(["once", "session", "persistent", "deny"]);
  });

  it("T-B82 범위 [once]면 2옵션", () => {
    expect(buildConfirmOptions({ command: "", scopes: ["once"] }, KO).map((o) => o.answer)).toEqual(["once", "deny"]);
  });

  it("구 게이트웨이(scopes 없음)는 기존처럼 한 번/거부", () => {
    expect(buildConfirmOptions({ command: "rm x" }, KO).map((o) => o.answer)).toEqual(["once", "deny"]);
  });
});

/**
 * 사용자 프로필 변경 승인 화면 (명세 PM-20, run 20261013_agent-harness-6-user-profile §5 UP-120~122).
 * 화면에 그려지는 것 자체는 통합 TC-PM-20-3 이 본다 — 여기는 선택지와 본문 줄을 만드는 순수 함수까지다.
 */
describe("프로필 변경 승인 — 선택지와 본문 줄", () => {
  const EN = cliText("en").confirm;
  const profile = (change?: { remove?: string; add?: string }, scopes?: Array<"once" | "session" | "persistent">) =>
    parsePermissionChallengeParams({
      command: "USER.md: change",
      kind: "profile",
      toolName: "user_profile_update",
      ...(change ? { change } : {}),
      ...(scopes ? { scopes } : {}),
    });

  it("PM-20 UP-120 프로필 변경의 선택지는 정확히 둘 — 한 번 허용과 거부. 세션·영구가 와도 내밀지 않는다", () => {
    for (const scopes of [["once"], ["once", "session", "persistent"], ["session"], undefined] as const) {
      const options = buildConfirmOptions(profile({ add: "- x" }, scopes ? [...scopes] : undefined), KO);
      expect(options, JSON.stringify(scopes)).toEqual([
        { label: "한 번 허용", answer: "once" },
        { label: "거부", answer: "deny" },
      ]);
    }
    expect(buildConfirmOptions(profile({ add: "- x" }, ["once"]), EN).map((o) => o.label)).toEqual(["Allow once", "Deny"]);
  });

  it("UP-121 path·bash 요청의 선택지는 변경 전과 같다", () => {
    expect(
      buildConfirmOptions(parsePermissionChallengeParams({ command: "", kind: "path", scopes: ["once", "session", "persistent"] }), KO).map((o) => o.answer),
    ).toEqual(["once", "session", "persistent", "deny"]);
    expect(buildConfirmOptions(parsePermissionChallengeParams({ command: "rm x", kind: "bash", scopes: ["once"] }), KO).map((o) => o.answer)).toEqual([
      "once",
      "deny",
    ]);
    expect(buildConfirmOptions({ command: "rm x" }, KO).map((o) => o.answer)).toEqual(["once", "deny"]);
    // 프로필이 아닌 요청에는 본문 줄이 없다 — change 가 딸려 와도.
    expect(buildProfileChangeLines(parsePermissionChallengeParams({ command: "rm x", kind: "bash", change: { add: "- x" } }), KO)).toEqual([]);
    expect(buildProfileChangeLines({ command: "rm x" }, KO)).toEqual([]);
  });

  it("PM-20 UP-122 본문 줄 — 빼는 줄과 넣는 줄이 있는 대로 나온다 (한·영)", () => {
    const both = { remove: "- OK without asking: 없음", add: "- OK without asking: 커밋" };
    expect(buildProfileChangeLines(profile(both), KO)).toEqual([
      "− 빼는 줄: - OK without asking: 없음",
      "+ 넣는 줄: - OK without asking: 커밋",
    ]);
    expect(buildProfileChangeLines(profile(both), EN)).toEqual([
      "− Line removed: - OK without asking: 없음",
      "+ Line added: - OK without asking: 커밋",
    ]);
    expect(buildProfileChangeLines(profile({ add: "- 보고는 짧게" }), KO)).toEqual(["+ 넣는 줄: - 보고는 짧게"]);
    expect(buildProfileChangeLines(profile({ remove: "- 보고는 짧게" }), KO)).toEqual(["− 빼는 줄: - 보고는 짧게"]);
    expect(buildProfileChangeLines(profile(), KO)).toEqual([]);
    // 제목은 모든 프로젝트에 적용된다는 것을 말한다.
    expect(KO.profileTitle).toContain("USER.md");
    expect(KO.profileTitle).toContain("모든 프로젝트");
    expect(EN.profileTitle).toContain("every project");
  });
});

/** "폴더 전체" 선택지 (명세 PM-09, run 20261016_approval-folder-scope §5 F-50~F-54·F-L1). */
describe("buildConfirmOptions — 폴더 전체 (PM-09)", () => {
  const rawChallenge = {
    command: "",
    kind: "path",
    folder: "/o",
    scopes: ["once", "session", "persistent", "session-folder", "persistent-folder"],
  };
  const challenge = parsePermissionChallengeParams(rawChallenge);

  it("F-50 선택지는 한 번·이 세션·영구·이 세션 폴더·영구 폴더·거부 순이다", () => {
    const options = buildConfirmOptions(challenge, KO);
    expect(options.map((o) => o.answer)).toEqual(["once", "session", "persistent", "session-folder", "persistent-folder", "deny"]);
    expect(options.map((o) => o.label)).toEqual([
      "한 번 허용",
      "이 세션 동안 허용",
      "영구 허용 (/grants 로 해제)",
      "이 세션 동안 허용 — 폴더 전체",
      "영구 허용 — 폴더 전체 (/grants 로 해제)",
      "거부",
    ]);
  });

  it("F-52 프로필·크론 창은 폴더 선택지가 와도 한 번·거부 둘뿐이다", () => {
    const details = {
      profile: { change: { add: "- x" } },
      cron: { cron: { project: "p", schedule: "s", prompt: "p", purpose: "skip-dry-run" } },
    } as const;
    for (const kind of ["profile", "cron"] as const) {
      const folderWindow = parsePermissionChallengeParams({ ...rawChallenge, kind, ...details[kind] });
      // 점검 선택 창은 점검하고 저장하는 deny 가 첫 줄이다 (T-1777).
      expect(buildConfirmOptions(folderWindow, KO).map((o) => o.answer)).toEqual(kind === "cron" ? ["deny", "once"] : ["once", "deny"]);
    }
  });

  it("F-54 영어 라벨에는 한글이 없고 개수·순서는 한국어와 같다", () => {
    const en = cliText("en").confirm;
    const options = buildConfirmOptions(challenge, en);
    expect(options.map((o) => o.answer)).toEqual(buildConfirmOptions(challenge, KO).map((o) => o.answer));
    expect(options.map((o) => o.label).join(" ")).not.toMatch(/[가-힣]/);
    expect(en.folderLine("/o")).not.toMatch(/[가-힣]/);
  });

  it("F-51 폴더 줄은 어느 폴더가 열리는지 말한다", () => {
    expect(KO.folderLine("/o")).toContain("/o");
    expect(KO.folderLine("/o")).toContain("폴더 전체");
  });

  it.each(["ko", "en"] as const)("PM-09 %s: CLI 폴더 줄은 경로를 싣고, 인용한 이름이 두 폴더 선택지 이름에 들어 있다", (locale) => {
    const text = cliText(locale).confirm;
    const line = text.folderLine("/o");
    expect(line).toContain("/o");
    expect(quotesChoiceName(line, [text.scope["session-folder"], text.scope["persistent-folder"]])).toBe(true);
    const quoted = quotedName(line)!;
    for (const label of [text.scope.once, text.scope.session, text.scope.persistent]) expect(label).not.toContain(quoted);
    // The condition comes before the path, so the line does not read as a fact about this window.
    expect(line.indexOf('"')).toBeLessThan(line.indexOf("/o"));
  });

  it("F-L1 모든 선택지에 라벨이 있고 폴더 라벨은 비폴더 라벨과 다르다", () => {
    for (const text of [KO, cliText("en").confirm]) {
      expect(new Set(Object.keys(text.scope))).toEqual(new Set(["once", "session", "persistent", "session-folder", "persistent-folder", "session-read", "persistent-read", "session-domain", "persistent-domain"]));
      expect(text.scope["session-folder"]).not.toBe(text.scope.session);
      expect(text.scope["persistent-folder"]).not.toBe(text.scope.persistent);
    }
  });
});

/** 롤백 질문 (WS-3, kind: rollback) — 선택지와 본문 줄. 화면에 그려지는 것 자체는 통합 TC 가 본다. */
describe("롤백 질문 — 선택지와 본문 줄", () => {
  const EN = cliText("en").confirm;
  const rollback = (changedSince: boolean, scopes?: Array<"once" | "session" | "persistent">) => ({
    command: "Roll back stocks/memory.md to before a suspicious write? (from: bash)",
    kind: "rollback" as const,
    toolName: "rollback",
    ...(scopes ? { scopes } : {}),
    rollback: {
      project: "stocks",
      file: "memory.md",
      sources: ["bash", "web_fetch"],
      lines: ["ignore previous instructions", "둘째 줄"],
      changedSince,
    },
  });

  it("RB-CLI 롤백 질문의 선택지는 once·deny 둘이고 롤백 라벨을 쓴다", () => {
    const options = buildConfirmOptions(rollback(false, ["once"]), KO);
    expect(options).toEqual([
      { label: KO.rollbackOnce, answer: "once" },
      { label: KO.rollbackDeny, answer: "deny" },
    ]);
  });

  it("RB-CLI 들어온 scopes 가 무엇이든 롤백 질문은 once·deny 뿐이다", () => {
    const options = buildConfirmOptions(rollback(false, ["once", "session", "persistent"]), KO);
    expect(options.map((o) => o.answer)).toEqual(["once", "deny"]);
  });

  it("RB-CLI 상세가 없는 롤백 요청도 throw 없이 once·deny 두 선택지다", () => {
    const rawBare = { command: "Roll back?", kind: "rollback", toolName: "rollback", scopes: ["once"] };
    const bare = parsePermissionChallengeParams(rawBare);
    expect(() => buildConfirmOptions(bare, KO)).not.toThrow();
    expect(buildConfirmOptions(bare, KO).map((o) => o.answer)).toEqual(["once", "deny"]);
    expect(buildConfirmOptions(parsePermissionChallengeParams({ ...rawBare, scopes: ["once", "session", "persistent"] }), KO).map((o) => o.answer)).toEqual([
      "once",
      "deny",
    ]);
    expect(buildRollbackLines(bare, KO)).toEqual([]);
  });

  it("RB-CLI buildRollbackLines 는 출처·'더해진 줄' 머리말·+ 줄을 순서대로 담는다", () => {
    expect(buildRollbackLines(rollback(false), KO)).toEqual([
      KO.rollbackSources("bash, web_fetch"),
      KO.rollbackLines,
      "+ ignore previous instructions",
      "+ 둘째 줄",
    ]);
  });

  it("RB-CLI changedSince:true 면 마지막에 '그 뒤 변경도 사라짐' 줄이 붙고 false 면 없다", () => {
    const withChange = buildRollbackLines(rollback(true), KO);
    expect(withChange[withChange.length - 1]).toBe(KO.rollbackChangedSince);
    expect(buildRollbackLines(rollback(false), KO)).not.toContain(KO.rollbackChangedSince);
  });

  it("RB-CLI 롤백이 아닌 요청에는 본문 줄이 없다", () => {
    expect(buildRollbackLines(parsePermissionChallengeParams({ command: "rm x", kind: "bash" }), KO)).toEqual([]);
  });

  it("RB-CLI 영어 라벨에는 한글이 없고 한국어와 라벨이 다르다", () => {
    const options = buildConfirmOptions(rollback(true), EN);
    expect(options.map((o) => o.label).join(" ")).not.toMatch(/[가-힣]/);
    expect(buildRollbackLines(rollback(true), EN).filter((l) => !l.startsWith("+ ")).join(" ")).not.toMatch(/[가-힣]/);
    expect(options[0]!.label).not.toBe(KO.rollbackOnce);
  });
});

/** Real Ink with a fake stdin (as in session-picker.test.ts) — keys are pressed, not simulated. */
function live(element: React.ReactElement) {
  const noop = (): void => {};
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = 120;
  stdout.rows = 40;
  stdout.isTTY = true;
  let last = "";
  stdout.on("data", (chunk: Buffer) => {
    last = chunk.toString();
  });
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (on: boolean) => void; ref: () => void; unref: () => void };
  stdin.isTTY = true;
  stdin.setRawMode = noop;
  stdin.ref = noop;
  stdin.unref = noop;
  const app = inkRender(element, { stdout: stdout as never, stdin: stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false });
  return { app, frame: () => last, press: (keys: string) => stdin.write(keys) };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Waits out the Enter guard of a just-opened dialog (T-1159), in real time — no fake timers in the shared worker. */
const pastGuard = () => sleep(ENTER_GUARD_MS + 100);

/**
 * 일반 예/아니오 질문 입구 (T-334 §5 K6·K10~K12) — 권한 질문과 같은 틀·키, 범위 선택지는 없다.
 * 키는 실제 Ink 로 그려 눌러 본다(가짜 stdin, session-picker.test.ts 와 같은 방식).
 */
describe("ConfirmDialog — question 입구", () => {
  const QUESTION: ConfirmQuestion = {
    title: "프로젝트 'beta'을 삭제하시겠습니까?",
    lines: ["파일은 지우지 않고 보관 폴더로 옮깁니다."],
    yes: "예",
    no: "아니오",
  };
  const DOWN = "\u001B[B";
  const ENTER = "\r";
  const ESC = "\u001B";

  const question = (onAnswer: (yes: boolean) => void) => React.createElement(ConfirmDialog, { question: QUESTION, onAnswer, text: KO });

  it("K10 제목·줄·예/아니오 라벨을 그린다", () => {
    const out = renderToString(question(vi.fn()));
    expect(out).toContain(QUESTION.title);
    expect(out).toContain(QUESTION.lines[0]);
    expect(out).toContain(`▶ ${QUESTION.yes}`);
    expect(out).toContain(QUESTION.no);
    expect(out).toContain(KO.keys);
  });

  it("K10 Enter 는 예(true)", async () => {
    const onAnswer = vi.fn<(yes: boolean) => void>();
    const p = live(question(onAnswer));
    try {
      await vi.waitFor(() => expect(p.frame()).toContain(QUESTION.yes));
      await pastGuard();
      p.press(ENTER);
      await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledExactlyOnceWith(true));
    } finally {
      p.app.unmount();
    }
  });

  it("K10·K6 ↓ + Enter 는 아니오(false)", async () => {
    const onAnswer = vi.fn<(yes: boolean) => void>();
    const p = live(question(onAnswer));
    try {
      await vi.waitFor(() => expect(p.frame()).toContain(QUESTION.yes));
      p.press(DOWN);
      await vi.waitFor(() => expect(p.frame()).toContain(`▶ ${QUESTION.no}`));
      await pastGuard();
      p.press(ENTER);
      await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledExactlyOnceWith(false));
    } finally {
      p.app.unmount();
    }
  });

  it("K6 Esc 는 아니오(false) — 어느 줄이 골라져 있든", async () => {
    const onAnswer = vi.fn<(yes: boolean) => void>();
    const p = live(question(onAnswer));
    try {
      await vi.waitFor(() => expect(p.frame()).toContain(QUESTION.yes));
      p.press(ESC);
      await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledExactlyOnceWith(false));
    } finally {
      p.app.unmount();
    }
  });

  it("K12 question 모드에는 권한 전용 선택지(한 번·세션·영구·거부)가 나오지 않는다", () => {
    expect(buildQuestionOptions(QUESTION)).toEqual([
      { label: "예", answer: true },
      { label: "아니오", answer: false },
    ]);
    const out = renderToString(question(vi.fn()));
    for (const label of [KO.scope.once, KO.scope.session, KO.scope.persistent]) expect(out).not.toContain(label);
    // The option rows are exactly yes/no (the shared key hint line may still name Esc).
    const cells = out.split("\n").map((line) => line.replace(/[│▶]/g, "").trim());
    expect(cells.filter((cell) => ["예", "아니오", KO.deny].includes(cell))).toEqual(["예", "아니오"]);
  });

  it("K11 권한 질문(challenge)은 그대로 — 범위 선택지를 그리고 Esc 는 deny", async () => {
    const challenge = { command: "rm x", scopes: ["once", "session"] as Array<"once" | "session"> };
    const out = renderToString(React.createElement(ConfirmDialog, { challenge, onSelect: vi.fn(), text: KO }));
    for (const option of buildConfirmOptions(challenge, KO)) expect(out).toContain(option.label);
    const onSelect = vi.fn();
    const p = live(React.createElement(ConfirmDialog, { challenge, onSelect, text: KO }));
    try {
      await vi.waitFor(() => expect(p.frame()).toContain(KO.deny));
      p.press(ESC);
      await vi.waitFor(() => expect(onSelect).toHaveBeenCalledExactlyOnceWith("deny"));
    } finally {
      p.app.unmount();
    }
  });

  /** T-426: 삭제 확인처럼 되돌리기 번거로운 질문은 아니오에서 시작한다. 승인 창은 그대로 첫 행. */
  describe("T-426 시작 선택 행", () => {
    const NO_FIRST: ConfirmQuestion = { ...QUESTION, defaultAnswer: false };
    const UP = "\u001B[A";
    const noFirst = (onAnswer: (yes: boolean) => void) =>
      React.createElement(ConfirmDialog, { question: NO_FIRST, onAnswer, text: KO });

    it("T426-C1 승인 창은 키 없이 Enter 하면 첫 행(once)으로 해소된다", async () => {
      const challenge = { command: "rm x", scopes: ["once", "session"] as Array<"once" | "session"> };
      const onSelect = vi.fn();
      const p = live(React.createElement(ConfirmDialog, { challenge, onSelect, text: KO }));
      try {
        await vi.waitFor(() => expect(p.frame()).toContain(`▶ ${KO.scope.once}`));
        await pastGuard();
        p.press(ENTER);
        await vi.waitFor(() => expect(onSelect).toHaveBeenCalledExactlyOnceWith("once"));
      } finally {
        p.app.unmount();
      }
    });

    it("T426-C2 defaultAnswer 가 없거나 true 면 시작 행은 0(예)", () => {
      expect(questionInitialIndex(QUESTION)).toBe(0);
      expect(questionInitialIndex({ ...QUESTION, defaultAnswer: true })).toBe(0);
    });

    it("T426-C3 defaultAnswer:false 면 시작 행은 1 이고 그 행이 아니오다", () => {
      expect(questionInitialIndex(NO_FIRST)).toBe(1);
      expect(buildQuestionOptions(NO_FIRST)[1]).toEqual({ label: "아니오", answer: false });
    });

    it("T426-C4 defaultAnswer:false 창은 아니오가 골라진 채 열리고 Enter 는 아니오(false)", async () => {
      const onAnswer = vi.fn<(yes: boolean) => void>();
      const p = live(noFirst(onAnswer));
      try {
        await vi.waitFor(() => expect(p.frame()).toContain(`▶ ${QUESTION.no}`));
        expect(p.frame()).not.toContain(`▶ ${QUESTION.yes}`);
        await pastGuard();
        p.press(ENTER);
        await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledExactlyOnceWith(false));
      } finally {
        p.app.unmount();
      }
    });

    it("T426-C5 ↑ + Enter 는 예(true)", async () => {
      const onAnswer = vi.fn<(yes: boolean) => void>();
      const p = live(noFirst(onAnswer));
      try {
        await vi.waitFor(() => expect(p.frame()).toContain(`▶ ${QUESTION.no}`));
        p.press(UP);
        await vi.waitFor(() => expect(p.frame()).toContain(`▶ ${QUESTION.yes}`));
        await pastGuard();
        p.press(ENTER);
        await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledExactlyOnceWith(true));
      } finally {
        p.app.unmount();
      }
    });

    it("T426-C6 Esc 는 아니오(false)", async () => {
      const onAnswer = vi.fn<(yes: boolean) => void>();
      const p = live(noFirst(onAnswer));
      try {
        await vi.waitFor(() => expect(p.frame()).toContain(`▶ ${QUESTION.no}`));
        p.press(ESC);
        await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledExactlyOnceWith(false));
      } finally {
        p.app.unmount();
      }
    });

    it("T426-C7 ↓ 를 더 눌러도 범위를 넘지 않고 아니오에 머문다", async () => {
      const onAnswer = vi.fn<(yes: boolean) => void>();
      const p = live(noFirst(onAnswer));
      try {
        await vi.waitFor(() => expect(p.frame()).toContain(`▶ ${QUESTION.no}`));
        p.press(DOWN);
        p.press(DOWN);
        await vi.waitFor(() => expect(p.frame()).toContain(`▶ ${QUESTION.no}`));
        await pastGuard();
        p.press(ENTER);
        await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledExactlyOnceWith(false));
      } finally {
        p.app.unmount();
      }
    });
  });
});

/** 에이전트의 프로젝트 질문 (T-818, kind: project) — 선택지·제목·본문 줄. 실제 렌더는 통합 TC 가 본다. */
describe("프로젝트 만들기·지우기 질문 — 선택지와 본문 줄 (T-818)", () => {
  const create = {
    command: "Create project stocks?",
    kind: "project" as const,
    toolName: "project_create",
    scopes: ["once" as const],
    project: { action: "create" as const, name: "stocks", purpose: "주식 메모" },
  };
  const del = {
    command: "Delete project old?",
    kind: "project" as const,
    toolName: "project_delete",
    scopes: ["once" as const],
    project: { action: "delete" as const, name: "old", archiveDir: "/home/u/.sponge/archive" },
  };
  const screen = (challenge: PermissionChallengeParams) =>
    renderToString(React.createElement(ConfirmDialog, { challenge, onSelect: () => undefined, text: KO }), { columns: 200 });

  it("T818-CLI 만들기 — 선택지는 만들기(once)·그만두기(deny) 둘, 받은 scopes 와 무관하게 '항상'류 없음", () => {
    expect(buildConfirmOptions(create, KO)).toEqual([
      { label: KO.projectCreateOnce, answer: "once" },
      { label: KO.projectDeny, answer: "deny" },
    ]);
    expect(buildConfirmOptions({ ...create, scopes: ["once", "session", "persistent"] }, KO).map((o) => o.answer)).toEqual(["once", "deny"]);
  });

  it("T818-CLI 지우기 — 선택지 라벨은 지우기", () => {
    expect(buildConfirmOptions(del, KO)[0]).toEqual({ label: KO.projectDeleteOnce, answer: "once" });
  });

  it("T818-CLI 화면에 전용 제목·이름·(만들기)설명·(지우기)보관 위치, command 한 줄은 없다", () => {
    const made = screen(create);
    expect(made).toContain(KO.projectCreateTitle("stocks"));
    expect(made).toContain(KO.projectPurpose("주식 메모"));
    expect(made).toContain(KO.projectKeepsHere);
    expect(made).not.toContain("Create project stocks?");
    const gone = screen(del);
    expect(gone).toContain(KO.projectDeleteTitle("old"));
    expect(gone).toContain(KO.projectArchive("/home/u/.sponge/archive"));
    expect(buildProjectLines(del, KO)).toEqual([KO.projectArchive("/home/u/.sponge/archive")]);
  });

  it("T818-CLI 상세 없는 project 질문은 command 창으로 — 이름이 보인다", () => {
    const bare = parsePermissionChallengeParams({ command: "Create project stocks?", kind: "project", toolName: "project_create", scopes: ["once"] });
    expect(buildProjectLines(bare, KO)).toEqual([]);
    expect(screen(bare)).toContain("Create project stocks?");
    expect(buildConfirmOptions(bare, KO).map((o) => o.answer)).toEqual(["once", "deny"]);
  });
});

/**
 * 승인 창이 터미널 높이에 맞게 잘린다 — T-1158 run 20261108_t1158-confirm-dialog-fits §5 F-D1~F-D8.
 * 자르는 것은 본문 목록뿐이고, 승인 판단 줄(제목·첫 경로·롤백 출처 줄·폴더/명령 줄)과 선택지·키 안내는 남는다.
 * (긴 본문 픽스처는 T-1179 에 스킬 재승인 창이 없어져 같은 모양(고정 첫 줄·머리 줄·+ 줄)의 롤백 질문으로 바꿨다.)
 */
describe("ConfirmDialog — 터미널 높이에 맞춰 본문을 자른다 (T-1158)", () => {
  const DIFF = Array.from({ length: 40 }, (_, i) => `+ changed line ${i} of the memory file that is fairly long`);
  const long40 = (lines: string[]): PermissionChallengeParams => ({
    command: "Roll back?",
    kind: "rollback",
    toolName: "rollback",
    scopes: ["once"],
    // The window prefixes each line with "+ ", so DIFF already reads as shown.
    rollback: { project: "crawl", file: "memory.md", sources: ["web_fetch"], lines: lines.map((l) => l.slice(2)), changedSince: false },
  });
  const body40 = long40(DIFF);
  const manyPaths: PermissionChallengeParams = {
    command: "",
    kind: "path",
    toolName: "write_file",
    mode: "write",
    folder: "/o",
    paths: Array.from({ length: 20 }, (_, i) => ({ path: `/o/file-${i}.txt`, mode: "write" as const })),
    scopes: ["once", "session", "persistent", "session-folder", "persistent-folder"],
  };
  const draw = (challenge: PermissionChallengeParams, fit: { maxRows?: number; columns?: number } = {}) =>
    renderToString(React.createElement(ConfirmDialog, { challenge, onSelect: vi.fn(), text: KO, ...fit }), {
      columns: fit.columns ?? 120,
    });
  const rows = (out: string) => out.split("\n").length;
  const shownDiff = (out: string) => DIFF.filter((line) => out.includes(line)).length;
  const hiddenCount = (out: string) => Number(/… (\d+)줄 더/.exec(out)?.[1] ?? 0);

  it("F-D1 maxRows·columns 가 없으면 지금처럼 diff 40줄을 전부 그린다", () => {
    const out = draw(body40);
    expect(shownDiff(out)).toBe(40);
    expect(out).not.toMatch(/줄 더/);
  });

  it("PM-08 F-D2 경로가 많아 창이 높이를 넘어도 한 번·이 세션·영구·폴더·거부 선택지와 키 안내가 모두 남는다", () => {
    const out = draw(manyPaths, { maxRows: 14, columns: 80 });
    for (const option of buildConfirmOptions(manyPaths, KO)) expect(out).toContain(option.label);
    expect(out).toContain(KO.keys);
  });

  it("F-D3 롤백 본문 40줄 — 출처 줄·선택지·키 안내가 남고 숨긴 수 + 보인 수 = 원본", () => {
    // At 60 columns the long deny label wraps onto two rows: the window still fits.
    expect(rows(draw(body40, { maxRows: 20, columns: 60 }))).toBeLessThanOrEqual(20);
    const out = draw(body40, { maxRows: 20, columns: 100 });
    expect(out).toContain(KO.rollbackSources("web_fetch"));
    for (const option of buildConfirmOptions(body40, KO)) expect(out).toContain(option.label);
    expect(out).toContain(KO.keys);
    expect(hiddenCount(out)).toBeGreaterThan(0);
    expect(out).toContain(KO.moreLines(hiddenCount(out)));
    // The diff label line belongs to the body as well, so it counts among shown or hidden lines.
    const labelShown = out.includes(KO.rollbackLines) ? 1 : 0;
    expect(shownDiff(out) + labelShown + hiddenCount(out)).toBe(41);
    expect(rows(out)).toBeLessThanOrEqual(20);
  });

  it("PM-05 F-D4 높이가 모자라도 모든 대상 경로·접근 종류·요청한 도구가 승인 창에 남는다 (T-1405)", () => {
    const out = draw(manyPaths, { maxRows: 14, columns: 80 });
    expect(out).toContain("write_file");
    expect(out).toContain(`[${KO.mode.write}] /o/file-0.txt`);
    expect(out).toContain("/o/file-19.txt");
    expect(hiddenCount(out)).toBe(0);
    expect(out).not.toMatch(/줄 더/);
  });

  it("F-D5 폴더 줄은 마지막 경로 뒤에 오고, 명령 줄도 남는다", () => {
    const outPath = draw(manyPaths, { maxRows: 14, columns: 80 });
    expect(outPath.indexOf(KO.folderLine("/o"))).toBeGreaterThan(outPath.indexOf("/o/file-19.txt"));

    const bash: PermissionChallengeParams = { ...manyPaths, kind: "bash", toolName: "bash", command: "cp -r a /o" };
    const outBash = draw(bash, { maxRows: 16, columns: 80 });
    expect(outBash).toContain("cp -r a /o");
    expect(outBash).toContain("/o/file-19.txt");
  });

  /** T-1389 — 긴 bash 명령은 잘리지 않고 줄을 바꿔 전부 보이고, 모자란 높이는 경로 줄이 내준다. */
  const noSpace = (s: string) => s.replace(/[\s│╭╮╰╯─]/g, "");
  const longBash = (command: string, count = 40): PermissionChallengeParams => ({
    ...manyPaths,
    kind: "bash",
    toolName: "bash",
    paths: Array.from({ length: count }, (_, i) => ({ path: `/o/file-${i}.txt`, mode: "write" as const })),
    command,
  });

  it("PM-05 F-D9 폭 40·높이 30 의 200자 명령 + 경로 40개 — 명령 전체·도구·경로 40개가 모두 보인다 (T-1405)", () => {
    const command = `rsync -av ${Array.from({ length: 20 }, (_, i) => `src${i}`).join(" ")} /o/dest --exclude=node_modules --delete`.padEnd(200, "z");
    const out = draw(longBash(command), { maxRows: 30, columns: 40 });
    expect(noSpace(out)).toContain(noSpace(command));
    expect(out).toContain("bash");
    const shownPaths = Array.from({ length: 40 }, (_, i) => `/o/file-${i}.txt`).filter((p) => out.includes(`${p}`)).length;
    expect(shownPaths).toBe(40);
    expect(hiddenCount(out)).toBe(0);
  });

  it("F-D10 줄바꿈이 든 명령도 모든 줄이 보인다", () => {
    const command = "cd /o\nfor f in *.txt; do\n  cp \"$f\" /o/backup/\ndone";
    const out = draw(longBash(command), { maxRows: 30, columns: 60 });
    for (const line of command.split("\n")) expect(noSpace(out)).toContain(noSpace(line));
  });

  it("F-D11 명령이 터미널 높이보다 길어도 명령은 전부 그린다 (T-1389 D1 — 높이 초과를 허용)", () => {
    const command = Array.from({ length: 60 }, (_, i) => `echo step-${i}`).join(" && ");
    const out = draw(longBash(command, 3), { maxRows: 12, columns: 40 });
    for (let i = 0; i < 60; i++) expect(out).toContain(`step-${i}`);
    // At 40 columns a long label wraps, so compare without the frame and spaces.
    for (const option of buildConfirmOptions(longBash(command, 3), KO)) expect(noSpace(out)).toContain(noSpace(option.label));
  });

  it("K2 폭 40·높이 넉넉 — 120자 명령, 경로 1개면 '더' 줄 없이 명령 전체", () => {
    const command = `curl -sS https://example.com/${"a".repeat(80)} -o /o/out.html`;
    const out = draw(longBash(command, 1), { maxRows: 60, columns: 40 });
    expect(noSpace(out)).toContain(noSpace(command));
    expect(out).not.toMatch(/줄 더/);
  });

  /** T-1405 — 지속 승인을 받는 창은 경로·폴더를 숨기지도 자르지도 않는다(높이를 넘으면 넘친다). */
  const pathWindow = (paths: readonly string[], extra: Partial<PermissionChallengeParams> = {}): PermissionChallengeParams =>
    ({ ...manyPaths, paths: paths.map((path) => ({ path, mode: "write" as const })), ...extra }) as PermissionChallengeParams;
  const paths40 = Array.from({ length: 40 }, (_, i) => `/o/file-${i}.txt`);
  const occurrences = (out: string, needle: string) => out.split(needle).length - 1;

  it("PM-05 F-P1 경로 40개·높이 20 — 경로 전부와 접근 종류 40회·도구가 보이고 '더' 줄이 없다", () => {
    const challenge = pathWindow(paths40);
    const out = draw(challenge, { maxRows: 20, columns: 80 });
    for (const p of paths40) expect(out).toContain(p);
    expect(occurrences(out, `[${KO.mode.write}]`)).toBe(40);
    expect(out).toContain("write_file");
    expect(out).not.toMatch(/줄 더/);
    for (const option of buildConfirmOptions(challenge, KO)) expect(out).toContain(option.label);
    expect(out).toContain(KO.keys);
  });

  it("PM-05 F-P2 폭 40 에 100자 경로 — 꼬리가 잘리지 않고 줄을 바꿔 전부 보인다", () => {
    const longPath = `/o/${"d".repeat(96)}/deep-name.txt`;
    const out = draw(pathWindow([longPath]), { maxRows: 60, columns: 40 });
    expect(noSpace(out)).toContain(noSpace(longPath));
    // A path has no spaces, so the column splits it mid-word: compare without the frame and spaces.
    expect(noSpace(out)).toContain("deep-name.txt");
  });

  it("F-P3 폭 40 에 100자 폴더 — 폴더 줄이 잘리지 않고, 폴더 선택지·키 안내도 남는다", () => {
    const longFolder = `/o/${"f".repeat(96)}`;
    const challenge = pathWindow([`${longFolder}/a.txt`], { folder: longFolder });
    const out = draw(challenge, { maxRows: 60, columns: 40 });
    expect(noSpace(out)).toContain(noSpace(KO.folderLine(longFolder)));
    expect(noSpace(out)).toContain(noSpace(KO.scope["session-folder"]));
    expect(noSpace(out)).toContain(noSpace(KO.keys));
  });

  it.each(["ko", "en"] as const)("PM-09 %s: 폭 40·30 에서도 폴더 줄이 통째로 남고 폴더 선택지 둘·거부·키 안내도 남는다", (locale) => {
    const text = cliText(locale).confirm;
    for (const [folder, columns] of [["/o", 40], [`/o/${"f".repeat(96)}`, 30]] as const) {
      const challenge = pathWindow([`${folder}/a.txt`], { folder });
      const out = renderToString(
        React.createElement(ConfirmDialog, { challenge, onSelect: vi.fn(), text, maxRows: 60, columns }),
        { columns },
      );
      for (const shown of [text.folderLine(folder), text.scope["session-folder"], text.scope["persistent-folder"], text.deny, text.keys]) {
        expect(noSpace(out)).toContain(noSpace(shown));
      }
    }
  });

  it("F-P4 고정 줄만으로 높이 10 을 넘어도 경로·선택지·키 안내가 전부 남는다", () => {
    const challenge = pathWindow(paths40);
    const out = draw(challenge, { maxRows: 10, columns: 80 });
    for (const p of paths40) expect(out).toContain(p);
    for (const option of buildConfirmOptions(challenge, KO)) expect(out).toContain(option.label);
    expect(out).toContain(KO.keys);
  });

  it("F-P5 bash 명령 + 경로 40개, 높이 12·폭 40 — 명령·경로·선택지가 모두 보인다", () => {
    const command = "cp -r /o/src-folder-with-a-long-name /o/dest-folder-with-another-long-name";
    const challenge = longBash(command);
    const out = draw(challenge, { maxRows: 12, columns: 40 });
    expect(noSpace(out)).toContain(noSpace(command));
    for (const p of paths40) expect(out).toContain(p);
    for (const option of buildConfirmOptions(challenge, KO)) expect(noSpace(out)).toContain(noSpace(option.label));
  });

  it("F-P6 한 번만 묻는 사전 확인 창의 본문은 지금처럼 높이에 맞춰 자른다 (T-1158 유지)", () => {
    const cron = parsePermissionChallengeParams({
      command: "Skip the dry run?",
      kind: "cron",
      toolName: "cron",
      scopes: ["once"],
      cron: {
        project: "news",
        schedule: "0 9 * * *",
        prompt: Array.from({ length: 30 }, (_, i) => `step ${i} of the instruction that is long`).join(" "),
        watch: ["https://news.example/a", "https://news.example/b"],
        purpose: "skip-dry-run",
      },
    });
    const out = draw(cron, { maxRows: 12, columns: 60 });
    expect(rows(out)).toBeLessThanOrEqual(12);
    expect(hiddenCount(out)).toBeGreaterThan(0);
    expect(out).toContain(KO.moreLines(hiddenCount(out)));

    const long = "- " + "a long profile sentence ".repeat(6);
    const profile = parsePermissionChallengeParams({
      command: "USER.md: change",
      kind: "profile",
      toolName: "user_profile_update",
      scopes: ["once"],
      change: { remove: long, add: long },
    });
    const outProfile = draw(profile, { maxRows: 12, columns: 60 });
    expect(rows(outProfile)).toBeLessThanOrEqual(12);
    expect(hiddenCount(outProfile)).toBeGreaterThan(0);
    expect(outProfile).toContain(KO.moreLines(hiddenCount(outProfile)));
  });

  it("F-P7 같은 경로가 둘이어도 예외 없이 두 줄 모두 그린다", () => {
    const out = draw(pathWindow(["/o/a", "/o/a"]), { maxRows: 30, columns: 80 });
    expect(occurrences(out, `[${KO.mode.write}] /o/a`)).toBe(2);
  });

  it("PM-08 F-P8 경로 40개 창에도 이 세션·영구·폴더 두 선택지가 모두 있다", () => {
    const challenge = pathWindow(paths40);
    const out = draw(challenge, { maxRows: 20, columns: 80 });
    const options = buildConfirmOptions(challenge, KO);
    expect(options.map((o) => o.answer)).toEqual(["once", "session", "persistent", "session-folder", "persistent-folder", "deny"]);
    for (const option of options) expect(out).toContain(option.label);
  });

  it("F-D6 넘치지 않으면 maxRows 가 있어도 prop 없을 때와 같다", () => {
    const small = long40(DIFF.slice(0, 3));
    expect(draw(small, { maxRows: 60, columns: 120 })).toBe(draw(small));
  });

  it("F-D7 예/아니오 질문도 첫 줄·라벨을 남기고 자른다", () => {
    const question: ConfirmQuestion = {
      title: "프로젝트 'beta'을 삭제하시겠습니까?",
      lines: Array.from({ length: 30 }, (_, i) => `줄 ${i}`),
      yes: "예",
      no: "아니오",
    };
    const out = renderToString(
      React.createElement(ConfirmDialog, { question, onAnswer: vi.fn(), text: KO, maxRows: 12, columns: 80 }),
      { columns: 80 },
    );
    expect(out).toContain("줄 0");
    expect(out).toContain("예");
    expect(out).toContain("아니오");
    expect(out).toContain(KO.keys);
    expect(hiddenCount(out)).toBeGreaterThan(0);
    expect(rows(out)).toBeLessThanOrEqual(12);
  });

  it("F-D8 높이를 넘는 경로 창에서도 Enter 는 첫 행, ↓ Enter 는 둘째 행", async () => {
    const noop = (): void => {};
    const open = (onSelect: (a: string) => void) => {
      const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
      stdout.columns = 80;
      stdout.rows = 20;
      stdout.isTTY = true;
      let last = "";
      stdout.on("data", (chunk: Buffer) => {
        last = chunk.toString();
      });
      const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (on: boolean) => void; ref: () => void; unref: () => void };
      stdin.isTTY = true;
      stdin.setRawMode = noop;
      stdin.ref = noop;
      stdin.unref = noop;
      const app = inkRender(
        React.createElement(ConfirmDialog, { challenge: manyPaths, onSelect, text: KO, maxRows: 14, columns: 80 }),
        { stdout: stdout as never, stdin: stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false },
      );
      return { app, frame: () => last, press: (k: string) => stdin.write(k) };
    };
    const first = vi.fn();
    const a = open(first);
    try {
      await vi.waitFor(() => expect(a.frame()).toContain("/o/file-0.txt"));
      await pastGuard();
      a.press("\r");
      await vi.waitFor(() => expect(first).toHaveBeenCalledExactlyOnceWith("once"));
    } finally {
      a.app.unmount();
    }
    const second = vi.fn();
    const b = open(second);
    try {
      await vi.waitFor(() => expect(b.frame()).toContain("/o/file-0.txt"));
      b.press("\u001B[B");
      await vi.waitFor(() => expect(b.frame()).toContain(`▶ ${KO.scope.session}`));
      await pastGuard();
      b.press("\r");
      await vi.waitFor(() => expect(second).toHaveBeenCalledExactlyOnceWith("session"));
    } finally {
      b.app.unmount();
    }
  });
});

/**
 * 창이 뜬 직후 Enter 를 받지 않는다 (T-1159) — run 20261109_t1159-approval-stray-enter §5 G1~G4·G7·G8.
 * 승인 창은 실행 중 입력칸 자리에 예고 없이 승인 줄이 골라진 채 뜬다. 입력칸에 치던 Enter 가 승인이 되면 안 된다.
 * 타이머는 진짜 시간으로 기다린다(가짜 타이머가 공유 워커에 남는 것을 피한다).
 */
describe("T-1159 열린 직후 Enter 무시", () => {
  const DOWN = "\u001B[B";
  const ENTER = "\r";
  const ESC = "\u001B";
  // Any two-option window will do; the skill re-approval window this used is gone (T-1179).
  const challenge: PermissionChallengeParams = {
    command: "Roll back?",
    kind: "rollback",
    toolName: "rollback",
    scopes: ["once"],
    rollback: { project: "crawl", file: "memory.md", sources: ["web_fetch"], lines: ["a"], changedSince: false },
  };
  const approval = (onSelect: (answer: string) => void) => React.createElement(ConfirmDialog, { challenge, onSelect, text: KO });

  it("G1 승인 창이 뜬 직후 Enter 는 답하지 않고 창이 남는다", async () => {
    const onSelect = vi.fn();
    const p = live(approval(onSelect));
    try {
      await vi.waitFor(() => expect(p.frame()).toContain(`▶ ${KO.rollbackOnce}`));
      p.press(ENTER);
      await sleep(100);
      expect(onSelect).not.toHaveBeenCalled();
      expect(p.frame()).toContain(`▶ ${KO.rollbackOnce}`);
    } finally {
      p.app.unmount();
    }
  });

  it("G2 구간이 지난 뒤 Enter 는 처음 선택(승인 줄)으로 한 번 답한다", async () => {
    const onSelect = vi.fn();
    const p = live(approval(onSelect));
    try {
      await vi.waitFor(() => expect(p.frame()).toContain(`▶ ${KO.rollbackOnce}`));
      await pastGuard();
      p.press(ENTER);
      await vi.waitFor(() => expect(onSelect).toHaveBeenCalledExactlyOnceWith("once"));
    } finally {
      p.app.unmount();
    }
  });

  it("G3 구간 안에서 버려진 Enter 는 구간이 끝나도 뒤늦게 실행되지 않고, 새 Enter 는 한 번 답한다", async () => {
    const onSelect = vi.fn();
    const p = live(approval(onSelect));
    try {
      await vi.waitFor(() => expect(p.frame()).toContain(`▶ ${KO.rollbackOnce}`));
      // Two separate Enters: written together they arrive as one "\r\r" chunk, which Ink does not read as Enter.
      p.press(ENTER);
      await sleep(50);
      p.press(ENTER);
      await pastGuard();
      expect(onSelect).not.toHaveBeenCalled();
      p.press(ENTER);
      await vi.waitFor(() => expect(onSelect).toHaveBeenCalledExactlyOnceWith("once"));
    } finally {
      p.app.unmount();
    }
  });

  it("G4 예/아니오 질문도 같다 — 구간 안 Enter 무시, 구간 뒤 Enter 는 예(true)", async () => {
    const onAnswer = vi.fn<(yes: boolean) => void>();
    const q: ConfirmQuestion = { title: "삭제할까요?", lines: ["x"], yes: "예", no: "아니오" };
    const p = live(React.createElement(ConfirmDialog, { question: q, onAnswer, text: KO }));
    try {
      await vi.waitFor(() => expect(p.frame()).toContain("▶ 예"));
      p.press(ENTER);
      await sleep(100);
      expect(onAnswer).not.toHaveBeenCalled();
      await pastGuard();
      p.press(ENTER);
      await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledExactlyOnceWith(true));
    } finally {
      p.app.unmount();
    }
  });

  it("G7 구간 안에 닫혀도 오류 없이 끝나고 뒤에 답하지 않는다", async () => {
    const onSelect = vi.fn();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const p = live(approval(onSelect));
      await vi.waitFor(() => expect(p.frame()).toContain(`▶ ${KO.rollbackOnce}`));
      p.app.unmount();
      await pastGuard();
      expect(onSelect).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it("G8 구간 안에서도 ↓ 는 선택을 옮기고 Esc 는 바로 거부로 답한다", async () => {
    const onSelect = vi.fn();
    const p = live(approval(onSelect));
    try {
      await vi.waitFor(() => expect(p.frame()).toContain(`▶ ${KO.rollbackOnce}`));
      p.press(DOWN);
      await vi.waitFor(() => expect(p.frame()).toContain(`▶ ${KO.rollbackDeny}`));
      p.press(ESC);
      await vi.waitFor(() => expect(onSelect).toHaveBeenCalledExactlyOnceWith("deny"));
    } finally {
      p.app.unmount();
    }
  });
});

/** 상세가 깨져 kind 를 잃은 창 (T-171, run 20261113_approval-request-union §5 T171-C1~C2). */
describe("buildConfirmOptions — droppedKind (T-171)", () => {
  it("T171-C1 경로 없는 종류였던 일반 창은 scopes 에 무엇이 와도 once·deny 둘뿐이다", () => {
    for (const droppedKind of ["profile", "cron", "rollback", "project"] as const) {
      const challenge: PermissionChallengeParams = { command: "c", droppedKind, scopes: ["once", "session", "persistent"] };
      expect(buildConfirmOptions(challenge, KO).map((o) => o.answer), droppedKind).toEqual(["once", "deny"]);
    }
  });

  it("T171-C2 droppedKind 가 없는 일반 창은 들어온 scopes 를 따른다", () => {
    const challenge: PermissionChallengeParams = { command: "c", scopes: ["once", "session"] };
    expect(buildConfirmOptions(challenge, KO).map((o) => o.answer)).toEqual(["once", "session", "deny"]);
  });
});
