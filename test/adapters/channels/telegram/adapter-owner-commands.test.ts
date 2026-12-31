/**
 * TelegramChannelAdapter — owner 명령: 사용자 프로필·/structure·/project·/skills.
 *
 * 공통 목·조립은 `test/helpers/telegram-grammy-mock.ts`·`telegram-adapter-harness.ts`.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { type ApprovalRequest } from "../../../../src/contracts/security/approval.js";
import type { BrowserLoginPort } from "../../../../src/contracts/browser/login-port.js";
import type { StructureReviewAdmin } from "../../../../src/contracts/projects/structure-review.js";
import type { GrantAdmin } from "../../../../src/contracts/security/path-grants.js";
import { ownerCommandText } from "../../../../src/core/commands/owner-command-text.js";
import type { ProjectRemoval } from "../../../../src/contracts/commands/owner-commands.js";
import { formatApprovalMessage } from "../../../../src/adapters/channels/telegram/approvals.js";
import type { BuiltinSkillAdmin } from "../../../../src/contracts/skills/builtin-admin.js";
import type { SkillDraftAdmin } from "../../../../src/contracts/skills/draft-admin.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { chatIdToSessionKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { botState, mockApi, mockBot, type MessageHandler } from "../../../helpers/telegram-grammy-mock.js";
import { makeAdapter, simulateMessage } from "../../../helpers/telegram-adapter-harness.js";
import { askApproval } from "../../../helpers/telegram-approval.js";

vi.mock("grammy", async () => (await import("../../../helpers/telegram-grammy-mock.js")).grammyModule);

/**
 * 사용자 프로필 변경의 표면 — 승인 메시지와 변경 알림 (명세 PM-20,
 * run 20261013_agent-harness-6-user-profile §5 UP-110~UP-114).
 *
 * 알림은 그 run 의 대화에만 간다 — 전역 리스너가 다른 대화의 run 이 낸 알림을 내 방에 보내면 정보 유출이다.
 * 다른 종류의 알림은 이 채널에서 지금처럼 전달하지 않는다.
 */
describe("TelegramChannelAdapter — 사용자 프로필 (PM-20)", () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const NOTICE = "📝 사용자 프로필(USER.md)에 적었습니다\n− 뺀 줄: - Name: 태\n+ 넣은 줄: - Name: 현태";
  const profileRequest = (change: { remove?: string; add?: string }): ApprovalRequest => ({
    kind: "profile",
    toolName: "user_profile_update",
    mode: "write",
    change,
    scopes: ["once"],
  });

  beforeEach(() => {
    botState.handler = null;
    vi.clearAllMocks();
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
    mockApi.sendMessage.mockResolvedValue({ message_id: 1 });
  });

  /** 두 대화에서 run 을 하나씩 띄우고, 어댑터가 등록한 런타임 리스너를 돌려준다. */
  async function armTwoRuns(logger?: InMemoryStructuredLogger) {
    const made = makeAdapter(logger ? { logger } : {});
    const onEventSpy = vi.spyOn(made.runtime, "onEvent");
    await made.adapter.start();
    await simulateMessage(111, "첫 대화");
    await simulateMessage(222, "둘째 대화");
    const listener = onEventSpy.mock.calls.at(-1)?.[0];
    const accept = (index: number, runId: string): void => {
      const args = made.submitSpy.mock.calls[index]?.[0] as Record<string, unknown>;
      (args["onAccepted"] as (id: string) => void)(runId);
    };
    accept(0, "run-A");
    accept(1, "run-B");
    mockApi.sendMessage.mockClear();
    const event = (runId: string, stream: string, data: unknown) =>
      ({ runId, sessionId: "s", sessionKey: "k", stream, at: new Date().toISOString(), data }) as never;
    return { ...made, listener: listener!, event };
  }

  it("PM-20 UP-110 승인 메시지 — 빼는 줄과 넣는 줄이 각각 보이고, 명령 실행 제목·셸 안내·경로 줄이 없다 (한국어)", () => {
    const text = telegramText("ko").approval;
    const body = formatApprovalMessage(
      profileRequest({ remove: "- OK without asking: 없음", add: "- OK without asking: 커밋" }),
      text,
    );
    expect(body).toBe(
      [
        "⚠️ 사용자 프로필(USER.md) 변경 승인 — 모든 프로젝트에 적용됩니다",
        "− 빼는 줄: - OK without asking: 없음",
        "+ 넣는 줄: - OK without asking: 커밋",
        "",
        "버튼을 누르거나 yes/no로 답하세요.",
      ].join("\n"),
    );
    expect(body).not.toContain("프로젝트 폴더 밖 접근 승인");
    expect(body).not.toContain("명령:");
    expect(body).not.toContain(text.onceShellNote);
    expect(body).not.toContain("user_profile_update");
    expect(body.split("\n").filter((line) => line.startsWith("•"))).toEqual([]);
  });

  it("PM-20 UP-110 넣는 줄만·빼는 줄만인 변경과 영어 화면, 닫힌 뒤의 결과 줄", () => {
    const ko = telegramText("ko").approval;
    const en = telegramText("en").approval;
    expect(formatApprovalMessage(profileRequest({ add: "- 보고는 짧게" }), ko).split("\n").slice(1, 2)).toEqual([
      "+ 넣는 줄: - 보고는 짧게",
    ]);
    expect(formatApprovalMessage(profileRequest({ remove: "- 보고는 짧게" }), ko).split("\n").slice(1, 2)).toEqual([
      "− 빼는 줄: - 보고는 짧게",
    ]);
    expect(formatApprovalMessage(profileRequest({ remove: "- a", add: "- b" }), en)).toBe(
      [
        "⚠️ Approve a change to your user profile (USER.md) — it applies to every project",
        "− Line removed: - a",
        "+ Line added: - b",
        "",
        "Press a button, or reply yes / no.",
      ].join("\n"),
    );
    // 답이 정해지면 안내 줄 자리에 결과가 온다 — 끝난 요청이 계속 답을 청하지 않는다.
    const closed = formatApprovalMessage(profileRequest({ add: "- b" }), ko, "deny").split("\n");
    expect(closed.at(-1)).toBe(ko.closed.deny);
    expect(closed).not.toContain(ko.profileHowToAnswer);
    expect(formatApprovalMessage(profileRequest({ add: "- b" }), ko, "timeout").split("\n").at(-1)).toBe(ko.closed.timeout);
  });

  it("UP-110 path·bash 요청의 승인 메시지는 변경 전 모양 그대로다", () => {
    const text = telegramText("ko").approval;
    const bash: ApprovalRequest = {
      kind: "bash",
      toolName: "bash",
      mode: "write",
      accesses: [{ path: "/o/x", mode: "write" }],
      command: "rm /o/x",
      scopes: ["once"],
    };
    expect(formatApprovalMessage(bash, text)).toBe(
      [text.title("bash", "쓰기"), "• [쓰기] /o/x", "", text.command("rm /o/x"), text.onceShellNote, "", text.howToAnswer].join("\n"),
    );
    const outside: ApprovalRequest = {
      kind: "path",
      toolName: "read_file",
      mode: "read",
      accesses: [{ path: "/o/a", mode: "read" }],
      scopes: ["once", "session", "persistent"],
    };
    expect(formatApprovalMessage(outside, text)).toBe(
      [text.title("read_file", "읽기"), "• [읽기] /o/a", "", text.howToAnswer].join("\n"),
    );
  });

  it("PM-20 UP-110 승인 요청은 그 대화에 버튼과 함께 가고, 소유자의 yes 는 한 번 허용이다", async () => {
    const OWNER = 7070;
    const { adapter } = makeAdapter({ ownerId: OWNER });
    await adapter.start();
    const request = profileRequest({ remove: "- Always ask first: 결제·삭제", add: "- Always ask first: 결제" });
    const pending = askApproval(adapter, 555, request);
    await Promise.resolve();
    await Promise.resolve();
    const [chatId, body] = mockApi.sendMessage.mock.calls.at(-1)!;
    expect(chatId).toBe(555);
    expect(body).toBe(formatApprovalMessage(request, telegramText("ko").approval));
    await simulateMessage(555, "yes", { fromId: OWNER, chatType: "private" });
    expect(await pending).toBe("once");
  });

  it("PM-20 UP-111 두 대화가 동시에 run 중일 때 알림은 그 run 의 대화에만 한 번 간다", async () => {
    const { listener, event } = await armTwoRuns();
    listener(event("run-A", "notice", { kind: "user_profile.updated", message: NOTICE, severity: "info" }));
    await settle();
    expect(mockApi.sendMessage.mock.calls).toEqual([[111, NOTICE]]);

    mockApi.sendMessage.mockClear();
    listener(event("run-B", "notice", { kind: "user_profile.updated", message: NOTICE }));
    await settle();
    expect(mockApi.sendMessage.mock.calls).toEqual([[222, NOTICE]]);
  });

  it("PM-20 UP-111 알 수 없는 run 의 알림은 어느 대화에도 가지 않는다", async () => {
    const { listener, event } = await armTwoRuns();
    listener(event("run-other", "notice", { kind: "user_profile.updated", message: NOTICE }));
    await settle();
    expect(mockApi.sendMessage).not.toHaveBeenCalled();
  });

  it("UP-112 NT-04 프로필 변경이 아닌 알림도 종류와 무관하게 전달된다 — 처음 보는 종류 포함", async () => {
    const { listener, event } = await armTwoRuns();
    const kinds = ["cron_dry_run", "cron_session_mode", "failover", "x.future"];
    for (const kind of kinds) {
      listener(event("run-A", "notice", { kind, message: `⚠️ ${kind} 알림`, severity: "warning" }));
    }
    await settle();
    // NT-08 — 온 순서대로 한 번씩.
    expect(mockApi.sendMessage.mock.calls).toEqual(kinds.map((kind) => [111, `⚠️ ${kind} 알림`]));
  });

  it("NT-02 두 대화가 동시에 run 중일 때 프로필이 아닌 알림도 그 run 의 대화에만 한 번 간다", async () => {
    const { listener, event } = await armTwoRuns();
    listener(event("run-A", "notice", { kind: "cron_dry_run", message: "⚠️ 사전 점검 경고" }));
    listener(event("run-B", "notice", { kind: "failover", message: "⚠️ 모델을 바꿉니다" }));
    await settle();
    expect(mockApi.sendMessage.mock.calls).toEqual([
      [111, "⚠️ 사전 점검 경고"],
      [222, "⚠️ 모델을 바꿉니다"],
    ]);
  });

  it("NT-03 알 수 없는 run 의 알림은 종류가 무엇이든 어느 대화에도 가지 않는다", async () => {
    const { listener, event } = await armTwoRuns();
    listener(event("run-other", "notice", { kind: "cron_dry_run", message: "⚠️ 사전 점검 경고" }));
    await settle();
    expect(mockApi.sendMessage).not.toHaveBeenCalled();
  });

  it("NT-07 심각도와 도구 결과 문구가 붙어 와도 보내는 본문은 알림 문장뿐이다", async () => {
    const { listener, event } = await armTwoRuns();
    listener(
      event("run-A", "notice", {
        kind: "cron_session_mode",
        message: "ℹ️ 세션 모드 안내",
        severity: "info",
        toolResultText: "ℹ️ session mode note for the model",
      }),
    );
    await settle();
    expect(mockApi.sendMessage.mock.calls).toEqual([[111, "ℹ️ 세션 모드 안내"]]);
  });

  it("NT-06 프로필이 아닌 알림의 HTML·마크다운 문자도 서식으로 해석되지 않는다", async () => {
    const { listener, event } = await armTwoRuns();
    const message = "⚠️ <b>굵게</b> & *별* _밑줄_ `코드` [링크](http://x)";
    listener(event("run-A", "notice", { kind: "cron_dry_run", message }));
    await settle();
    // 인자가 둘뿐이다 — parse_mode 가 없어 글자 그대로 간다.
    expect(mockApi.sendMessage.mock.calls).toEqual([[111, message]]);
  });

  it("NT-05 프로필이 아닌 알림의 전송 실패도 종류와 함께 경고 로그로 남고 본문은 남지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const { listener, event } = await armTwoRuns(logger);
    mockApi.sendMessage.mockRejectedValueOnce(new Error("telegram is down"));
    expect(() => listener(event("run-A", "notice", { kind: "cron_dry_run", message: "⚠️ 비밀스러운 경고 본문" }))).not.toThrow();
    await settle();
    const warned = logger.snapshot().filter((entry) => entry.event === "telegram.notice.send_failed");
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({ runId: "run-A", chatId: 111, kind: "cron_dry_run" });
    expect(JSON.stringify(warned)).not.toContain("비밀스러운");
  });

  it("UP-113 알림 전송이 실패하면 경고 로그를 남기고 run 은 계속된다", async () => {
    const logger = new InMemoryStructuredLogger();
    const { listener, event } = await armTwoRuns(logger);
    mockApi.sendMessage.mockRejectedValueOnce(new Error("telegram is down"));
    expect(() => listener(event("run-A", "notice", { kind: "user_profile.updated", message: NOTICE }))).not.toThrow();
    await settle();
    const warned = logger.snapshot().filter((entry) => entry.event === "telegram.notice.send_failed");
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({ runId: "run-A", chatId: 111, kind: "user_profile.updated" });
    // 로그에 프로필 내용이 남지 않는다.
    expect(JSON.stringify(warned)).not.toContain("현태");
    // 그 run 은 아직 살아 있다 — 다음 알림이 같은 대화로 간다.
    mockApi.sendMessage.mockClear();
    listener(event("run-A", "notice", { kind: "user_profile.updated", message: NOTICE }));
    await settle();
    expect(mockApi.sendMessage.mock.calls).toEqual([[111, NOTICE]]);
  });

  it("UP-114 변경 줄의 HTML·마크다운 문자는 서식으로 해석되지 않고 그대로 보인다 — 알림과 승인 메시지 둘 다", async () => {
    const tricky = "- Name: <b>굵게</b> & *별* _밑줄_ `코드` [링크](http://x)";
    const { listener, event } = await armTwoRuns();
    const message = `📝 사용자 프로필(USER.md)에 적었습니다\n+ 넣은 줄: ${tricky}`;
    listener(event("run-A", "notice", { kind: "user_profile.updated", message }));
    await settle();
    // 인자가 둘뿐이다 — parse_mode 가 없어 글자 그대로 간다.
    expect(mockApi.sendMessage.mock.calls).toEqual([[111, message]]);

    const body = formatApprovalMessage(profileRequest({ remove: tricky, add: tricky }), telegramText("ko").approval);
    expect(body).toContain(`− 빼는 줄: ${tricky}`);
    expect(body).toContain(`+ 넣는 줄: ${tricky}`);
    const OWNER = 7070;
    const { adapter } = makeAdapter({ ownerId: OWNER });
    await adapter.start();
    mockApi.sendMessage.mockClear();
    const pending = askApproval(adapter, 555, profileRequest({ remove: tricky, add: tricky }));
    await Promise.resolve();
    await Promise.resolve();
    const sent = mockApi.sendMessage.mock.calls.at(-1)!;
    expect(sent[1]).toBe(body);
    expect(JSON.stringify(sent[2] ?? {})).not.toContain("parse_mode");
    await simulateMessage(555, "no", { fromId: OWNER, chatType: "private" });
    expect(await pending).toBe("deny");
  });
});

describe("/structure (명세 WM-04, run 20261014_project-structure-review §5 P1~P8)", () => {
  const OWNER = 9311;
  const DM = 9311;
  const GROUP = -1001234;

  function makeStructure(reply: (method: string) => string = (method) => `${method}-text`) {
    const calls: Array<[string, ...unknown[]]> = [];
    const structure: StructureReviewAdmin = {
      show: (projectId) => (calls.push(["show", projectId]), reply("show")),
      apply: (projectId, numbers) => (calls.push(["apply", projectId, numbers]), reply("apply")),
      reject: (projectId) => (calls.push(["reject", projectId]), reply("reject")),
      undo: (projectId) => (calls.push(["undo", projectId]), reply("undo")),
      rename: (projectId, number, to) => (calls.push(["rename", projectId, number, to]), reply("rename")),
      usage: () => "structure-usage",
    };
    return { structure, calls };
  }
  const sentTexts = () => mockApi.sendMessage.mock.calls.map((call) => String(call[1]));

  beforeEach(() => {
    botState.handler = null;
    vi.clearAllMocks();
    mockApi.sendMessage.mockResolvedValue({ message_id: 1 });
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
  });

  it("P1 소유자 1:1 에서 네 가지가 각각 서비스의 맞는 메서드를 한 번 부르고, 돌려받은 문장을 그대로 보낸다", async () => {
    const { structure, calls } = makeStructure();
    const { adapter, submitSpy } = makeAdapter({ ownerId: OWNER, structure });
    await adapter.start();
    for (const command of ["/structure", "/structure apply", "/structure apply 1,3", "/structure reject", "/structure undo"]) {
      await simulateMessage(DM, command, { fromId: OWNER, chatType: "private" });
    }
    expect(calls).toEqual([
      ["show", "daily"],
      ["apply", "daily", undefined],
      ["apply", "daily", [1, 3]],
      ["reject", "daily"],
      ["undo", "daily"],
    ]);
    expect(sentTexts()).toEqual(["show-text", "apply-text", "apply-text", "reject-text", "undo-text"]);
    // 명령은 에이전트에게 가지 않는다.
    expect(submitSpy).not.toHaveBeenCalled();
  });

  it("P2 그룹 대화에서는 보낸 이가 소유자여도 서비스를 부르지 않고 계획도 보내지 않는다", async () => {
    const { structure, calls } = makeStructure(() => "PLAN-BODY-MARK");
    const { adapter } = makeAdapter({ ownerId: OWNER, structure });
    await adapter.start();
    await simulateMessage(GROUP, "/structure", { fromId: OWNER, chatType: "supergroup" });
    await simulateMessage(GROUP, "/structure apply 1", { fromId: OWNER, chatType: "supergroup" });
    expect(calls).toEqual([]);
    expect(sentTexts().join("\n")).not.toContain("PLAN-BODY-MARK");
    expect(sentTexts()).toEqual([ownerCommandText("ko").structure.ownerDmOnly, ownerCommandText("ko").structure.ownerDmOnly]);
  });

  it("P3 소유자가 아닌 사람의 1:1 에서는 서비스를 부르지 않는다", async () => {
    const { structure, calls } = makeStructure();
    const { adapter } = makeAdapter({ ownerId: OWNER, structure, allowedChatIds: [4444] });
    await adapter.start();
    await simulateMessage(4444, "/structure apply", { fromId: 4444, chatType: "private" });
    expect(calls).toEqual([]);
  });

  it("P4 /structure@<봇이름> apply 1,3 은 [1,3] 적용이다", async () => {
    const { structure, calls } = makeStructure();
    const { adapter } = makeAdapter({ ownerId: OWNER, structure });
    await adapter.start();
    await simulateMessage(DM, "/structure@sponge_bot apply 1,3", { fromId: OWNER, chatType: "private" });
    await simulateMessage(DM, "/structure@sponge_bot", { fromId: OWNER, chatType: "private" });
    expect(calls).toEqual([["apply", "daily", [1, 3]], ["show", "daily"]]);
  });

  it("P5 /structure apply abc 는 적용하지 않고 사용법을 보낸다", async () => {
    const { structure, calls } = makeStructure();
    const { adapter } = makeAdapter({ ownerId: OWNER, structure });
    await adapter.start();
    await simulateMessage(DM, "/structure apply abc", { fromId: OWNER, chatType: "private" });
    await simulateMessage(DM, "/structure delete", { fromId: OWNER, chatType: "private" });
    expect(calls).toEqual([]);
    expect(sentTexts()).toEqual(["structure-usage", "structure-usage"]);
  });

  it("P6 /structurefoo 는 구조 명령이 아니고, 서비스가 없으면 쓸 수 없다고 알린다", async () => {
    const { structure, calls } = makeStructure();
    const { adapter, submitSpy } = makeAdapter({ ownerId: OWNER, structure });
    await adapter.start();
    await simulateMessage(DM, "/structurefoo", { fromId: OWNER, chatType: "private" });
    expect(calls).toEqual([]);
    expect(submitSpy).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    mockApi.sendMessage.mockResolvedValue({ message_id: 1 });
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
    const bare = makeAdapter({ ownerId: OWNER });
    await bare.adapter.start();
    await simulateMessage(DM, "/structure", { fromId: OWNER, chatType: "private" });
    expect(sentTexts()).toEqual([ownerCommandText("ko").unavailable.structure]);
  });

  it("P7 4,096자를 넘는 30건 계획은 나뉘어 가고, 이으면 번호 1..30 이 전부 있다", async () => {
    const longPath = `docs/${"가".repeat(200)}`;
    const plan = ["🧹 구조 정리 제안 30건", ...Array.from({ length: 30 }, (_, i) => `${i + 1}. 보관: ${longPath}/${i}.md (오래됨)`)].join("\n");
    expect(plan.length).toBeGreaterThan(4096);
    const { structure } = makeStructure(() => plan);
    const { adapter } = makeAdapter({ ownerId: OWNER, structure });
    await adapter.start();
    await simulateMessage(DM, "/structure", { fromId: OWNER, chatType: "private" });
    const parts = sentTexts();
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(4096);
    const joined = parts.join("\n");
    for (let n = 1; n <= 30; n += 1) expect(joined).toContain(`${n}. 보관: ${longPath}/${n - 1}.md`);
  });

  it("P8 경로의 <b>·& 는 마크업으로 읽히지 않는다 — 명령 응답은 parse_mode 없이 그대로 간다", async () => {
    const { structure } = makeStructure(() => "1. 보관: docs/<b>bold</b> & co.md (오래됨)");
    const { adapter } = makeAdapter({ ownerId: OWNER, structure });
    await adapter.start();
    await simulateMessage(DM, "/structure", { fromId: OWNER, chatType: "private" });
    const call = mockApi.sendMessage.mock.calls[0]!;
    expect(call[1]).toBe("1. 보관: docs/<b>bold</b> & co.md (오래됨)");
    expect(JSON.stringify(call[2] ?? {})).not.toContain("parse_mode");
  });
});

describe("/project — 소유자 1:1 전용과 삭제 (명령 통합 R-7·TG delete)", () => {
  const OWNER = 9500;
  const GROUP = -9201;
  const T = ownerCommandText("ko").project;

  function stores() {
    const bound: Record<string, string> = {};
    const projects = {
      list: vi.fn(() => ["alpha", "beta"]),
      resolve: vi.fn((key: string) => bound[key]),
      use: vi.fn((key: string, name: string) => {
        bound[key] = name;
        return true;
      }),
      create: vi.fn(() => ({ ok: true as const })),
    };
    const removeProject = vi.fn<ProjectRemoval>(async (name) => ({ ok: true, archivedTo: `/archive/${name}-x` }));
    return { projects, removeProject, bound };
  }
  const sentTo = (chatId: number) => mockApi.sendMessage.mock.calls.filter((c) => c[0] === chatId);

  beforeEach(() => {
    botState.handler = null;
    vi.clearAllMocks();
    mockApi.sendMessage.mockResolvedValue({ message_id: 1 });
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
  });

  it.each(["/project", "/project use alpha", "/project new", "/project new gamma", "/project delete alpha"])(
    "그룹에서 소유자가 %s → 거부 문구 1개, 저장소·삭제 호출 0회, 키보드·인터뷰 없음",
    async (command) => {
      const { projects, removeProject } = stores();
      const { adapter, submitSpy } = makeAdapter({ ownerId: OWNER, allowedChatIds: [GROUP], projects, removeProject, inlineButtons: "on" });
      await adapter.start();
      await simulateMessage(GROUP, command, { fromId: OWNER, chatType: "group" });

      const sent = sentTo(GROUP);
      expect(sent.map((c) => c[1])).toEqual([T.ownerDmOnly]);
      expect(sent.some((c) => typeof c[2] === "object" && c[2] !== null && "reply_markup" in (c[2] as object))).toBe(false);
      expect(projects.list).not.toHaveBeenCalled();
      expect(projects.use).not.toHaveBeenCalled();
      expect(projects.create).not.toHaveBeenCalled();
      expect(removeProject).not.toHaveBeenCalled();
      expect(submitSpy).not.toHaveBeenCalled();
    },
  );

  it("타인의 1:1 에서도 같은 거부다", async () => {
    const { projects, removeProject } = stores();
    const { adapter } = makeAdapter({ ownerId: OWNER, allowedChatIds: [4545], projects, removeProject });
    await adapter.start();
    await simulateMessage(4545, "/project use alpha", { fromId: 4545, chatType: "private" });
    expect(sentTo(4545).map((c) => c[1])).toEqual([T.ownerDmOnly]);
    expect(projects.use).not.toHaveBeenCalled();
  });

  it("DM /project delete — 버튼 정책 off 면 확인 없이 쓰는 중이 아닌 프로젝트는 ProjectRemoval 1회, 보관 위치 문구", async () => {
    const { projects, removeProject } = stores();
    const { adapter } = makeAdapter({ ownerId: OWNER, projects, removeProject, inlineButtons: "off" });
    await adapter.start();
    await simulateMessage(OWNER, "/project delete beta", { fromId: OWNER, chatType: "private" });
    expect(removeProject).toHaveBeenCalledTimes(1);
    expect(removeProject).toHaveBeenCalledWith("beta");
    expect(sentTo(OWNER).at(-1)?.[1]).toBe(T.deleted("beta", "/archive/beta-x"));
  });

  it("DM /project delete — 이 대화가 쓰는 중인 프로젝트는 거부, 이동 0회 (CLI 와 같은 거부)", async () => {
    const { projects, removeProject, bound } = stores();
    bound[`telegram:dm:${OWNER}`] = "alpha";
    const { adapter } = makeAdapter({ ownerId: OWNER, projects, removeProject });
    await adapter.start();
    await simulateMessage(OWNER, "/project delete alpha", { fromId: OWNER, chatType: "private" });
    expect(removeProject).not.toHaveBeenCalled();
    const reply = String(sentTo(OWNER).at(-1)?.[1]);
    expect(reply).toBe(T.failed(T.reasons.inUse("alpha"), T.switchFirstHint));
  });

  it("DM /project delete — 없는 이름은 오류 문구, 상태 불변", async () => {
    const { projects, removeProject } = stores();
    const { adapter } = makeAdapter({ ownerId: OWNER, projects, removeProject });
    await adapter.start();
    await simulateMessage(OWNER, "/project delete ghost", { fromId: OWNER, chatType: "private" });
    expect(removeProject).not.toHaveBeenCalled();
    expect(sentTo(OWNER).at(-1)?.[1]).toBe(T.failed(T.reasons.notFound("ghost"), ""));
  });

  it("DM /project new — 묻지 않고 생성 1회, 알림 뒤 새 프로젝트 세션에 첫 실행이 일반 메시지와 같은 경로로 들어간다 (T-162 G1·G5)", async () => {
    const { projects } = stores();
    const { adapter, submitSpy, mockExecutor } = makeAdapter({
      ownerId: OWNER,
      projects,
      projectKickoff: (name) => `KICKOFF ${name}`,
    });
    await adapter.start();
    await simulateMessage(OWNER, "/project new gamma 웹 크롤링", { fromId: OWNER, chatType: "private" });

    expect(projects.create).toHaveBeenCalledTimes(1);
    expect(projects.create).toHaveBeenCalledWith(`telegram:dm:${OWNER}`, "gamma", expect.objectContaining({ purpose: "웹 크롤링" }));
    expect(sentTo(OWNER)[0]?.[1]).toBe(T.created("gamma", undefined));
    expect(submitSpy).toHaveBeenCalledTimes(1);
    const submitted = submitSpy.mock.calls[0]![0];
    expect(submitted.sessionKey).toBe(chatIdToSessionKey(OWNER, "gamma"));
    expect(submitted.message).toBe("KICKOFF gamma");
    await vi.waitFor(() => expect(mockExecutor.execute).toHaveBeenCalled());
    expect(mockExecutor.execute.mock.calls[0]![0]).toMatchObject({ channelType: "telegram", isOwner: true });
  });

  it("PM-14 그룹 대화의 소유자는 bypass 를 켜지 못한다", async () => {
    const set = vi.fn();
    const { adapter } = makeAdapter({ ownerId: OWNER, allowedChatIds: [GROUP], bypass: { isOn: () => false, set, clearSession: vi.fn() } });
    await adapter.start();
    await simulateMessage(GROUP, "/bypass on", { fromId: OWNER, chatType: "group" });
    expect(set).not.toHaveBeenCalled();
    expect(sentTo(GROUP).map((c) => c[1])).toEqual([ownerCommandText("ko").bypass.ownerDmOnly]);
  });

  it("PM-14 소유자 DM·CLI 세션에서는 켜진다", async () => {
    const set = vi.fn();
    const { adapter } = makeAdapter({ ownerId: OWNER, bypass: { isOn: () => false, set, clearSession: vi.fn() } });
    await adapter.start();
    await simulateMessage(OWNER, "/bypass@spongebot on", { fromId: OWNER, chatType: "private" });
    expect(set).toHaveBeenCalledTimes(1);
    expect(sentTo(OWNER).at(-1)?.[1]).toBe(ownerCommandText("ko").bypass.turnedOn);
  });

  it("WM-04 소유자가 아닌 호출자는 구조 계획을 적용하지 못한다", async () => {
    const apply = vi.fn(() => "applied");
    const structure = { show: vi.fn(), apply, reject: vi.fn(), undo: vi.fn(), usage: () => "u" } as unknown as StructureReviewAdmin;
    const { adapter } = makeAdapter({ ownerId: OWNER, allowedChatIds: [GROUP], structure });
    await adapter.start();
    await simulateMessage(GROUP, "/structure apply", { fromId: OWNER, chatType: "group" });
    expect(apply).not.toHaveBeenCalled();
  });

  it("PM-13 TG·CLI /grants revoke 가 같은 서비스 경로로 철회한다", async () => {
    const revoke = vi.fn(() => ({ ok: true as const, revoked: { n: 1, path: "/o", mode: "read" as const, scope: "session" as const, applied: true as const } }));
    const grants: GrantAdmin = { list: () => [], revoke, clearSession: vi.fn() };
    const { adapter } = makeAdapter({ ownerId: OWNER, grants });
    await adapter.start();
    await simulateMessage(OWNER, "/grants revoke 1", { fromId: OWNER, chatType: "private" });
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(sentTo(OWNER).at(-1)?.[1]).toBe(ownerCommandText("ko").grants.revoked("session", "/o"));
  });

  // ── T-334 §5 G15: the delete buttons go through the admission gate like every other callback ──
  const deleteCallback = () =>
    mockBot.callbackQuery.mock.calls.find(([pattern]) => String(pattern).includes("prj:(del"))?.[1] as (ctx: unknown) => Promise<void>;
  async function pressDelete(data: string, from: number, chat: { id: number; type: string }) {
    const answerCallbackQuery = vi.fn().mockResolvedValue(true);
    const match = /^prj:(del|dy|dn):([0-9a-f]{16})$/.exec(data);
    await deleteCallback()({
      match: match ?? [data],
      from: { id: from },
      chat,
      callbackQuery: { message: { message_id: 77 } },
      answerCallbackQuery,
    });
    return answerCallbackQuery;
  }
  const confirmButtons = () => {
    const markup = (sentTo(OWNER).at(-1)?.[2] as { reply_markup?: { inline_keyboard: { text: string; callback_data?: string }[][] } } | undefined)
      ?.reply_markup;
    return markup?.inline_keyboard.flat() ?? [];
  };

  it("G15 비소유자·관문 밖 대화의 prj:dy: 누름은 입장 관문에서 막히고 삭제 0회 — 소유자의 누름은 1회 삭제", async () => {
    const OTHER = 9599;
    const { projects, removeProject, bound } = stores();
    bound[`telegram:dm:${OWNER}`] = "alpha";
    const { adapter } = makeAdapter({ ownerId: OWNER, allowedChatIds: [GROUP], projects, removeProject, inlineButtons: "on" });
    await adapter.start();
    await simulateMessage(OWNER, "/project delete beta", { fromId: OWNER, chatType: "private" });
    expect(sentTo(OWNER).at(-1)?.[1]).toBe(T.deleteConfirm("beta", undefined));
    const yes = confirmButtons().find((b) => b.text === T.deleteYes)!.callback_data!;
    expect(yes).toMatch(/^prj:dy:[0-9a-f]{16}$/);

    const blocked = await pressDelete(yes, OTHER, { id: OTHER, type: "private" });
    expect(blocked).toHaveBeenCalledWith({ text: telegramText("ko").blockedCallback });
    const inGroup = await pressDelete(yes, OTHER, { id: GROUP, type: "group" });
    expect(inGroup).toHaveBeenCalledTimes(1);
    expect(removeProject).not.toHaveBeenCalled();

    await pressDelete(yes, OWNER, { id: OWNER, type: "private" });
    expect(removeProject).toHaveBeenCalledExactlyOnceWith("beta");
    expect(sentTo(OWNER).at(-1)?.[1]).toBe(T.deleted("beta", "/archive/beta-x"));
  });

  it("G6 /project delete (정책 on) — 버튼은 지울 수 있는 것만 prj:del:, 64바이트 이하", async () => {
    const { projects, removeProject, bound } = stores();
    bound[`telegram:dm:${OWNER}`] = "alpha";
    const { adapter } = makeAdapter({ ownerId: OWNER, projects, removeProject, inlineButtons: "on" });
    await adapter.start();
    await simulateMessage(OWNER, "/project delete", { fromId: OWNER, chatType: "private" });
    const buttons = confirmButtons();
    expect(buttons.map((b) => b.text)).toEqual(["beta"]);
    for (const b of buttons) {
      expect(b.callback_data).toMatch(/^prj:del:[0-9a-f]{16}$/);
      expect(Buffer.byteLength(b.callback_data!, "utf8")).toBeLessThanOrEqual(64);
    }
    expect(removeProject).not.toHaveBeenCalled();
  });
});

describe("/skills 와 초안 버튼 (T-067)", () => {
  const OWNER = 9600;
  const OTHER = 9601;
  const GROUP = -9202;
  const T = ownerCommandText("ko").skills;
  const B = telegramText("ko").skillDraft;
  const DM_KEY = chatIdToSessionKey(OWNER, undefined);

  function skillsFake(pending: string[] = ["x"]) {
    const active: string[] = [];
    const approve = vi.fn<SkillDraftAdmin["approve"]>((_key, name) => {
      if (!pending.includes(name)) return { ok: false, error: { kind: "not_found" } };
      pending.splice(pending.indexOf(name), 1);
      active.push(name);
      return { ok: true, value: { skillName: name } };
    });
    const show = vi.fn<SkillDraftAdmin["show"]>(async (_key, name) =>
      pending.includes(name) ? { ok: true, value: { content: `BODY:${name}`, tier: "pending" } } : { ok: false, error: { kind: "not_found" } },
    );
    const list = vi.fn<SkillDraftAdmin["list"]>(() => ({ ok: true, value: { active: [...active], pending: [...pending], entries: [], needsReapproval: [], approvalRecordNewer: false } }));
    const fake: SkillDraftAdmin = {
      list,
      catalog: async () => ({ ok: true, value: [] }),
      unmet: async () => ({ ok: true, value: [] }),
      show,
      approve,
      listTrash: () => ({ ok: true, value: [] }),
      restore: () => ({ ok: false, error: { kind: "not_found" } }),
      remove: () => ({ ok: false, error: { kind: "not_found" } }),
      discard: () => ({ ok: false, error: { kind: "not_found" } }),
    };
    return { fake, approve, show, list, pending, active };
  }

  const sentTo = (chatId: number) => mockApi.sendMessage.mock.calls.filter((c) => c[0] === chatId);
  const markupOf = (call: unknown[]) =>
    (call[2] as { reply_markup?: { inline_keyboard: { text: string; callback_data?: string }[][] } } | undefined)?.reply_markup;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const callback = () =>
    mockBot.callbackQuery.mock.calls.find(([pattern]) => String(pattern).includes("sk:"))?.[1] as (ctx: unknown) => Promise<void>;

  beforeEach(() => {
    botState.handler = null;
    vi.clearAllMocks();
    mockApi.sendMessage.mockResolvedValue({ message_id: 1 });
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
  });

  /** 한 대화에서 run 하나를 띄우고, 그 run 의 notice 를 흘려 넣는 함수를 돌려준다. */
  async function armRun(
    chat: { id: number; fromId: number; chatType: string; topicId?: number },
    options: { skills?: SkillDraftAdmin; inlineButtons?: "on" | "off"; logger?: InMemoryStructuredLogger } = {},
  ) {
    const made = makeAdapter({ ownerId: OWNER, allowedChatIds: [GROUP], ...options });
    const onEventSpy = vi.spyOn(made.runtime, "onEvent");
    await made.adapter.start();
    await simulateMessage(chat.id, "초안 만들어 줘", {
      fromId: chat.fromId,
      chatType: chat.chatType,
      ...(chat.topicId !== undefined ? { topicId: chat.topicId } : {}),
    });
    const listener = onEventSpy.mock.calls.at(-1)![0];
    const args = made.submitSpy.mock.calls.at(-1)![0] as Record<string, unknown>;
    (args["onAccepted"] as (id: string) => void)("run-skill");
    mockApi.sendMessage.mockClear();
    const notice = async (name: string) => {
      listener({
        runId: "run-skill",
        sessionId: "s",
        sessionKey: "k",
        stream: "notice",
        at: new Date().toISOString(),
        data: { kind: "skill.draft", message: `NOTICE:${name}`, severity: "info", skillDraft: { name } },
      } as never);
      await settle();
    };
    return { ...made, notice };
  }

  const ownerDm = { id: OWNER, fromId: OWNER, chatType: "private" };

  function buttonsOf(chatId: number): { text: string; callback_data?: string }[] {
    const markup = markupOf(sentTo(chatId).at(-1)!);
    return markup?.inline_keyboard.flat() ?? [];
  }

  async function press(
    data: string,
    from = OWNER,
    chat = { id: OWNER, type: "private" },
    topic: { is_topic_message?: boolean; message_thread_id?: number } = {},
  ) {
    const answerCallbackQuery = vi.fn().mockResolvedValue(true);
    const match = /^sk:([0-9a-f]{16}):(a|s)$/.exec(data);
    await callback()({
      match: match ?? [data],
      from: { id: from },
      chat,
      callbackQuery: { message: { message_id: 77, ...topic } },
      answerCallbackQuery,
    });
    return answerCallbackQuery;
  }

  it("SKC-20 소유자 1:1 run 의 초안 notice → 문장 + [승인][보기], callback_data 는 sk: 접두·64바이트 이하", async () => {
    const s = skillsFake();
    const { notice } = await armRun(ownerDm, { skills: s.fake });
    await notice("x");
    const sent = sentTo(OWNER);
    expect(sent).toHaveLength(1);
    expect(sent[0]![1]).toBe("NOTICE:x");
    const buttons = buttonsOf(OWNER);
    expect(buttons.map((b) => b.text)).toEqual([B.approveButton, B.showButton]);
    for (const b of buttons) {
      expect(b.callback_data).toMatch(/^sk:/);
      expect(Buffer.byteLength(b.callback_data!, "utf8")).toBeLessThanOrEqual(64);
    }
  });

  it.each([
    ["그룹의 소유자", { id: GROUP, fromId: OWNER, chatType: "group" }],
    ["제3자 DM", { id: OTHER, fromId: OTHER, chatType: "private" }],
  ])("SKC-21 %s run 의 초안 notice → 문장만, 버튼 없음", async (_name, chat) => {
    const s = skillsFake();
    const made = makeAdapter({ ownerId: OWNER, allowedChatIds: [GROUP, OTHER], skills: s.fake, inlineButtons: "on" });
    const onEventSpy = vi.spyOn(made.runtime, "onEvent");
    await made.adapter.start();
    await simulateMessage(chat.id, "초안 만들어 줘", { fromId: chat.fromId, chatType: chat.chatType });
    const listener = onEventSpy.mock.calls.at(-1)![0];
    const args = made.submitSpy.mock.calls.at(-1)![0] as Record<string, unknown>;
    (args["onAccepted"] as (id: string) => void)("run-skill");
    mockApi.sendMessage.mockClear();
    listener({
      runId: "run-skill",
      sessionId: "s",
      sessionKey: "k",
      stream: "notice",
      at: new Date().toISOString(),
      data: { kind: "skill.draft", message: "NOTICE:x", skillDraft: { name: "x" } },
    } as never);
    await settle();
    const sent = sentTo(chat.id);
    expect(sent.map((c) => c[1])).toContain("NOTICE:x");
    expect(sent.some((c) => markupOf(c) !== undefined)).toBe(false);
  });

  it("SKC-22 버튼 정책 off · skills 미주입 → 소유자 1:1 이어도 문장만", async () => {
    const off = await armRun(ownerDm, { skills: skillsFake().fake, inlineButtons: "off" });
    await off.notice("x");
    expect(sentTo(OWNER).some((c) => markupOf(c) !== undefined)).toBe(false);

    vi.clearAllMocks();
    mockApi.sendMessage.mockResolvedValue({ message_id: 1 });
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
    const none = await armRun(ownerDm);
    await none.notice("x");
    expect(sentTo(OWNER).map((c) => c[1])).toEqual(["NOTICE:x"]);
    expect(sentTo(OWNER).some((c) => markupOf(c) !== undefined)).toBe(false);
  });

  it("SKC-23 소유자가 아닌 사람이 승인 버튼을 누르면 승인 0회·초안 불변", async () => {
    const s = skillsFake();
    const { notice } = await armRun(ownerDm, { skills: s.fake });
    await notice("x");
    const approveData = buttonsOf(OWNER)[0]!.callback_data!;
    const answer = await press(approveData, OTHER, { id: GROUP, type: "group" });
    expect(s.approve).not.toHaveBeenCalled();
    expect(s.pending).toEqual(["x"]);
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it("SKC-24 소유자가 누르면 /skills approve 와 같은 서비스 메서드가 같은 sessionKey·이름으로 1회", async () => {
    const s = skillsFake();
    const { notice } = await armRun(ownerDm, { skills: s.fake });
    await notice("x");
    await press(buttonsOf(OWNER)[0]!.callback_data!);
    expect(s.approve).toHaveBeenCalledTimes(1);
    expect(s.approve.mock.calls[0]!.slice(0, 2)).toEqual([DM_KEY, "x"]);

    // 같은 일을 명령으로 하면 같은 인자가 간다.
    const t = skillsFake(["y"]);
    vi.clearAllMocks();
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
    const { adapter } = makeAdapter({ ownerId: OWNER, skills: t.fake });
    await adapter.start();
    await simulateMessage(OWNER, "/skills approve y", { fromId: OWNER, chatType: "private" });
    expect(t.approve.mock.calls[0]!.slice(0, 2)).toEqual([DM_KEY, "y"]);
  });

  it("SKC-25 64자 이름의 초안도 버튼 데이터가 64바이트 이하이고, 누르면 그 이름으로 승인된다", async () => {
    const long = "a".repeat(64);
    const s = skillsFake([long]);
    const { notice } = await armRun(ownerDm, { skills: s.fake });
    await notice(long);
    const data = buttonsOf(OWNER)[0]!.callback_data!;
    expect(Buffer.byteLength(data, "utf8")).toBeLessThanOrEqual(64);
    await press(data);
    expect(s.approve.mock.calls[0]![1]).toBe(long);
  });

  it("SKC-26 초안 버튼은 50개까지 기억한다 — 51번째가 생기면 가장 오래된 버튼은 만료로 답하고 승인 0회", async () => {
    const names = Array.from({ length: 51 }, (_, i) => `s${i}`);
    const s = skillsFake([...names]);
    const { notice } = await armRun(ownerDm, { skills: s.fake });
    const data: string[] = [];
    for (const name of names) {
      await notice(name);
      data.push(buttonsOf(OWNER)[0]!.callback_data!);
    }
    const answer = await press(data[0]!);
    expect(answer).toHaveBeenCalledWith({ text: B.expired });
    expect(s.approve).not.toHaveBeenCalled();
    await press(data[1]!);
    expect(s.approve).toHaveBeenCalledTimes(1);
  });

  it("SKC-27 모르는 토큰(재시작 뒤 등) → 만료 문구, 승인 0회", async () => {
    const s = skillsFake();
    const { adapter } = makeAdapter({ ownerId: OWNER, skills: s.fake });
    await adapter.start();
    const answer = await press("sk:0123456789abcdef:a");
    expect(answer).toHaveBeenCalledWith({ text: B.expired });
    expect(s.approve).not.toHaveBeenCalled();
  });

  it("SKC-32 그룹에서 소유자가 /skills approve x → DM 전용 거부, 승인 0회, 에이전트 run 으로 새지 않음", async () => {
    const s = skillsFake();
    const { adapter, submitSpy } = makeAdapter({ ownerId: OWNER, allowedChatIds: [GROUP], skills: s.fake });
    await adapter.start();
    await simulateMessage(GROUP, "/skills approve x", { fromId: OWNER, chatType: "group" });
    expect(sentTo(GROUP).map((c) => c[1])).toEqual([T.ownerDmOnly]);
    expect(s.approve).not.toHaveBeenCalled();
    expect(submitSpy).not.toHaveBeenCalled();
  });

  const switchFake = () => {
    const setEnabled = vi.fn<BuiltinSkillAdmin["setEnabled"]>(async (_key, name, enabled) => ({
      ok: true, value: { name, enabled, changed: true, missingBins: [], missingEnvs: [] },
    }));
    const fake: BuiltinSkillAdmin = { list: async () => [], unused: async () => undefined, isTurnedOff: async () => false, setEnabled };
    return { fake, setEnabled };
  };

  it.each([
    ["그룹의 소유자", GROUP, OWNER, "group"],
    ["그룹의 비소유자", GROUP, OTHER, "group"],
    ["타인의 1:1", OTHER, OTHER, "private"],
  ] as const)("T-2244 H1 %s 의 /skills on|off 는 아무것도 바꾸지 않고 run 으로 새지 않는다", async (_label, chat, from, chatType) => {
    const b = switchFake();
    const { adapter, submitSpy } = makeAdapter({
      ownerId: OWNER, allowedChatIds: [GROUP, OTHER], skills: skillsFake().fake, builtinSkills: b.fake,
    });
    await adapter.start();
    for (const command of ["/skills off weather", "/skills on weather"]) await simulateMessage(chat, command, { fromId: from, chatType });
    expect(b.setEnabled).not.toHaveBeenCalled();
    expect(submitSpy).not.toHaveBeenCalled();
    expect(sentTo(chat).map((c) => c[1])).toEqual([T.ownerDmOnly, T.ownerDmOnly]);
  });

  it.each(["/skills off", "/skills on a b"])("T-2244 H2 소유자 1:1 %s 는 사용법만 보낸다", async (command) => {
    const b = switchFake();
    const { adapter, submitSpy } = makeAdapter({ ownerId: OWNER, skills: skillsFake().fake, builtinSkills: b.fake });
    await adapter.start();
    await simulateMessage(OWNER, command, { fromId: OWNER, chatType: "private" });
    expect(sentTo(OWNER).map((c) => c[1])).toEqual([T.usage]);
    for (const usage of [T.usage, ownerCommandText("en").skills.usage]) expect(usage).toMatch(/\| on <.+> \| off <.+>\]/);
    expect(b.setEnabled).not.toHaveBeenCalled();
    expect(submitSpy).not.toHaveBeenCalled();
  });

  it.each([undefined, 383])("T-2244 H3 소유자 1:1(토픽 %s) /skills off weather 의 답은 그 자리로 한 건", async (topicId) => {
    const b = switchFake();
    const { adapter, submitSpy } = makeAdapter({ ownerId: OWNER, skills: skillsFake().fake, builtinSkills: b.fake });
    await adapter.start();
    await simulateMessage(OWNER, "/skills off weather", { fromId: OWNER, chatType: "private", ...(topicId !== undefined ? { topicId } : {}) });
    const sent = sentTo(OWNER);
    expect(sent.map((c) => c[1])).toEqual([T.builtin.turnedOff("weather")]);
    expect((sent[0]![2] as { message_thread_id?: number } | undefined)?.message_thread_id).toBe(topicId);
    expect(b.setEnabled.mock.calls).toEqual([[chatIdToSessionKey(OWNER, undefined, topicId), "weather", false]]);
    expect(submitSpy).not.toHaveBeenCalled();
  });

  it.each(["/skills", "/skills list", "/skills foo"])("SKC-33 소유자 1:1 %s 는 소유자 명령으로 처리된다 (run 0회)", async (command) => {
    const s = skillsFake();
    const { adapter, submitSpy } = makeAdapter({ ownerId: OWNER, skills: s.fake });
    await adapter.start();
    await simulateMessage(OWNER, command, { fromId: OWNER, chatType: "private" });
    expect(submitSpy).not.toHaveBeenCalled();
    const texts = sentTo(OWNER).map((c) => String(c[1]));
    if (command === "/skills foo") expect(texts).toEqual([T.usage]);
    else expect(texts.join("\n")).toContain(T.listPending(1));
  });

  it("SKC-33 소유자 1:1 /skills show x 는 초안 본문을 보낸다", async () => {
    const s = skillsFake();
    const { adapter } = makeAdapter({ ownerId: OWNER, skills: s.fake });
    await adapter.start();
    await simulateMessage(OWNER, "/skills show x", { fromId: OWNER, chatType: "private" });
    expect(sentTo(OWNER).map((c) => String(c[1])).join("\n")).toContain("BODY:x");
  });

  it("SKC-34 버튼 승인이 거부되면 사유를 보이고 버튼을 남긴다, 성공하면 버튼을 지우고 결과 한 줄", async () => {
    const failing = skillsFake();
    failing.approve.mockImplementation(() => ({ ok: false, error: { kind: "injection", signatureIds: ["S1"] } }));
    const first = await armRun(ownerDm, { skills: failing.fake });
    await first.notice("x");
    await press(buttonsOf(OWNER)[0]!.callback_data!);
    expect(mockApi.editMessageReplyMarkup).not.toHaveBeenCalled();
    expect(sentTo(OWNER).at(-1)![1]).toContain("S1");

    vi.clearAllMocks();
    mockApi.sendMessage.mockResolvedValue({ message_id: 1 });
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
    const ok = skillsFake();
    const second = await armRun(ownerDm, { skills: ok.fake });
    await second.notice("x");
    const data = buttonsOf(OWNER)[0]!.callback_data!;
    await press(data);
    expect(mockApi.editMessageReplyMarkup).toHaveBeenCalledTimes(1);
    expect(mockApi.editMessageReplyMarkup.mock.calls[0]).toEqual([OWNER, 77]);
    // T-1172: the popup stays short; the topic message is the approval line plus the approved-skills list.
    expect(sentTo(OWNER).at(-1)![1]).toBe(`${T.approved("x")}\n\n${T.approvedNow}\n${T.listActive(1)}\n  ✓ x`);
    // 승인된 버튼은 다시 누르면 만료로 답한다.
    const again = await press(data);
    expect(again).toHaveBeenCalledWith({ text: B.expired });
    expect(ok.approve).toHaveBeenCalledTimes(1);
  });

  it("SKC-35 [보기]는 showSkill 1회, 본문을 보내고 버튼은 그대로", async () => {
    const s = skillsFake();
    const { notice } = await armRun(ownerDm, { skills: s.fake });
    await notice("x");
    await press(buttonsOf(OWNER)[1]!.callback_data!);
    expect(s.show).toHaveBeenCalledTimes(1);
    expect(sentTo(OWNER).map((c) => String(c[1])).join("\n")).toContain("BODY:x");
    expect(mockApi.editMessageReplyMarkup).not.toHaveBeenCalled();
    expect(s.approve).not.toHaveBeenCalled();
  });

  describe("T-266 포럼 토픽 안의 초안 버튼 — 답장은 버튼이 놓인 토픽으로, 누름마다 로그 1건", () => {
    const IN_TOPIC = { is_topic_message: true, message_thread_id: 383 };
    const pressed = (logger: InMemoryStructuredLogger) =>
      logger.snapshot().filter((entry) => entry.event === "telegram.skill_draft.pressed");
    const fieldsOf = (entry: Record<string, unknown>) => {
      const { at: _at, level: _level, event: _event, ...fields } = entry;
      return fields;
    };
    const threadOf = (call: unknown[]) => (call[2] as { message_thread_id?: number } | undefined)?.message_thread_id;

    // 버튼은 알림이 간 토픽의 run 에 있다 — 답은 눌린 메시지가 아니라 run 의 sessionKey 토픽으로 간다(T-1205).
    async function armInTopic(pending: string[] = ["x"], topicId?: number) {
      const s = skillsFake(pending);
      const logger = new InMemoryStructuredLogger();
      const made = await armRun(topicId === undefined ? ownerDm : { ...ownerDm, topicId }, { skills: s.fake, logger });
      await made.notice(pending[0] ?? "x");
      const [approveData, showData] = buttonsOf(OWNER).map((b) => b.callback_data!);
      mockApi.sendMessage.mockClear();
      return { s, logger, approveData: approveData!, showData: showData! };
    }

    it("T1 토픽 필드 없는 메시지의 [보기]·[승인] → 스레드 옵션 없이 그 대화로 (기존 동작)", async () => {
      const { showData, approveData } = await armInTopic();
      await press(showData);
      await press(approveData);
      const sent = sentTo(OWNER);
      expect(sent.length).toBeGreaterThanOrEqual(2);
      for (const call of sent) expect(threadOf(call)).toBeUndefined();
      expect(sent.some((c) => String(c[1]).includes("BODY:x"))).toBe(true);
    });

    it("T2 is_topic_message 없이 message_thread_id 만 있으면 토픽으로 보지 않는다", async () => {
      const { showData } = await armInTopic();
      await press(showData, OWNER, { id: OWNER, type: "private" }, { message_thread_id: 383 });
      const sent = sentTo(OWNER);
      expect(sent.length).toBeGreaterThan(0);
      for (const call of sent) expect(threadOf(call)).toBeUndefined();
    });

    it("T3 General(1) 토픽 → 스레드 옵션 없이 보낸다", async () => {
      const { showData } = await armInTopic();
      await press(showData, OWNER, { id: OWNER, type: "private" }, { is_topic_message: true, message_thread_id: 1 });
      const sent = sentTo(OWNER);
      expect(sent.length).toBeGreaterThan(0);
      for (const call of sent) expect(threadOf(call)).toBeUndefined();
    });

    it("T4·T6 토픽 383 의 [보기] → 초안 전문이 토픽 383 으로, 로그 1건 show·shown·skill", async () => {
      const { showData, logger } = await armInTopic(["x"], 383);
      await press(showData, OWNER, { id: OWNER, type: "private" }, IN_TOPIC);
      const sent = sentTo(OWNER);
      expect(sent.some((c) => String(c[1]).includes("BODY:x"))).toBe(true);
      for (const call of sent) expect(threadOf(call)).toBe(383);
      expect(pressed(logger).map(fieldsOf)).toEqual([
        { chatId: OWNER, topicId: 383, action: "show", outcome: "shown", skill: "x" },
      ]);
    });

    it("T5 토픽 383 의 [승인] 성공 → 결과 문장이 토픽 383 으로, 로그 approve·approved", async () => {
      const { approveData, logger, s } = await armInTopic(["x"], 383);
      await press(approveData, OWNER, { id: OWNER, type: "private" }, IN_TOPIC);
      expect(s.approve).toHaveBeenCalledTimes(1);
      const sent = sentTo(OWNER);
      expect(sent.length).toBe(1);
      expect(threadOf(sent[0]!)).toBe(383);
      expect(pressed(logger).map(fieldsOf)).toEqual([
        { chatId: OWNER, topicId: 383, action: "approve", outcome: "approved", skill: "x" },
      ]);
    });

    it("T7 승인 실패(refused) → 실패 문장이 토픽 383 으로, 로그 refused", async () => {
      const { approveData, logger, s } = await armInTopic(["x"], 383);
      s.pending.splice(0); // 초안이 사라져 서비스가 not_found 로 거절한다
      await press(approveData, OWNER, { id: OWNER, type: "private" }, IN_TOPIC);
      const sent = sentTo(OWNER);
      expect(sent.length).toBe(1);
      expect(threadOf(sent[0]!)).toBe(383);
      expect(pressed(logger).map((e) => fieldsOf(e)["outcome"])).toEqual(["refused"]);
    });

    it("T8 권한 없는 누름(forbidden) → 팝업만, 메시지 0건, 로그 forbidden", async () => {
      const { approveData, logger } = await armInTopic();
      const answer = await press(approveData, OTHER, { id: GROUP, type: "group" }, IN_TOPIC);
      expect(answer).toHaveBeenCalledTimes(1);
      expect(mockApi.sendMessage).not.toHaveBeenCalled();
      expect(pressed(logger).map((e) => [fieldsOf(e)["action"], fieldsOf(e)["outcome"]])).toEqual([["approve", "forbidden"]]);
    });

    it("T9 모르는 토큰(expired) → 팝업만, 메시지 0건, 로그 expired·skill 없음", async () => {
      const { logger } = await armInTopic();
      const answer = await press("sk:0123456789abcdef:s", OWNER, { id: OWNER, type: "private" }, IN_TOPIC);
      expect(answer).toHaveBeenCalledWith({ text: B.expired });
      expect(mockApi.sendMessage).not.toHaveBeenCalled();
      const logs = pressed(logger);
      expect(logs).toHaveLength(1);
      expect(fieldsOf(logs[0]!)).toEqual({ chatId: OWNER, topicId: undefined, action: "show", outcome: "expired" });
    });

    it("T10 로그 필드는 chatId·topicId·action·outcome·skill 뿐 — 초안 전문이 실리지 않는다", async () => {
      const { showData, logger } = await armInTopic();
      await press(showData, OWNER, { id: OWNER, type: "private" }, IN_TOPIC);
      for (const entry of pressed(logger)) {
        expect(Object.keys(fieldsOf(entry)).sort()).toEqual(["action", "chatId", "outcome", "skill", "topicId"]);
        expect(JSON.stringify(fieldsOf(entry))).not.toContain("BODY:");
      }
    });
  });
});

describe("/browser (명세 PM-27, T-1471 R-14)", () => {
  const OWNER = 9311;
  const GROUP = -1001234;

  function makePort() {
    const calls: unknown[][] = [];
    const port: BrowserLoginPort = {
      openLogin: async (projectId, url) => (calls.push(["open", projectId, url]), { ok: true, host: "nid.naver.com" }),
      clearLogin: async (projectId) => (calls.push(["clear", projectId]), { ok: true }),
    };
    return { port, calls };
  }
  const sentTexts = () => mockApi.sendMessage.mock.calls.map((call) => String(call[1]));

  beforeEach(() => {
    botState.handler = null;
    vi.clearAllMocks();
    mockApi.sendMessage.mockResolvedValue({ message_id: 1 });
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
  });

  it("소유자 1:1 의 /browser login <주소> 는 서비스를 거쳐 포트를 한 번 부르고, 창이 sponge 가 도는 기계에 뜬다고 알린다", async () => {
    const { port, calls } = makePort();
    const { adapter, submitSpy } = makeAdapter({ ownerId: OWNER, browserLogin: port });
    await adapter.start();
    await simulateMessage(OWNER, "/browser login https://nid.naver.com/", { fromId: OWNER, chatType: "private" });
    expect(calls).toEqual([["open", "daily", "https://nid.naver.com/"]]);
    expect(sentTexts()).toEqual([ownerCommandText("ko").browser.loginOpened("nid.naver.com")]);
    expect(sentTexts()[0]).toContain("sponge 가 도는 컴퓨터 화면에 뜹니다");
    expect(submitSpy).not.toHaveBeenCalled();
  });

  it("/browser clear 는 포트의 지우기를 한 번 부른다", async () => {
    const { port, calls } = makePort();
    const { adapter } = makeAdapter({ ownerId: OWNER, browserLogin: port });
    await adapter.start();
    await simulateMessage(OWNER, "/browser clear", { fromId: OWNER, chatType: "private" });
    expect(calls).toEqual([["clear", "daily"]]);
    expect(sentTexts()).toEqual([ownerCommandText("ko").browser.cleared]);
  });

  it("그룹 대화에서는 보낸 이가 소유자여도 포트를 부르지 않는다", async () => {
    const { port, calls } = makePort();
    const { adapter } = makeAdapter({ ownerId: OWNER, browserLogin: port });
    await adapter.start();
    await simulateMessage(GROUP, "/browser login https://a.com", { fromId: OWNER, chatType: "supergroup" });
    expect(calls).toEqual([]);
    expect(sentTexts()).toEqual([ownerCommandText("ko").browser.ownerDmOnly]);
  });

  it("잘못된 인자는 사용법만 보내고 포트를 부르지 않는다", async () => {
    const { port, calls } = makePort();
    const { adapter } = makeAdapter({ ownerId: OWNER, browserLogin: port });
    await adapter.start();
    await simulateMessage(OWNER, "/browser login", { fromId: OWNER, chatType: "private" });
    expect(calls).toEqual([]);
    expect(sentTexts()).toEqual([ownerCommandText("ko").browser.usage]);
  });

  it("포트가 없으면 쓸 수 없다고 알린다", async () => {
    const { adapter } = makeAdapter({ ownerId: OWNER });
    await adapter.start();
    await simulateMessage(OWNER, "/browser clear", { fromId: OWNER, chatType: "private" });
    expect(sentTexts()).toEqual([ownerCommandText("ko").unavailable.browser]);
  });

  it("로그인 창 안내는 ko·en 모두 창이 sponge 가 도는 기계에 뜬다고 말한다", () => {
    expect(ownerCommandText("ko").browser.loginOpened("a.com")).toContain("sponge 가 도는 컴퓨터 화면");
    expect(ownerCommandText("en").browser.loginOpened("a.com")).toContain("computer sponge runs on");
  });
});
