/**
 * U-예약 창 (T-1787, CRON-15) — 사전 점검 없이 예약을 등록할지 묻는 창의 본문·버튼·결과 줄. 진짜 grammy 와 루프백 가짜 Bot API 로
 * 서버가 받은 글을 본다.
 *
 * 문구는 글자 그대로 적는다: 화면 문구와 답의 짝(점검 없이 = `once`, 점검하고 = `deny`)이 이 파일의 관심사라, 문구 함수로
 * 비교하면 둘이 함께 뒤바뀌어도 통과한다. `cron.json` 과 경고는 도구가 만들므로 여기서 보지 않는다(E-DM).
 */
import { describe, expect, it, vi } from "vitest";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";
import { buildConfirmOptions } from "../../../../src/adapters/channels/cli/components/ConfirmDialog.js";
import { formatApprovalMessage } from "../../../../src/adapters/channels/telegram/approvals.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { parsePermissionChallengeParams } from "../../../../src/contracts/gateway/payloads.js";
import type { ApprovalRequest } from "../../../../src/contracts/security/approval.js";
import { askApproval } from "../../../helpers/telegram-approval.js";
import { connectError, DM, NEXT, OWNER, startTelegram } from "../../../helpers/telegram-fake-api-adapter.js";

const WITHOUT_CHECK = "점검 없이 등록";
const WITH_CHECK = "점검하고 등록";
const PROMPT = `매일 아침 뉴스를 모아 줘.\n${"출처와 날짜를 함께 적는다. ".repeat(20)}\n끝줄까지 보여야 한다.`;

/** 창의 마지막 줄(답하는 법, 닫힌 뒤에는 결과) 앞까지. 닫힌 뒤에도 그대로 남는다. */
const BODY = [
  "⚠️ 사전 점검 없이 예약 등록할까요? — news",
  "일정: 매일 08:00",
  `지시:\n${PROMPT}`,
  "",
  "점검은 지시가 읽는 파일과 웹을 실제로 읽어 막히는 도구를 미리 찾습니다. 점검 없이 등록하면 실행 때 막히는 도구를 미리 알 수 없고, 그 책임은 사용자에게 있습니다.",
  "",
].join("\n");

const REQUEST: ApprovalRequest = {
  kind: "cron",
  toolName: "cron_create",
  mode: "write",
  scopes: ["once"],
  cron: { project: "news", schedule: "매일 08:00", prompt: PROMPT, purpose: "skip-dry-run" },
};

async function openWindow() {
  const t = await startTelegram();
  const answer = askApproval(t.adapter, OWNER, REQUEST);
  await t.api.until("예약 창", () => t.api.visible(DM)[0] !== undefined);
  const closed = async () => {
    await t.api.until("창 닫기", () => t.api.calls("editMessageText")[0]?.outcome === "ok");
    return t.api.visible(DM)[0]!;
  };
  return { t, answer, closed };
}

describe("예약 승인 창 (CRON-15)", () => {
  it("C9 본문에 프로젝트·일정·지시 전문·점검 안내가 있고, 버튼은 둘이다", async () => {
    const { t, answer } = await openWindow();
    const window = t.api.visible(DM)[0]!;
    expect(window.text).toBe(`${BODY}\n버튼을 누르거나 yes(점검 없이 등록)/no(점검하고 등록)로 답하세요.`);
    expect(window.buttons.flat().map((b) => [b.text, b.data.split(":").at(-1)])).toEqual([
      [WITHOUT_CHECK, "once"],
      [WITH_CHECK, "deny"],
    ]);
    t.api.press(DM, WITH_CHECK);
    await answer;
  });

  it("C9 같은 글의 선택지는 CLI 에서도 같은 답이다", async () => {
    const challenge = parsePermissionChallengeParams({ command: "Register?", ...REQUEST });
    const cli = buildConfirmOptions(challenge!, cliText("ko").confirm).map((o) => [o.label, o.answer]);
    expect(cli.sort()).toEqual([
      [WITH_CHECK, "deny"],
      [WITHOUT_CHECK, "once"],
    ].sort());
  });

  it("C10 CRON-15 [점검 없이 등록]을 누르면 답은 once 이고, 버튼이 없어지고 마지막 줄만 `✅ 점검 없이 등록` 으로 바뀐다", async () => {
    const { t, answer, closed } = await openWindow();
    t.api.press(DM, WITHOUT_CHECK);
    expect(await answer).toBe("once");
    const window = await closed();
    expect(window.text).toBe(`${BODY}\n✅ 점검 없이 등록`);
    expect(window.buttons).toEqual([]);
  });

  it.each([
    ["버튼 [점검하고 등록]", (t: Awaited<ReturnType<typeof openWindow>>["t"]) => void t.api.press(DM, WITH_CHECK)],
    ["글 no", (t: Awaited<ReturnType<typeof openWindow>>["t"]) => void t.api.say(DM, "no")],
  ])("C11 CRON-15 %s 의 답은 deny 이고, 버튼이 없어지고 마지막 줄만 `🔎 점검하고 등록` 으로 바뀐다", async (_name, act) => {
    const { t, answer, closed } = await openWindow();
    act(t);
    expect(await answer).toBe("deny");
    const window = await closed();
    expect(window.text).toBe(`${BODY}\n🔎 점검하고 등록`);
    expect(window.buttons).toEqual([]);
    expect(await t.runsThroughNext()).toEqual([NEXT]); // `no` 는 답으로 쓰였고 run 이 되지 않았다
  });

  it("H5 끝나면 타이머가 진짜이고 서버가 닫혀 있으며 범위 밖 요청이 없다", async () => {
    const { t, answer } = await openWindow();
    t.api.press(DM, WITHOUT_CHECK);
    await answer;
    await t.stop();
    expect(vi.isFakeTimers()).toBe(false);
    expect(await connectError(t.api.port)).toBe("ECONNREFUSED");
    expect(t.api.unknownCalls).toEqual([]);
  });
});

describe("예약 창의 마감 줄 (T-1945)", () => {
  const T = telegramText("ko").approval;
  const update: ApprovalRequest = {
    ...REQUEST,
    toolName: "cron_update",
    cron: { project: "news", schedule: "매일 08:00", prompt: PROMPT, purpose: "skip-dry-run", action: "update" },
  };
  const lastLine = (request: ApprovalRequest, closedAs: Parameters<typeof formatApprovalMessage>[2]) =>
    formatApprovalMessage(request, T, closedAs).split("\n").at(-1);

  it.each([
    ["T1945-T1 등록", REQUEST],
    ["T1945-T2 고치기", update],
  ])("%s 점검 창이 시간 초과로 닫히면 점검하고 진행한다고 남는다", (_label, request) => {
    const body = formatApprovalMessage(request, T, "timeout");
    expect(lastLine(request, "timeout")).toBe(T.skipDryRunClosed.timeout);
    expect(body).not.toContain(T.closed.timeout);
  });

  it("T1945-T3 시간 초과가 아닌 마감의 줄은 그대로다", () => {
    expect(lastLine(REQUEST, "once")).toBe(T.skipDryRunClosed.once);
    expect(lastLine(REQUEST, "deny")).toBe(T.skipDryRunClosed.deny);
    expect(lastLine(REQUEST, "unavailable")).toBe(T.skipDryRunClosed.deny);
    expect(lastLine(REQUEST, "stopped")).toBe(T.closed.stopped);
    expect(lastLine(REQUEST, "superseded")).toBe(T.closed.superseded);
  });

  it.each<[string, ApprovalRequest]>([
    ["bash", { kind: "bash", toolName: "bash", mode: "read", scopes: ["once"], command: "ls /", accesses: [{ path: "/", mode: "read" }] }],
    ["rollback", { kind: "rollback", toolName: "rollback", mode: "write", scopes: ["once"], rollback: { project: "p", file: "memory.md", sources: ["web_fetch"], lines: ["x"], changedSince: false } }],
    ["project", { kind: "project", toolName: "project_create", mode: "write", scopes: ["once"], project: { action: "create", name: "s" } }],
  ])("T1945-T4 점검 창이 아닌 창(%s)의 시간 초과는 거부 줄 그대로다", (_kind, request) => {
    expect(lastLine(request, "timeout")).toBe(T.closed.timeout);
  });
});
