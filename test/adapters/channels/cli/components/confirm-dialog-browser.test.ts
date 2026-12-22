/**
 * CLI 브라우저 승인 창 (spec PM-26, T-046 design §5 R-6 ③ · PM-29, T-1471 design §5 R-3).
 */
import { PassThrough } from "node:stream";
import React from "react";
import { render as inkRender, renderToString } from "ink";
import { describe, expect, it, vi } from "vitest";
import {
  buildBrowserActionLines,
  buildBrowserLines,
  buildConfirmOptions,
  ConfirmDialog,
  ENTER_GUARD_MS,
} from "../../../../../src/adapters/channels/cli/components/ConfirmDialog.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { parsePermissionChallengeParams } from "../../../../../src/contracts/gateway/payloads.js";

const KO = cliText("ko").confirm;

const challenge = (domain?: string) =>
  parsePermissionChallengeParams({
    command: "Open fin.land.naver.com in the project browser (anonymous window)?",
    kind: "browser",
    toolName: "browser_open",
    mode: "read",
    scopes: ["once", "session", "persistent", "session-domain", "persistent-domain"],
    browser: { site: "fin.land.naver.com", window: "anonymous", ...(domain ? { domain } : {}) },
  });

/** Whether the name the line quotes is part of every choice label on screen. */
const quotesChoiceName = (line: string, labels: readonly string[]): boolean => {
  const quoted = /"([^"]+)"/.exec(line)?.[1];
  return quoted !== undefined && labels.every((label) => label.includes(quoted));
};

describe("CLI 브라우저 승인 창 (PM-26)", () => {
  it("PM-26 선택지: 한 번·세션·영구·세션 도메인·영구 도메인·거부", () => {
    expect(buildConfirmOptions(challenge("naver.com"), KO).map((o) => o.answer)).toEqual([
      "once", "session", "persistent", "session-domain", "persistent-domain", "deny",
    ]);
  });

  it("PM-26 도메인 후보가 없으면 도메인 선택지도 도메인 줄도 없다", () => {
    const c = challenge();
    expect(buildConfirmOptions(c, KO).map((o) => o.answer)).toEqual(["once", "session", "persistent", "deny"]);
    expect(buildBrowserLines(c, KO).some((line) => line.includes("naver.com"))).toBe(false);
  });

  it.each(["ko", "en"] as const)("PM-26 %s: 도메인 줄은 도메인을 싣고, 인용한 이름이 두 도메인 선택지 이름에 들어 있다", (locale) => {
    const text = cliText(locale).confirm;
    const line = text.browserDomainLine("naver.com");
    expect(line).toContain("naver.com");
    expect(quotesChoiceName(line, [text.scope["session-domain"], text.scope["persistent-domain"]])).toBe(true);
  });

  it.each(["ko", "en"] as const)("PM-26 %s: 그린 창에 호스트·창 종류·도메인이 보인다", (locale) => {
    const text = cliText(locale).confirm;
    const out = renderToString(React.createElement(ConfirmDialog, { challenge: challenge("naver.com"), onSelect: vi.fn(), text }));
    expect(out).toContain("fin.land.naver.com");
    expect(out).toContain(text.browserWindow.anonymous);
    expect(out).toContain(text.browserDomainLine("naver.com"));
    expect(out).toContain(text.scope["persistent-domain"]);
  });

  it.each(["ko", "en"] as const)("PM-26 %s: 로그인한 창 승인 요청에 창 종류가 표시된다", (locale) => {
    const text = cliText(locale).confirm;
    const c = parsePermissionChallengeParams({
      command: "Open x.com in the project browser (logged-in window)?",
      kind: "browser",
      toolName: "browser_open",
      mode: "read",
      scopes: ["once", "session", "persistent"],
      browser: { site: "x.com", window: "logged-in" },
    });
    const out = renderToString(React.createElement(ConfirmDialog, { challenge: c, onSelect: vi.fn(), text }));
    expect(out).toContain(text.browserWindow["logged-in"]);
    expect(out).not.toContain(text.browserWindow.anonymous);
  });
});

const actionChallenge = (
  action: "click" | "type" | "submit",
  extra: { text?: string; element?: { kind: string; label: string } } = {},
) =>
  parsePermissionChallengeParams({
    command: "action",
    kind: "browser-action",
    toolName: "browser_click",
    mode: "read",
    scopes: ["once"],
    browserAction: {
      site: "shop.example.com",
      action,
      element: extra.element ?? { kind: "button", label: "주문하기" },
      ...(extra.text !== undefined ? { text: extra.text } : {}),
    },
  });

/** Ink wraps long text across lines; compare with the line breaks and padding removed. */
const squash = (s: string): string => s.replace(/[\s│╭╮╰╯─]+/g, "");

describe("CLI 행동 승인 창 (PM-29)", () => {
  it("PM-29 선택지는 한 번과 세션까지 — 영구·도메인 없음 (T-1859)", () => {
    expect(buildConfirmOptions(actionChallenge("click"), KO).map((o) => o.answer)).toEqual(["once", "deny"]);
    const wide = parsePermissionChallengeParams({
      command: "action",
      kind: "browser-action",
      scopes: ["once", "session", "persistent", "session-domain"],
      browserAction: { site: "a.com", action: "click", element: { kind: "button", label: "x" } },
    });
    expect(buildConfirmOptions(wide, KO).map((o) => o.answer)).toEqual(["once", "session", "deny"]);
  });

  it.each(["ko", "en"] as const)("PM-29 %s: 세션을 제안하는 누르기 창은 세션 선택지와 세션 안내를 보인다 (T-1859 C53·C54)", (locale) => {
    const text = cliText(locale).confirm;
    const offered = parsePermissionChallengeParams({
      command: "action",
      kind: "browser-action",
      scopes: ["once", "session"],
      browserAction: { site: "a.com", action: "click", element: { kind: "button", label: "다음" } },
    });
    const options = buildConfirmOptions(offered, text);
    expect(options.map((o) => o.answer)).toEqual(["once", "session", "deny"]);
    expect(options[1]?.label).toBe(text.scope.session);
    const lines = buildBrowserActionLines(offered, text);
    expect(lines).toContain(text.browserActionSessionNote);
    expect(lines).not.toContain(text.browserActionNote);
  });

  it.each(["ko", "en"] as const)("PM-29 %s: 세션 허용 중에도 묻는 창은 이유 한 줄을 보이고 세션 선택지가 없다 (T-1859 C53)", (locale) => {
    const text = cliText(locale).confirm;
    for (const why of ["danger-word", "no-text", "marked"] as const) {
      const asked = parsePermissionChallengeParams({
        command: "action",
        kind: "browser-action",
        scopes: ["once"],
        browserAction: { site: "a.com", action: "click", element: { kind: "button", label: "결제" }, why },
      });
      expect(buildConfirmOptions(asked, text).map((o) => o.answer)).toEqual(["once", "deny"]);
      const lines = buildBrowserActionLines(asked, text);
      expect(lines).toContain(text.browserActionWhy[why]);
      expect(lines).toContain(text.browserActionNote);
    }
  });

  it.each(["ko", "en"] as const)("PM-29 %s: 사이트·행동·요소 종류·이름표가 보인다", (locale) => {
    const text = cliText(locale).confirm;
    for (const action of ["click", "type", "submit"] as const) {
      const out = renderToString(
        React.createElement(ConfirmDialog, { challenge: actionChallenge(action, action === "click" ? {} : { text: "hello" }), onSelect: vi.fn(), text }),
      );
      expect(out).toContain(text.browserActionTitle[action]("shop.example.com"));
      expect(out).toContain(text.browserActionElement("button", "주문하기"));
      expect(squash(out)).toContain(squash(text.browserActionNote));
    }
  });

  it.each(["ko", "en"] as const)("PM-29 %s: 2000자 글자는 잘림 없이 전부 보이고 끝 글자만 달라도 다르게 그려진다", (locale) => {
    const text = cliText(locale).confirm;
    const base = "가나다라마바사".repeat(300).slice(0, 1999);
    const a = base + "A";
    const b = base + "B";
    expect(a).toHaveLength(2000);
    const outA = renderToString(React.createElement(ConfirmDialog, { challenge: actionChallenge("type", { text: a }), onSelect: vi.fn(), text }));
    const outB = renderToString(React.createElement(ConfirmDialog, { challenge: actionChallenge("type", { text: b }), onSelect: vi.fn(), text }));
    expect(squash(outA)).toContain(squash(a));
    expect(squash(outB)).toContain(squash(b));
    expect(outA).not.toBe(outB);
    expect(outA).not.toContain("…");
    const lines = buildBrowserActionLines(actionChallenge("type", { text: a }), text).join("\n");
    expect(lines).toContain(a);
    expect(lines).not.toContain("…");
  });
});

describe("CLI 행동 승인 창 — 프레임 안 요소 (T-1983)", () => {
  it.each(["ko", "en"] as const)("PM-29 H-03 %s: 창의 사이트가 다르면 두 사이트와 무엇이 창인지 보이고, 같으면 줄이 없다", (locale) => {
    const text = cliText(locale).confirm;
    const draw = (windowSite?: string) => {
      const c = parsePermissionChallengeParams({
        command: "x", kind: "browser-action", toolName: "browser_click", mode: "write", scopes: ["once"],
        browserAction: { site: "m.example.com", ...(windowSite ? { windowSite } : {}), action: "click", element: { kind: "button", label: "저장" } },
      });
      return { lines: buildBrowserActionLines(c, text), out: renderToString(React.createElement(ConfirmDialog, { challenge: c, onSelect: vi.fn(), text }), { columns: 200 }) };
    };
    const framed = draw("w.example.com");
    expect(framed.lines[0]).toBe(text.browserActionFrame("m.example.com", "w.example.com"));
    for (const site of ["m.example.com", "w.example.com"]) expect(framed.out).toContain(site);
    expect(draw().lines).toEqual(framed.lines.slice(1));
  });
});

describe("CLI 행동 승인 창 — 지금 상태 (T-2030)", () => {
  const draw = (locale: "ko" | "en", element: { kind: string; label: string }, state?: "on" | "off" | "mixed") => {
    const c = parsePermissionChallengeParams({
      command: "x", kind: "browser-action", toolName: "browser_click", mode: "write", scopes: ["once"],
      browserAction: { site: "a.com", action: "click", element, ...(state ? { state } : {}) },
    });
    return buildBrowserActionLines(c, cliText(locale).confirm)[0];
  };

  it("PM-29 checkbox 를 누르는 승인 창에 지금 꺼짐이 보인다", () => {
    expect(draw("ko", { kind: "switch", label: "알림" }, "off")).toBe('대상 (지금 꺼짐): switch "알림"');
    expect(draw("ko", { kind: "switch", label: "알림" }, "on")).toBe('대상 (지금 켜짐): switch "알림"');
    expect(draw("ko", { kind: "switch", label: "알림" }, "mixed")).toBe('대상 (지금 일부 켜짐): switch "알림"');
    expect(draw("en", { kind: "switch", label: "Alerts" }, "off")).toBe('Target (now off): switch "Alerts"');
  });

  it.each([
    ["ko", "지금 켜짐", "대상"],
    ["en", "now on", "Target"],
  ] as const)("PM-29 %s: 이름표와 종류의 글은 상태 자리(콜론 앞)를 흉내 내지 못한다", (locale, forged, head) => {
    const evil = { kind: `switch (${forged})`, label: `" (${forged}): "` };
    expect(draw(locale, evil)!.startsWith(`${head}: `)).toBe(true);
    const off = draw(locale, evil, "off")!;
    expect(off.slice(0, off.indexOf(":"))).not.toContain(forged);
  });
});

/** 가짜 stdin 에 창을 띄워 키를 누른다. */
function live(element: React.ReactElement) {
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: () => void; ref: () => void; unref: () => void };
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number };
  stdout.columns = 200;
  stdout.rows = 40;
  let last = "";
  stdout.on("data", (chunk: Buffer) => {
    last = chunk.toString();
  });
  const app = inkRender(element, { stdin: stdin as never, stdout: stdout as never, patchConsole: false, debug: true });
  return { app, press: (key: string) => stdin.write(key), frame: () => last };
}

describe("CLI 예약용 사이트 승인 창 (PM-30, T-2162)", () => {
  const schedule = (domain?: string) =>
    parsePermissionChallengeParams({
      command: "x",
      kind: "browser",
      toolName: "cron_create",
      mode: "read",
      scopes: domain ? ["persistent", "persistent-domain"] : ["persistent"],
      browser: { site: "fin.land.naver.com", window: "anonymous", ...(domain ? { domain } : {}), purpose: "schedule" },
    });
  const NOTE = {
    ko: "예약은 이미 저장됐고, 영구 승인한 사이트만 엽니다. 허용하면 이 프로젝트의 대화에서도 이 사이트를 익명 창으로 묻지 않고 엽니다. \"아니요\"를 고르면 예약은 그대로 있고 이 사이트에서 막힙니다.",
    en: "The schedule is already saved, and it opens only sites you always allow. If you allow it, conversations in this project also open this site in the anonymous window without asking. If you pick \"No\", the schedule stays and is blocked at this site.",
  };
  const TITLE = {
    ko: "예약이 이 사이트를 열 수 있게 영구 허용할까요? — fin.land.naver.com",
    en: "Always allow this site so the schedule can open it? — fin.land.naver.com",
  };

  it.each(["ko", "en"] as const)("PM-30 PM-26 G1·G3 %s: 제목·익명 창·도메인 줄·설명, 선택지는 영구·도메인 전체·아니요", (locale) => {
    const text = cliText(locale).confirm;
    const c = schedule("naver.com");
    const out = renderToString(React.createElement(ConfirmDialog, { challenge: c, onSelect: vi.fn(), text }), { columns: 200 });
    expect(out).toContain(TITLE[locale]);
    expect(buildBrowserLines(c, text)).toEqual([text.browserWindow.anonymous, text.browserDomainLine("naver.com"), NOTE[locale]]);
    expect(squash(out)).toContain(squash(NOTE[locale]));
    const options = buildConfirmOptions(c, text);
    expect(options.map((o) => o.answer)).toEqual(["persistent", "persistent-domain", "deny"]);
    expect(options.map((o) => o.label)).toEqual([text.scope.persistent, text.scope["persistent-domain"], text.browserScheduleDeny]);
    for (const absent of [text.scope.once, text.scope.session, text.browserNote]) expect(out).not.toContain(absent);
  });

  it.each(["ko", "en"] as const)("PM-30 G2 %s: 도메인 후보가 없으면 선택지 둘, 도메인 줄 없음", (locale) => {
    const text = cliText(locale).confirm;
    expect(buildConfirmOptions(schedule(), text).map((o) => o.answer)).toEqual(["persistent", "deny"]);
    expect(buildBrowserLines(schedule(), text)).toEqual([text.browserWindow.anonymous, NOTE[locale]]);
  });

  it.each([
    ["첫 선택지에서 Enter", ["\r"], "persistent"],
    ["한 칸 내려 Enter", ["\u001B[B", "\r"], "persistent-domain"],
    ["Esc", ["\u001B"], "deny"],
  ] as const)("PM-30 G4 %s → %s", async (_label, keys, answer) => {
    const onSelect = vi.fn();
    const window = live(React.createElement(ConfirmDialog, { challenge: schedule("naver.com"), onSelect, text: KO }));
    try {
      await vi.waitFor(() => expect(window.frame()).toContain(TITLE.ko));
      await new Promise((resolve) => setTimeout(resolve, ENTER_GUARD_MS + 100));
      for (const key of keys) {
        window.press(key);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await vi.waitFor(() => expect(onSelect).toHaveBeenCalled());
      expect(onSelect.mock.calls.map(([given]) => given as unknown)).toEqual([answer]);
    } finally {
      window.app.unmount();
    }
  });
});
