/**
 * Telegram 승인 창 — 추정 쓰기 (T-1233, 명세 PM-08). run 20261112_t1233-bash-guess-write §5 T1~T3.
 */
import { describe, expect, it, vi } from "vitest";
import type { ApprovalRequest } from "../../../../src/contracts/security/approval.js";
import {
  APPROVAL_CALLBACK,
  TelegramApprovals,
  formatApprovalMessage,
} from "../../../../src/adapters/channels/telegram/approvals.js";
import { chatIdToSessionKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";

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

const presumed: ApprovalRequest = {
  kind: "bash",
  toolName: "bash",
  mode: "write",
  accesses: [{ path: "/o/x.json", mode: "write", basis: "presumed" }],
  command: "jq . /o/x.json",
  scopes: ["once", "session-read", "persistent-read"],
};
const clear: ApprovalRequest = {
  kind: "bash",
  toolName: "bash",
  mode: "write",
  accesses: [{ path: "/o/x", mode: "write" }],
  command: "echo hi > /o/x",
  scopes: ["once", "session", "persistent", "session-folder"],
  folder: "/o",
};

const quotedName = (line: string): string | undefined => /"([^"]+)"/.exec(line)?.[1];

/** Whether the name the line quotes is part of every button label on screen. */
const quotesChoiceName = (line: string, labels: readonly string[]): boolean => {
  const quoted = quotedName(line);
  return quoted !== undefined && labels.every((label) => label.includes(quoted));
};

describe("Telegram 승인 창 — 폴더 줄 (PM-09)", () => {
  it.each(["ko", "en"] as const)("PM-09 %s: 폴더 줄은 조건을 앞에 두고, 인용한 이름이 두 폴더 버튼 이름에 들어 있다", (locale) => {
    const T = telegramText(locale).approval;
    const line = T.folderLine("/o");
    expect(line).toContain("/o");
    expect(quotesChoiceName(line, [T.buttonLabel["session-folder"], T.buttonLabel["persistent-folder"]])).toBe(true);
    const quoted = quotedName(line)!;
    for (const label of [T.buttonLabel.once, T.buttonLabel.session, T.buttonLabel.persistent]) expect(label).not.toContain(quoted);
    expect(line.indexOf('"')).toBeLessThan(line.indexOf("/o"));
  });

  it('PM-09 Telegram 줄이 화면에 없는 "폴더 전체" 버튼을 인용하면 불일치다', () => {
    const { buttonLabel } = telegramText("ko").approval;
    const line = '📁 "폴더 전체" 버튼을 누르면: /o 아래 파일·폴더 모두';
    expect(quotesChoiceName(line, [buttonLabel["session-folder"], buttonLabel["persistent-folder"]])).toBe(false);
  });

  it.each(["ko", "en"] as const)("PM-09 %s: 본문은 평문이라 경로의 특수문자와 문구의 따옴표가 그대로 남는다", (locale) => {
    const T = telegramText(locale).approval;
    const folder = "/o/a<b&c";
    const body = formatApprovalMessage({ ...clear, folder }, T);
    expect(body).toContain(T.folderLine(folder));
    expect(body).toContain(folder);
  });
});

describe("Telegram 승인 창 — 추정 쓰기 (PM-08)", () => {
  it.each(["ko", "en"] as const)("PM-08 T1 %s: 불확실 줄, 한 번·읽기만 버튼, 폴더 줄 없음 — 버튼 답이 그대로 돌아온다", async (locale) => {
    buttons.length = 0;
    const T = telegramText(locale).approval;
    const body = formatApprovalMessage(presumed, T);
    expect(body).toContain(T.presumedWriteNote);
    expect(body).not.toContain(T.folderLine("/o"));

    const api = { sendMessage: vi.fn().mockResolvedValue({ message_id: 5 }), editMessageText: vi.fn().mockResolvedValue(true) };
    const approvals = new TelegramApprovals(api as never, undefined, telegramText(locale));
    const answered = approvals.requestForSession(chatIdToSessionKey(77, undefined, undefined), presumed, new AbortController().signal)!;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(buttons.map((b) => b.label)).toEqual([
      T.buttonLabel.once,
      T.buttonLabel["session-read"],
      T.buttonLabel["persistent-read"],
      T.buttonLabel.deny,
    ]);
    const readButton = buttons.find((b) => b.data.endsWith(":session-read"))!;
    const match = APPROVAL_CALLBACK.exec(readButton.data);
    expect(match?.[2]).toBe("session-read");
    expect(Buffer.byteLength(buttons.find((b) => b.data.endsWith(":persistent-read"))!.data)).toBeLessThanOrEqual(64);
    expect(approvals.answerButton(match![1]!, "session-read")).toBe(true);
    expect(await answered).toBe("session-read");
  });

  it("PM-08 T2 읽기만 답으로 닫힌 창은 그 결과 줄을 보인다", () => {
    const T = telegramText("ko").approval;
    expect(formatApprovalMessage(presumed, T, "session-read")).toContain(T.closed["session-read"]);
    expect(formatApprovalMessage(presumed, T, "persistent-read")).toContain(T.closed["persistent-read"]);
    expect(T.closed["session-read"]).not.toBe(T.closed.session);
  });

  it("PM-08 T3 확실한 쓰기 창은 그대로 — 불확실 줄 없음, 폴더 줄 있음", () => {
    const T = telegramText("ko").approval;
    const body = formatApprovalMessage(clear, T);
    expect(body).not.toContain(T.presumedWriteNote);
    expect(body).toContain(T.folderLine("/o"));
  });
});
