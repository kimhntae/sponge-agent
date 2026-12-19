/**
 * Telegram 승인 창 버튼의 줄 배치 (T-1858, design §5 A1~A8·B1~B6).
 *
 * 넓은 범위(폴더·도메인·읽기만) 버튼은 한 줄에 하나씩, 기본 기간은 첫 줄, 거부는 언제나 마지막 버튼.
 * B 케이스는 진짜 grammy `InlineKeyboard` 로 보낸 `reply_markup.inline_keyboard` 를 줄 그대로 읽는다.
 */
import { describe, expect, it, vi } from "vitest";
import {
  APPROVAL_CHOICES,
  APPROVAL_SCOPES,
  type ApprovalChoice,
  type ApprovalRequest,
} from "../../../../src/contracts/security/approval.js";
import { TelegramApprovals, approvalKeyboardRows } from "../../../../src/adapters/channels/telegram/approvals.js";
import { chatIdToSessionKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";

type Row = Array<ApprovalChoice | "deny">;

const BROWSER: ApprovalChoice[] = ["once", "session", "persistent", "session-domain", "persistent-domain"];
const FOLDER: ApprovalChoice[] = ["once", "session", "persistent", "session-folder", "persistent-folder"];
const READ: ApprovalChoice[] = ["once", "session-read", "persistent-read"];
const FOLDER_ONLY: ApprovalChoice[] = ["session-folder", "persistent-folder"];

/** 모든 배치가 지키는 것: 빈 줄 없음, 펼치면 입력 순서 + 거부 하나가 마지막. */
function expectOrderKept(rows: Row[], choices: readonly ApprovalChoice[]): void {
  expect(rows.every((row) => row.length > 0)).toBe(true);
  expect(rows.flat()).toEqual([...choices, "deny"]);
}

describe("approvalKeyboardRows — 줄 배치 (T-1858)", () => {
  it("A1 PM-26 브라우저 도메인 창: 기본 기간 셋이 첫 줄, 도메인 둘이 한 줄씩, 거부는 맨 아래 단독", () => {
    const rows = approvalKeyboardRows(BROWSER);
    expect(rows).toEqual([["once", "session", "persistent"], ["session-domain"], ["persistent-domain"], ["deny"]]);
    expectOrderKept(rows, BROWSER);
  });

  it("A2 PM-09 폴더 창: 폴더 둘이 순서대로 한 줄씩, 거부가 마지막 버튼", () => {
    const rows = approvalKeyboardRows(FOLDER);
    expect(rows).toEqual([["once", "session", "persistent"], ["session-folder"], ["persistent-folder"], ["deny"]]);
    expectOrderKept(rows, FOLDER);
  });

  it("A3 읽기만 창: 읽기만 둘이 한 줄씩", () => {
    const rows = approvalKeyboardRows(READ);
    expect(rows).toEqual([["once"], ["session-read"], ["persistent-read"], ["deny"]]);
    expectOrderKept(rows, READ);
  });

  it("A4 once 하나뿐인 창은 한 줄 두 버튼 그대로", () => {
    expect(approvalKeyboardRows(["once"])).toEqual([["once", "deny"]]);
  });

  it("A5 기본 기간이 없는 창(폴더만)은 빈 첫 줄 없이 폴더 한 줄씩, 거부 마지막", () => {
    const rows = approvalKeyboardRows(FOLDER_ONLY);
    expect(rows).toEqual([["session-folder"], ["persistent-folder"], ["deny"]]);
    expectOrderKept(rows, FOLDER_ONLY);
  });

  it("A6 PM-05 넓은 범위 없는 창은 기본 기간과 거부가 한 줄(오늘과 같은 모양)", () => {
    expect(approvalKeyboardRows(["once", "session"])).toEqual([["once", "session", "deny"]]);
    const plain: ApprovalChoice[] = ["once", "session", "persistent"];
    expect(approvalKeyboardRows(plain)).toEqual([[...plain, "deny"]]);
  });

  it("A7 거부만 창(선택지 없음)은 거부 하나", () => {
    expect(approvalKeyboardRows([])).toEqual([["deny"]]);
  });

  it("A8 기본 기간 하나와 폴더 하나", () => {
    expect(approvalKeyboardRows(["once", "session-folder"])).toEqual([["once"], ["session-folder"], ["deny"]]);
  });

  it("B6 기본 기간 목록(APPROVAL_SCOPES) 밖의 선택지는 종류와 무관하게 모두 한 줄씩", () => {
    const wide = APPROVAL_CHOICES.filter((choice) => !APPROVAL_SCOPES.includes(choice as never));
    expect(wide.length).toBeGreaterThan(0);
    const rows = approvalKeyboardRows([...APPROVAL_SCOPES, ...wide]);
    expect(rows[0]).toEqual([...APPROVAL_SCOPES]);
    expect(rows.slice(1, -1)).toEqual(wide.map((choice) => [choice]));
    expect(rows.at(-1)).toEqual(["deny"]);
  });
});

describe("TelegramApprovals 가 보내는 키보드의 줄 (T-1858)", () => {
  const T = telegramText("ko").approval;
  let chat = 400;

  /** 창을 열고 보낸 `inline_keyboard` 를 선택지 id 의 줄로 돌려준다. */
  async function sentRows(request: ApprovalRequest): Promise<{ rows: string[][]; labels: string[][] }> {
    const api = { sendMessage: vi.fn().mockResolvedValue({ message_id: 5 }), editMessageText: vi.fn().mockResolvedValue(true) };
    const approvals = new TelegramApprovals(api as never, undefined, telegramText("ko"));
    approvals.requestForSession(chatIdToSessionKey(++chat), request, new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const options = api.sendMessage.mock.calls[0]?.[2] as {
      reply_markup: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
    };
    const keyboard = options.reply_markup.inline_keyboard;
    return {
      rows: keyboard.map((row) => row.map((button) => button.callback_data.split(":")[2]!)),
      labels: keyboard.map((row) => row.map((button) => button.text)),
    };
  }

  it("B1 PM-26 브라우저 창: 도메인 버튼이 한 줄씩, callback 은 scopes 순서 + 거부", async () => {
    const { rows, labels } = await sentRows({
      kind: "browser",
      toolName: "browser_open",
      mode: "read",
      scopes: BROWSER,
      browser: { site: "www.cgv.co.kr", window: "anonymous", domain: "cgv.co.kr" },
    });
    expect(rows).toEqual([["once", "session", "persistent"], ["session-domain"], ["persistent-domain"], ["deny"]]);
    expect(labels[1]).toEqual([T.buttonLabel["session-domain"]]);
    expect(labels[2]).toEqual([T.buttonLabel["persistent-domain"]]);
  });

  it("B2 PM-09 폴더 창: 폴더 버튼이 한 줄씩, 거부가 마지막 버튼", async () => {
    const { rows } = await sentRows({
      kind: "path",
      toolName: "write_file",
      mode: "write",
      accesses: [{ path: "/outside/w.txt", mode: "write" }],
      scopes: FOLDER,
      folder: "/outside",
    });
    expect(rows).toEqual([["once", "session", "persistent"], ["session-folder"], ["persistent-folder"], ["deny"]]);
  });

  it("B3 예약(점검 없이 등록) 창은 한 줄에 두 버튼", async () => {
    const { rows, labels } = await sentRows({
      kind: "cron",
      toolName: "cron_create",
      mode: "write",
      scopes: ["once"],
      cron: { project: "news", schedule: "매일 08:00", prompt: "뉴스 요약", purpose: "skip-dry-run" },
    });
    expect(rows).toEqual([["once", "deny"]]);
    expect(labels).toEqual([[T.skipDryRunOnce, T.skipDryRunDeny]]);
  });

  it("B4 명령이 잘린 거부만 창은 거부 하나", async () => {
    const { rows } = await sentRows({
      kind: "bash",
      toolName: "bash",
      mode: "write",
      accesses: [{ path: "/outside/x", mode: "write" }],
      command: `echo ${"s".repeat(6000)}`,
      scopes: ["once", "session", "persistent", "session-folder", "persistent-folder"],
      folder: "/outside",
    });
    expect(rows).toEqual([["deny"]]);
  });

  it("B5 기본 기간 없이 폴더만 있는 창은 빈 줄이 없다", async () => {
    const { rows } = await sentRows({
      kind: "path",
      toolName: "write_file",
      mode: "write",
      accesses: [{ path: "/outside/w.txt", mode: "write" }],
      scopes: FOLDER_ONLY,
      folder: "/outside",
    });
    expect(rows).toEqual([["session-folder"], ["persistent-folder"], ["deny"]]);
  });
});
