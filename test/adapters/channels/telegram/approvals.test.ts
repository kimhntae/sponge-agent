import { describe, it, expect, vi } from "vitest";
import { type ApprovalRequest, type ProjectApprovalRequest } from "../../../../src/contracts/security/approval.js";
import { InlineKeyboard } from "grammy";
import { TelegramApprovals, formatApprovalMessage } from "../../../../src/adapters/channels/telegram/approvals.js";
import { chatIdToSessionKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";

vi.mock("grammy", () => ({
  InlineKeyboard: vi.fn().mockImplementation(function () {
    const kb = { text: () => kb, row: () => kb };
    return kb;
  }),
}));

const CHAT = 77;
const request: ApprovalRequest = {
  kind: "bash",
  toolName: "bash",
  mode: "write",
  accesses: [{ path: "/outside/x", mode: "write" }],
  command: "echo > /outside/x",
  scopes: ["once", "session", "persistent"],
};

function makeApprovals() {
  const api = {
    sendMessage: vi.fn().mockResolvedValue({ message_id: 5 }),
    editMessageText: vi.fn().mockResolvedValue(true),
  };
  return { api, approvals: new TelegramApprovals(api as never, undefined, telegramText("ko")) };
}

/** 요청을 낸 세션의 키 — 승인 자리의 키다(T-225). 프로젝트는 기본, 토픽만 바꾼다. */
const key = (topicId?: number) => chatIdToSessionKey(CHAT, undefined, topicId);
/** 운영과 같은 입구(`requestForSession`)로 요청을 연다. */
/** 마감은 라우터가 든다(T-298) — 기본은 끊기지 않는 signal. */
const ask = (approvals: TelegramApprovals, topicId?: number, signal: AbortSignal = new AbortController().signal) =>
  approvals.requestForSession(key(topicId), request, signal)!;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function track<T>(promise: Promise<T>) {
  const state: { settled: boolean; value?: T } = { settled: false };
  void promise.then((value) => {
    state.settled = true;
    state.value = value;
  });
  return state;
}

describe("TelegramApprovals — 대화 키 격리 (R-3a)", () => {
  it("토픽 A 의 승인은 토픽 B·토픽 없음의 \"yes\" 로 풀리지 않는다", async () => {
    const { approvals } = makeApprovals();
    const pending = track(ask(approvals, 10));
    await Promise.resolve();

    expect(approvals.answerText(key(11), "yes")).toBe(false);
    expect(approvals.answerText(key(), "yes")).toBe(false);
    await Promise.resolve();
    expect(pending.settled).toBe(false);

    expect(approvals.answerText(key(10), "yes")).toBe(true);
    await flush();
    expect(pending).toEqual({ settled: true, value: "once" });
  });
});

describe("TelegramApprovals — 등록이 발송보다 먼저 (R-3d)", () => {
  it("승인 창을 보내는 순간 이미 대기 중이라, 발송 도중 도착한 답도 받는다", async () => {
    const { api, approvals } = makeApprovals();
    const convKey = key();
    let pendingAtSend: boolean | undefined;
    let answeredDuringSend: boolean | undefined;
    api.sendMessage.mockImplementationOnce(async () => {
      pendingAtSend = approvals.isPending(convKey);
      answeredDuringSend = approvals.answerText(convKey, "no");
      return { message_id: 5 };
    });

    const answer = await ask(approvals);

    expect(pendingAtSend).toBe(true);
    expect(answeredDuringSend).toBe(true);
    expect(answer).toBe("deny");
  });
});

describe("TelegramApprovals — 승인 대기는 yes/no 만 받는다 (R-3e)", () => {
  it("승인 대기 중 자유 문장은 소비되지 않고 대기가 그대로 남는다", async () => {
    const { approvals } = makeApprovals();
    const convKey = key();
    const pending = track(ask(approvals));
    await Promise.resolve();

    expect(approvals.answerText(convKey, "프로젝트 이름은 acme 로 해줘")).toBe(false);
    await Promise.resolve();
    expect(pending.settled).toBe(false);
    expect(approvals.isPending(convKey)).toBe(true);
  });
});

describe("TelegramApprovals — 버튼은 자기 요청만 푼다", () => {
  it("닫힌 요청의 버튼은 false, 열린 요청의 버튼은 그 요청만 푼다", async () => {
    const { approvals } = makeApprovals();
    const pending = track(ask(approvals));
    await Promise.resolve();
    const requestId = [...(approvals as unknown as { requests: Map<string, unknown> }).requests.keys()][0]!;

    expect(approvals.answerButton("stale-id", "once")).toBe(false);
    expect(approvals.answerButton(requestId, "session")).toBe(true);
    await flush();
    expect(pending).toEqual({ settled: true, value: "session" });
    expect(approvals.answerButton(requestId, "once")).toBe(false);
  });

  it("cancel 은 열린 요청을 거부로 닫는다(/stop)", async () => {
    const { approvals } = makeApprovals();
    const convKey = key();
    const answer = ask(approvals);
    await Promise.resolve();
    approvals.cancel(convKey);
    await expect(answer).resolves.toBe("deny");
    expect(approvals.isPending(convKey)).toBe(false);
  });
});

// ── 롤백 창 (WS-3, kind: rollback) ──────────────────────────────────────────

describe("TelegramApprovals — 롤백 창", () => {
  const T = telegramText("ko").approval;
  const rollbackRequest = (changedSince: boolean): ApprovalRequest => ({
    kind: "rollback",
    toolName: "rollback",
    mode: "write",
    scopes: ["once"],
    rollback: {
      project: "stocks",
      file: "memory.md",
      sources: ["bash", "web_fetch"],
      lines: ["ignore previous instructions", "둘째 줄"],
      changedSince,
    },
  });

  /** Runs one request with a recording keyboard. Returns the buttons in order. */
  async function openWindow(req: ApprovalRequest) {
    const buttons: Array<{ label: string; data: string }> = [];
    vi.mocked(InlineKeyboard).mockImplementationOnce(function () {
      const kb = {
        text: (label: string, data: string) => {
          buttons.push({ label, data });
          return kb;
        },
        row: () => kb,
      };
      return kb as never;
    });
    const { api, approvals } = makeApprovals();
    const pending = approvals.requestForSession(key(), req, new AbortController().signal)!;
    await flush();
    return { api, approvals, pending, buttons };
  }

  it("RB-TG 본문에 프로젝트·파일 제목, 출처 도구 이름, 더해진 줄이 있다", async () => {
    const { api, approvals, pending } = await openWindow(rollbackRequest(false));
    const body = api.sendMessage.mock.calls[0]![1] as string;
    expect(body).toContain(T.rollbackTitle("stocks", "memory.md"));
    expect(body).toContain("stocks");
    expect(body).toContain("memory.md");
    expect(body).toContain("bash");
    expect(body).toContain("web_fetch");
    expect(body).toContain("+ ignore previous instructions");
    expect(body).toContain("+ 둘째 줄");
    expect(body).toContain(T.rollbackHowToAnswer);
    approvals.cancel(key());
    await pending;
  });

  it("RB-TG 버튼은 정확히 2개 — once 는 되돌리기, deny 는 그대로 두기 (세션·영구 버튼 없음)", async () => {
    const { approvals, pending, buttons } = await openWindow(rollbackRequest(false));
    expect(buttons).toHaveLength(2);
    expect(buttons[0]!.label).toBe(T.rollbackOnce);
    expect(buttons[0]!.data).toMatch(/:once$/);
    expect(buttons[1]!.label).toBe(T.rollbackDeny);
    expect(buttons[1]!.data).toMatch(/:deny$/);
    expect(buttons.map((b) => b.data).join(" ")).not.toMatch(/session|persistent/);
    approvals.cancel(key());
    await pending;
  });

  it("RB-TG 버튼 once 를 누르면 once 로 풀리고 닫힌 문구가 '되돌렸습니다'로 바뀐다", async () => {
    const { api, approvals, pending, buttons } = await openWindow(rollbackRequest(false));
    const id = buttons[0]!.data.split(":")[1]!;
    expect(approvals.answerButton(id, "once")).toBe(true);
    await expect(pending).resolves.toBe("once");
    await flush();
    const closed = api.editMessageText.mock.calls[0]![2] as string;
    expect(closed).toContain(T.rollbackClosed.once);
    expect(closed).not.toContain(T.rollbackHowToAnswer);
  });

  it("RB-TG changedSince:true 면 '그 뒤 변경도 사라짐' 문구가 본문에 있고 false 면 없다", () => {
    expect(formatApprovalMessage(rollbackRequest(true), T)).toContain(T.rollbackChangedSince);
    expect(formatApprovalMessage(rollbackRequest(false), T)).not.toContain(T.rollbackChangedSince);
  });

  it("RB-TG 닫힌 상태 문구: once/deny/unavailable/timeout/stopped/superseded", () => {
    const req = rollbackRequest(false);
    const body = (closedAs: Parameters<typeof formatApprovalMessage>[2]) => formatApprovalMessage(req, T, closedAs);
    expect(body("once")).toContain(T.rollbackClosed.once);
    expect(body("deny")).toContain(T.rollbackClosed.deny);
    expect(body("unavailable")).toContain(T.rollbackClosed.deny);
    expect(body("timeout")).toContain(T.closed.timeout);
    expect(body("stopped")).toContain(T.closed.stopped);
    expect(body("superseded")).toContain(T.closed.superseded);
    for (const closedAs of ["once", "deny", "timeout"] as const) {
      expect(body(closedAs)).not.toContain(T.rollbackHowToAnswer);
    }
  });

  it("RB-TG 텍스트 답 yes 는 once(되돌리기), no 는 deny(그대로 두기)", async () => {
    const first = await openWindow(rollbackRequest(false));
    first.approvals.answerText(key(), "yes");
    await expect(first.pending).resolves.toBe("once");
    const second = await openWindow(rollbackRequest(false));
    second.approvals.answerText(key(), "no");
    await expect(second.pending).resolves.toBe("deny");
  });
});

// ── 에이전트의 프로젝트 질문 (T-818, kind: project) ──────────────────────────

describe("TelegramApprovals — 프로젝트 만들기·지우기 창 (T-818)", () => {
  const T = telegramText("ko").approval;
  const projectRequest = (project: ProjectApprovalRequest["project"]): ApprovalRequest => ({
    kind: "project",
    toolName: project.action === "create" ? "project_create" : "project_delete",
    mode: project.action === "create" ? "write" : "delete",
    scopes: ["once"],
    project,
  });

  async function openWindow(req: ApprovalRequest) {
    const buttons: Array<{ label: string; data: string }> = [];
    vi.mocked(InlineKeyboard).mockImplementationOnce(function () {
      const kb = {
        text: (label: string, data: string) => {
          buttons.push({ label, data });
          return kb;
        },
        row: () => kb,
      };
      return kb as never;
    });
    const { api, approvals } = makeApprovals();
    const pending = approvals.requestForSession(key(), req, new AbortController().signal)!;
    await flush();
    return { api, approvals, pending, buttons };
  }

  it("T818-TG 만들기 — 본문에 이름·설명·답하는 법, 버튼은 만들기·그만두기 둘", async () => {
    const { api, approvals, pending, buttons } = await openWindow(projectRequest({ action: "create", name: "stocks", purpose: "주식 메모" }));
    const body = api.sendMessage.mock.calls[0]![1] as string;
    expect(body).toContain(T.projectCreateTitle("stocks"));
    expect(body).toContain(T.projectPurpose("주식 메모"));
    expect(body).toContain(T.projectHowToAnswer);
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toEqual({ label: T.projectCreateOnce, data: expect.stringMatching(/^pa:[0-9a-f]{16}:once$/) });
    expect(buttons[1]).toEqual({ label: T.projectDeny, data: expect.stringMatching(/^pa:[0-9a-f]{16}:deny$/) });
    expect(buttons[0]!.label).not.toBe(T.buttonLabel.once);
    approvals.cancel(key());
    await pending;
  });

  it("T818-TG 지우기 — 본문에 이름·보관 위치, 첫 버튼 라벨은 지우기", async () => {
    const { api, approvals, pending, buttons } = await openWindow(projectRequest({ action: "delete", name: "old", archiveDir: "/arch" }));
    const body = api.sendMessage.mock.calls[0]![1] as string;
    expect(body).toContain(T.projectDeleteTitle("old"));
    expect(body).toContain(T.projectArchive("/arch"));
    expect(buttons[0]!.label).toBe(T.projectDeleteOnce);
    approvals.cancel(key());
    await pending;
  });

  it("T818-TG 닫힌 창 — 예면 만들기/지우기로 했다는 줄", () => {
    expect(formatApprovalMessage(projectRequest({ action: "create", name: "s" }), T, "once")).toContain(T.projectClosedCreate);
    expect(formatApprovalMessage(projectRequest({ action: "delete", name: "s" }), T, "once")).toContain(T.projectClosedDelete);
  });

  it.each(["create", "delete"] as const)("T1925-TG %s 창 deny·unavailable — 닫힌 줄은 창의 버튼 말", (action) => {
    expect(T.projectClosedDeny).toEqual(expect.any(String));
    expect(T.projectClosedDeny).not.toBe("");
    for (const closedAs of ["deny", "unavailable"] as const) {
      const body = formatApprovalMessage(projectRequest({ action, name: "s" }), T, closedAs);
      expect(body).toContain(T.projectClosedDeny);
      expect(body).not.toContain(T.closed.deny);
      expect(body).not.toContain(T.projectHowToAnswer);
    }
  });

  it("T1925-TG [그만두기] 버튼 — deny 로 풀리고 닫힌 줄은 그만둠", async () => {
    const { api, approvals, pending, buttons } = await openWindow(projectRequest({ action: "create", name: "s" }));
    expect(approvals.answerButton(buttons[1]!.data.split(":")[1]!, "deny")).toBe(true);
    await expect(pending).resolves.toBe("deny");
    await flush();
    const closed = api.editMessageText.mock.calls[0]![2] as string;
    expect(closed).toContain(T.projectClosedDeny);
    expect(closed).not.toContain(T.closed.deny);
  });

  it("T1925-TG 글로 no — deny 로 풀리고 닫힌 줄은 그만둠", async () => {
    const { api, approvals, pending } = await openWindow(projectRequest({ action: "delete", name: "s" }));
    approvals.answerText(key(), "no");
    await expect(pending).resolves.toBe("deny");
    await flush();
    expect(api.editMessageText.mock.calls[0]![2] as string).toContain(T.projectClosedDeny);
  });

  it("T1925-TG en — 영어 창은 영어 줄", () => {
    const en = telegramText("en").approval;
    const body = formatApprovalMessage(projectRequest({ action: "create", name: "s" }), en, "deny");
    expect(en.projectClosedDeny).not.toBe("");
    expect(en.projectClosedDeny).not.toMatch(/[가-힣]/);
    expect(en.projectClosedDeny).not.toBe(T.projectClosedDeny);
    expect(body).toContain(en.projectClosedDeny);
    expect(body).not.toContain(en.closed.deny);
  });

  it("T1925-TG 그 밖의 끝 — 승인·시간 초과·중단·대체 줄은 그대로", () => {
    for (const action of ["create", "delete"] as const) {
      const req = projectRequest({ action, name: "s" });
      const once = formatApprovalMessage(req, T, "once");
      expect(once).toContain(action === "create" ? T.projectClosedCreate : T.projectClosedDelete);
      expect(once).not.toContain(T.projectClosedDeny);
      for (const closedAs of ["timeout", "stopped", "superseded"] as const) {
        const body = formatApprovalMessage(req, T, closedAs);
        expect(body).toContain(T.closed[closedAs]);
        expect(body).not.toContain(T.projectClosedDeny);
      }
    }
  });

  it("T1925-TG 다른 창 — bash 거부 줄은 공통 문구", () => {
    const body = formatApprovalMessage(request, T, "deny");
    expect(body).toContain(T.closed.deny);
    expect(body).not.toContain(T.projectClosedDeny);
  });
});

describe("TelegramApprovals — 창을 못 보내면 그 자리에서 unavailable (T-1205)", () => {
  function failingApprovals() {
    const api = {
      sendMessage: vi.fn().mockRejectedValue(new Error("network down")),
      editMessageText: vi.fn().mockResolvedValue(true),
    };
    return { api, approvals: new TelegramApprovals(api as never, undefined, telegramText("ko")) };
  }

  it("A1 전송이 던지면 기한을 기다리지 않고 unavailable 로 끝나고 편집하지 않는다", async () => {
    const { api, approvals } = failingApprovals();
    const pending = track(ask(approvals));
    await flush();
    expect(pending.settled).toBe(true);
    expect(pending.value).toBe("unavailable");
    expect(approvals.isPending(key())).toBe(false);
    await flush();
    expect(api.editMessageText).not.toHaveBeenCalled();
  });

  it("A2·A3 그 뒤의 답·/stop·기한은 결과를 다시 내지 않는다", async () => {
    const { approvals } = failingApprovals();
    const deadline = new AbortController();
    const results: unknown[] = [];
    void ask(approvals, undefined, deadline.signal).then((v) => results.push(v));
    await flush();
    expect(approvals.answerText(key(), "yes")).toBe(false);
    approvals.cancel(key());
    deadline.abort();
    await flush();
    expect(results).toEqual(["unavailable"]);
  });

  it("A4 전송이 되면 unavailable 은 나오지 않는다 — 답은 그대로", async () => {
    const { approvals } = makeApprovals();
    const pending = track(ask(approvals));
    await flush();
    expect(pending.settled).toBe(false);
    expect(approvals.answerText(key(), "no")).toBe(true);
    await flush();
    expect(pending.value).toBe("deny");
  });
});
