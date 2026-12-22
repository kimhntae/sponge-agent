/**
 * Telegram 브라우저 승인 창 (spec PM-26, T-046 design §5 R-6 ② · PM-29, T-1471 design §5 R-3).
 */
import { describe, expect, it, vi } from "vitest";
import type { ApprovalRequest } from "../../../../src/contracts/security/approval.js";
import { TelegramApprovals, formatApprovalMessage } from "../../../../src/adapters/channels/telegram/approvals.js";
import { chatIdToSessionKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { CONFIRM_YES_TOKENS, telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";
import { TELEGRAM_MAX_MESSAGE_LENGTH } from "../../../../src/adapters/channels/telegram/split.js";

const buttons: Array<{ label: string; data: string }> = [];
vi.mock("grammy", () => ({
  InlineKeyboard: vi.fn().mockImplementation(function () {
    const kb = {
      text: (label: string, data: string) => {
        buttons.push({ label, data });
        return kb;
      },
      row: () => kb,
    };
    return kb;
  }),
}));

const withDomain: ApprovalRequest = {
  kind: "browser",
  toolName: "browser_open",
  mode: "read",
  scopes: ["once", "session", "persistent", "session-domain", "persistent-domain"],
  browser: { site: "fin.land.naver.com", window: "anonymous", domain: "naver.com" },
};
const noDomain: ApprovalRequest = {
  kind: "browser",
  toolName: "browser_open",
  mode: "read",
  scopes: ["once", "session", "persistent"],
  browser: { site: "me.github.io", window: "anonymous" },
};

/** Whether the name the line quotes is part of every choice label on screen. */
const quotesChoiceName = (line: string, labels: readonly string[]): boolean => {
  const quoted = /"([^"]+)"/.exec(line)?.[1];
  return quoted !== undefined && labels.every((label) => label.includes(quoted));
};

describe("Telegram 브라우저 승인 창 (PM-26)", () => {
  it.each(["ko", "en"] as const)("PM-26 %s: 호스트·창 종류·도메인 줄, 도메인 버튼 둘", async (locale) => {
    buttons.length = 0;
    const T = telegramText(locale).approval;
    const body = formatApprovalMessage(withDomain, T);
    expect(body).toContain(T.browserTitle("fin.land.naver.com"));
    expect(body).toContain(T.browserWindow.anonymous);
    expect(body).toContain(T.browserDomainLine("naver.com"));

    const api = { sendMessage: vi.fn().mockResolvedValue({ message_id: 5 }), editMessageText: vi.fn().mockResolvedValue(true) };
    const approvals = new TelegramApprovals(api as never, undefined, telegramText(locale));
    approvals.requestForSession(chatIdToSessionKey(77, undefined, undefined), withDomain, new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(buttons.map((b) => b.label)).toEqual([
      T.buttonLabel.once,
      T.buttonLabel.session,
      T.buttonLabel.persistent,
      T.buttonLabel["session-domain"],
      T.buttonLabel["persistent-domain"],
      T.buttonLabel.deny,
    ]);
    for (const b of buttons) expect(Buffer.byteLength(b.data)).toBeLessThanOrEqual(64);
  });

  it.each(["ko", "en"] as const)("PM-26 %s: 도메인 줄은 도메인을 싣고, 인용한 이름이 두 도메인 버튼 이름에 들어 있다", (locale) => {
    const T = telegramText(locale).approval;
    const line = T.browserDomainLine("naver.com");
    expect(line).toContain("naver.com");
    expect(quotesChoiceName(line, [T.buttonLabel["session-domain"], T.buttonLabel["persistent-domain"]])).toBe(true);
  });

  it("PM-26 선택지에 없는 이름을 인용한 줄은 불일치다", () => {
    expect(quotesChoiceName('If you press a "whole site" button', ["Session · whole domain", "Always · whole domain"])).toBe(false);
  });

  it("PM-26 도메인 후보가 없으면 도메인 줄도 버튼도 없다", async () => {
    buttons.length = 0;
    const T = telegramText("ko").approval;
    const body = formatApprovalMessage(noDomain, T);
    expect(body).toContain("me.github.io");
    expect(body).not.toContain(T.browserDomainLine("github.io"));
    const api = { sendMessage: vi.fn().mockResolvedValue({ message_id: 5 }), editMessageText: vi.fn().mockResolvedValue(true) };
    const approvals = new TelegramApprovals(api as never, undefined, telegramText("ko"));
    approvals.requestForSession(chatIdToSessionKey(77, undefined, undefined), noDomain, new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(buttons.some((b) => b.data.endsWith("-domain"))).toBe(false);
  });

  it.each(["ko", "en"] as const)("PM-26 %s: 로그인한 창 승인 요청에 창 종류가 표시된다", (locale) => {
    const T = telegramText(locale).approval;
    const body = formatApprovalMessage(
      { ...noDomain, browser: { site: "x.com", window: "logged-in" } },
      T,
    );
    expect(body).toContain(T.browserWindow["logged-in"]);
    expect(body).not.toContain(T.browserWindow.anonymous);
  });
});

const actionRequest = (
  action: "click" | "type" | "submit",
  text?: string,
): ApprovalRequest => ({
  kind: "browser-action",
  toolName: "browser_click",
  mode: "read",
  scopes: ["once"],
  browserAction: {
    site: "shop.example.com",
    action,
    element: { kind: "button", label: "주문하기" },
    ...(text !== undefined ? { text } : {}),
  },
});

describe("Telegram 행동 승인 창 (PM-29)", () => {
  it.each(["ko", "en"] as const)("PM-29 %s: 사이트·행동·요소 종류·이름표·글자가 보인다", (locale) => {
    const T = telegramText(locale).approval;
    for (const action of ["click", "type", "submit"] as const) {
      const body = formatApprovalMessage(actionRequest(action, action === "click" ? undefined : "hello"), T);
      expect(body).toContain(T.browserActionTitle[action]("shop.example.com"));
      expect(body).toContain(T.browserActionElement("button", "주문하기"));
      expect(body).toContain(T.browserActionNote);
      if (action !== "click") expect(body).toContain(T.browserActionText("hello"));
      else expect(body).not.toContain(T.browserActionText(""));
    }
  });

  it.each(["ko", "en"] as const)("PM-29 %s: 2000자 글자는 잘림 없이 전부 들어가고 한 건 한도 안이며 끝 글자만 달라도 다르다", (locale) => {
    const T = telegramText(locale).approval;
    const base = "가나다라마바사".repeat(300).slice(0, 1999);
    const bodyA = formatApprovalMessage(actionRequest("type", base + "A"), T);
    const bodyB = formatApprovalMessage(actionRequest("type", base + "B"), T);
    expect(bodyA).toContain(T.browserActionText(base + "A"));
    expect(bodyA).not.toContain("…");
    expect(bodyA.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
    expect(bodyA).not.toBe(bodyB);
  });

  it.each(["ko", "en"] as const)("PM-29 %s: 세션을 제안하는 누르기 창은 세션 안내를, 허용 중에도 묻는 창은 이유를 보인다 (T-1859 C50·C51)", (locale) => {
    const T = telegramText(locale).approval;
    const offered = formatApprovalMessage({ ...actionRequest("click"), scopes: ["once", "session"] }, T);
    expect(offered).toContain(T.browserActionSessionNote);
    expect(offered).not.toContain(T.browserActionNote);
    for (const why of ["danger-word", "no-text", "marked"] as const) {
      const body = formatApprovalMessage(
        {
          kind: "browser-action",
          toolName: "browser_click",
          mode: "read",
          scopes: ["once"],
          browserAction: { site: "shop.example.com", action: "click", element: { kind: "button", label: "결제" }, why },
        },
        T,
      );
      expect(body).toContain(T.browserActionWhy[why]);
      expect(body).toContain(T.browserActionNote);
    }
  });

  it("PM-29 세션을 제안하는 누르기 창의 버튼 첫 줄은 한 번·이 세션, 영구 없음 (T-1859 C50)", async () => {
    buttons.length = 0;
    const T = telegramText("ko").approval;
    const api = { sendMessage: vi.fn().mockResolvedValue({ message_id: 5 }), editMessageText: vi.fn().mockResolvedValue(true) };
    const approvals = new TelegramApprovals(api as never, undefined, telegramText("ko"));
    approvals.requestForSession(chatIdToSessionKey(78, undefined, undefined), { ...actionRequest("click"), scopes: ["once", "session"] }, new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(buttons.map((b) => b.label)).toEqual([T.buttonLabel.once, T.buttonLabel.session, T.buttonLabel.deny]);
  });

  it("PM-29 버튼은 한 번과 거부뿐이다 — 세션·영구·도메인 없음", async () => {
    buttons.length = 0;
    const T = telegramText("ko").approval;
    const api = { sendMessage: vi.fn().mockResolvedValue({ message_id: 5 }), editMessageText: vi.fn().mockResolvedValue(true) };
    const approvals = new TelegramApprovals(api as never, undefined, telegramText("ko"));
    approvals.requestForSession(chatIdToSessionKey(77, undefined, undefined), actionRequest("click"), new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(buttons.map((b) => b.label)).toEqual([T.buttonLabel.once, T.buttonLabel.deny]);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe("Telegram 행동 승인 창 — 프레임 안 요소 (T-1983)", () => {
  it.each(["ko", "en"] as const)("PM-29 H-03 %s: 창의 사이트가 다르면 두 사이트와 무엇이 창인지 보이고, 같으면 줄이 없다", (locale) => {
    const T = telegramText(locale).approval;
    const draw = (windowSite?: string) =>
      formatApprovalMessage({
        kind: "browser-action", toolName: "browser_click", mode: "write", scopes: ["once"],
        browserAction: { site: "m.example.com", ...(windowSite ? { windowSite } : {}), action: "click", element: { kind: "button", label: "저장" } },
      }, T);
    const line = T.browserActionFrame("m.example.com", "w.example.com");
    expect(line).toContain("m.example.com");
    expect(line).toContain("w.example.com");
    expect(draw("w.example.com").split("\n")[1]).toBe(line);
    expect(draw()).toBe(draw("w.example.com").replace(`${line}\n`, ""));
  });
});

describe("Telegram 행동 승인 창 — 지금 상태 (T-2030)", () => {
  const draw = (locale: "ko" | "en", element: { kind: string; label: string }, state?: "on" | "off" | "mixed") =>
    formatApprovalMessage(
      {
        kind: "browser-action", toolName: "browser_click", mode: "write", scopes: ["once"],
        browserAction: { site: "a.com", action: "click", element, ...(state ? { state } : {}) },
      },
      telegramText(locale).approval,
    )
      .split("\n")
      .filter((line) => line.startsWith(locale === "ko" ? "대상" : "Target"));

  it("PM-29 checkbox 를 누르는 승인 창에 지금 꺼짐이 보인다", () => {
    expect(draw("ko", { kind: "switch", label: "알림" }, "off")).toEqual(['대상 (지금 꺼짐): switch "알림"']);
    expect(draw("ko", { kind: "switch", label: "알림" }, "on")).toEqual(['대상 (지금 켜짐): switch "알림"']);
    expect(draw("ko", { kind: "switch", label: "알림" }, "mixed")).toEqual(['대상 (지금 일부 켜짐): switch "알림"']);
    expect(draw("en", { kind: "switch", label: "Alerts" }, "off")).toEqual(['Target (now off): switch "Alerts"']);
  });

  it.each([
    ["ko", "지금 켜짐", "대상"],
    ["en", "now on", "Target"],
  ] as const)("PM-29 %s: 이름표와 종류의 글은 상태 자리(콜론 앞)를 흉내 내지 못한다", (locale, forged, head) => {
    const evil = { kind: `switch (${forged})`, label: `" (${forged}): "` };
    const [plain] = draw(locale, evil);
    expect(plain!.startsWith(`${head}: `)).toBe(true);
    const [off] = draw(locale, evil, "off");
    expect(off!.slice(0, off!.indexOf(":"))).not.toContain(forged);
  });
});

describe("Telegram 예약용 사이트 승인 창 (PM-30, T-2162)", () => {
  const schedule = (domain?: string): ApprovalRequest => ({
    kind: "browser",
    toolName: "cron_create",
    mode: "read",
    scopes: domain ? ["persistent", "persistent-domain"] : ["persistent"],
    browser: { site: "fin.land.naver.com", window: "anonymous", ...(domain ? { domain } : {}), purpose: "schedule" },
  });
  const KEY = chatIdToSessionKey(79, undefined, undefined);
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  async function openWindow(request: ApprovalRequest, locale: "ko" | "en" = "ko") {
    buttons.length = 0;
    const api = { sendMessage: vi.fn().mockResolvedValue({ message_id: 5 }), editMessageText: vi.fn().mockResolvedValue(true) };
    const approvals = new TelegramApprovals(api as never, undefined, telegramText(locale));
    const answer = approvals.requestForSession(KEY, request, new AbortController().signal)!;
    await tick();
    const press = (label: string): boolean => {
      const [, id, given] = buttons.find((b) => b.label === label)!.data.split(":");
      return approvals.answerButton(id!, given as never);
    };
    return { api, approvals, answer, press };
  }

  it.each([
    ["ko", "🌐 예약이 이 사이트를 열 수 있게 영구 허용할까요? — fin.land.naver.com", "버튼을 누르거나 no로 답하세요."],
    ["en", "🌐 Always allow this site so the schedule can open it? — fin.land.naver.com", "Press a button, or reply no."],
  ] as const)("PM-30 PM-26 H1·H3 %s: 제목·익명 창·도메인 줄·설명·안내, 버튼은 영구·도메인 전체·아니요", async (locale, title, hint) => {
    const T = telegramText(locale).approval;
    expect(formatApprovalMessage(schedule("naver.com"), T).split("\n")).toEqual([
      title,
      T.browserWindow.anonymous,
      T.browserDomainLine("naver.com"),
      "",
      T.browserScheduleNote,
      "",
      hint,
    ]);
    await openWindow(schedule("naver.com"), locale);
    expect(buttons.map((b) => b.label)).toEqual([T.buttonLabel.persistent, T.buttonLabel["persistent-domain"], T.browserScheduleDeny]);
  });

  it.each(["ko", "en"] as const)("PM-30 H1 %s: 설명은 저장됨·영구 승인만 엶·대화에도 적용·거부하면 막힘을 CLI 와 같은 글로 말한다", (locale) => {
    expect(telegramText(locale).approval.browserScheduleNote).toBe(cliText(locale).confirm.browserScheduleNote);
  });

  it("PM-30 H2 도메인 후보가 없으면 버튼 둘, 도메인 줄 없음", async () => {
    const T = telegramText("ko").approval;
    await openWindow(schedule());
    expect(buttons.map((b) => b.label)).toEqual([T.buttonLabel.persistent, T.browserScheduleDeny]);
    expect(formatApprovalMessage(schedule(), T)).not.toContain("naver.com 아래");
  });

  it.each(["persistent", "persistent-domain", "deny"] as const)("PM-30 H4 %s 버튼 → 그 답으로 풀리고 닫힌 줄도 같다", async (given) => {
    const T = telegramText("ko").approval;
    const w = await openWindow(schedule("naver.com"));
    expect(w.press(given === "deny" ? T.browserScheduleDeny : T.buttonLabel[given])).toBe(true);
    await expect(w.answer).resolves.toBe(given);
    await tick();
    expect((w.api.editMessageText.mock.calls[0]![2] as string).split("\n").at(-1)).toBe(T.closed[given]);
  });

  const noOnce: Array<[string, ApprovalRequest]> = [
    ["예약용 창", schedule("naver.com")],
    ["예약용이 아닌 창 (H10)", { ...noDomain, scopes: ["persistent"] }],
  ];
  it.each(noOnce)("PM-30 H6·H7·H10 %s: yes 는 답이 아니다 — 창은 그대로 열려 있고 그 뒤 버튼이 듣는다", async (_label, request) => {
    const w = await openWindow(request);
    for (const token of CONFIRM_YES_TOKENS) expect(w.approvals.answerText(KEY, token)).toBe(false);
    await tick();
    expect(w.approvals.isPending(KEY)).toBe(true);
    expect(w.api.editMessageText).not.toHaveBeenCalled();
    expect(w.press(telegramText("ko").approval.buttonLabel.persistent)).toBe(true);
    await expect(w.answer).resolves.toBe("persistent");
  });

  it("PM-30 H8 no 는 거부로 닫는다", async () => {
    const w = await openWindow(schedule());
    expect(w.approvals.answerText(KEY, "no")).toBe(true);
    await expect(w.answer).resolves.toBe("deny");
  });

  it("H9 한 번을 내는 창에서 yes 는 지금처럼 한 번이다 (회귀)", async () => {
    const w = await openWindow(noDomain);
    expect(w.approvals.answerText(KEY, "yes")).toBe(true);
    await expect(w.answer).resolves.toBe("once");
  });
});
