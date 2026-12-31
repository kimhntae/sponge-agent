import { describe, it, expect, vi } from "vitest";
import type { OwnerCommandAdmin, OwnerCommandCaller } from "../../../../src/contracts/commands/owner-commands.js";
import { PROJECT_DELETE_CALLBACK, TelegramOwnerCommands } from "../../../../src/adapters/channels/telegram/owner-command-handler.js";
import { PROMPT_TTL_MS } from "../../../../src/adapters/channels/telegram/pending-prompts.js";
import { SKILL_DRAFT_CALLBACK, SKILL_DRAFT_TTL_MS } from "../../../../src/adapters/channels/telegram/skill-draft-buttons.js";
import { deliveryFromFakes } from "../../../helpers/missed-delivery-fakes.js";
import { TelegramSender } from "../../../../src/adapters/channels/telegram/telegram-sender.js";
import { TelegramProjectTopics } from "../../../../src/adapters/channels/telegram/project-topics.js";
import { splitForTelegram } from "../../../../src/adapters/channels/telegram/split.js";
import { TelegramHeldTurns } from "../../../../src/adapters/channels/telegram/held-turns.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { ownerCommandText } from "../../../../src/core/commands/owner-command-text.js";
import { InlineKeyboard } from "grammy";
import { OwnerCommandService, type OwnerCommandProjects } from "../../../../src/app/commands/owner-command-service.js";
import type { OwnerCommandRequest, OwnerCommandResult, ProjectRemoval } from "../../../../src/contracts/commands/owner-commands.js";
import { chatIdToSessionKey, telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { apiError, makeTopicHarness, OWNER, threadNotFound, TOPIC_CHAT } from "../../../helpers/telegram-topics.js";
import type { MissedNotifications } from "../../../../src/contracts/gateway/missed-notifications.js";
import type { InboxBatch } from "../../../../src/contracts/projects/missed-inbox-file.js";
import { noopRemoval, storeRemoval } from "../../../helpers/project-removal.js";

/** Topics for commands built without an adapter: bindings are read-only (resolve only). */
function readOnlyTopics(api: unknown, resolve: ((key: string) => string | undefined) | undefined): TelegramProjectTopics {
  return new TelegramProjectTopics({
    api: api as never,
    logger: undefined,
    bindings: resolve ? { resolve, list: () => ({}), clear: () => undefined, bind: () => false } : undefined,
    held: new TelegramHeldTurns(),
  });
}

vi.mock("grammy", () => ({
  InlineKeyboard: vi.fn().mockImplementation(function () {
    const kb = { text: vi.fn(() => kb), row: () => kb };
    return kb;
  }),
}));

const CHAT = 31;

/** 지금까지 만든 키보드(목)에서 라벨의 `prj:use:<token>` 버튼 데이터를 마지막 것부터 찾는다. */
function useDataOf(label: string): string {
  const results = vi.mocked(InlineKeyboard).mock.results;
  for (let i = results.length - 1; i >= 0; i -= 1) {
    const kb = results[i]!.value as { text: ReturnType<typeof vi.fn> };
    for (const [text, data] of [...kb.text.mock.calls].reverse() as [string, string][]) {
      if ((text === label || text === `→ ${label}`) && String(data).startsWith("prj:use:")) return data;
    }
  }
  throw new Error(`no prj:use button for ${label}`);
}
const useTokenOf = (label: string): string => useDataOf(label).slice("prj:use:".length);
const listing = (...names: string[]) => ({
  listProjects: vi.fn(() => ({ ok: true as const, text: "", projects: names, current: undefined, summaries: [] })),
});
const caller = { source: "channel-message", trust: {} } as unknown as OwnerCommandCaller;
const ctx = (isDirect: boolean, topicId?: number) => ({ chatId: CHAT, sessionKey: "s", caller, isDirect, topicId, ownerVerified: true });

/** Every method unexpected by a test throws, so a call the test did not plan for shows up as a failure. */
function service(overrides: Partial<OwnerCommandAdmin>): OwnerCommandAdmin {
  const unexpected = (name: string) => () => {
    throw new Error(`unexpected ${name}`);
  };
  return {
    available: { grants: true, bypass: true, structure: true, project: true },
    admit: vi.fn(() => undefined),
    answerUnparsed: unexpected("answerUnparsed"),
    dispatch: unexpected("dispatch"),
    listGrants: unexpected("listGrants"),
    revokeGrant: unexpected("revokeGrant"),
    getBypass: unexpected("getBypass"),
    setBypass: unexpected("setBypass"),
    structure: unexpected("structure"),
    listProjects: unexpected("listProjects"),
    useProject: unexpected("useProject"),
    createProject: unexpected("createProject"),
    deleteProject: unexpected("deleteProject"),
    ...overrides,
  } as OwnerCommandAdmin;
}

function makeCommands(
  admin: OwnerCommandAdmin,
  inlineButtons: "on" | "off" = "on",
  takeMissed?: (projectId: string) => MissedNotifications | undefined,
  recordMissedShown?: (sessionKey: string, missed: MissedNotifications) => void,
  putBackMissed?: (projectId: string, missed: MissedNotifications) => boolean,
) {
  const api = {
    sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }),
    editMessageReplyMarkup: vi.fn().mockResolvedValue(true),
  };
  const startRun = vi.fn();
  const sender = new TelegramSender(api as never, undefined);
  const commands = new TelegramOwnerCommands({
    api: api as never,
    sender,
    startRun,
    logger: undefined,
    text: telegramText("ko"),
    locale: "ko",
    service: admin,
    resolveProject: undefined,
    topics: readOnlyTopics(api as never, undefined),
    inlineButtons,
    deliverMissed: deliveryFromFakes({ takeMissed, putBackMissed }),
    recordMissedShown,
  });
  return { api, startRun, commands, sender };
}

const sentTexts = (api: { sendMessage: ReturnType<typeof vi.fn> }) => api.sendMessage.mock.calls.map(([, text]) => String(text));

describe("TelegramOwnerCommands — 거부가 사용법보다 먼저 (R-5a)", () => {
  it.each([
    ["grants", "nonsense args"],
    ["bypass", "maybe"],
    ["structure", "???"],
    ["project", "frobnicate x y"],
  ] as const)("/%s 를 못 알아듣는 인자로 불러도, 거부된 호출자에게는 거부 문구만 간다", async (name, args) => {
    const answerUnparsed = vi.fn(() => ({ ok: false as const, kind: "forbidden" as const, text: "REFUSED" }));
    const { api, commands } = makeCommands(service({ answerUnparsed } as Partial<OwnerCommandAdmin>));

    await commands.handle(name, args, ctx(true));

    expect(sentTexts(api)).toEqual(["REFUSED"]);
    const usage = ownerCommandText("ko");
    for (const text of sentTexts(api)) {
      expect(text).not.toBe(usage.grants.usage);
      expect(text).not.toBe(usage.bypass.usage);
      expect(text).not.toBe(usage.project.usage);
    }
  });
});

describe("TelegramOwnerCommands — off 정책이면 프로젝트 목록 숨김 (R-5b)", () => {
  it("off 정책이면 목록 텍스트도 버튼도 보내지 않고 /project use 를 안내한다", async () => {
    const listProjects = vi.fn(() => ({ ok: true as const, text: "acme, diary", projects: ["acme", "diary"], current: "acme", summaries: [] }));
    const { api, commands } = makeCommands(service({ listProjects }), "off");

    await commands.handle("project", "", ctx(true));

    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    const [, text, options] = api.sendMessage.mock.calls[0]!;
    expect(String(text)).not.toContain("acme");
    expect(String(text)).not.toContain("diary");
    expect(String(text)).toContain("/project use");
    expect(options).toBeUndefined();
  });

  it("1:1 에서는 버튼과 함께 고르기 안내를 보낸다", async () => {
    const listProjects = vi.fn(() => ({ ok: true as const, text: "", projects: ["acme"], current: undefined, summaries: [] }));
    const { api, commands } = makeCommands(service({ listProjects }), "on");

    await commands.handle("project", "", ctx(true));

    const [, text, options] = api.sendMessage.mock.calls[0]!;
    expect(text).toBe(telegramText("ko").project.pick);
    expect(options).toHaveProperty("reply_markup");
  });
});

describe("TelegramOwnerCommands — /project new 는 묻지 않고 만든 뒤 첫 실행을 건다 (T-162)", () => {
  const created = (extra: Record<string, unknown> = {}) =>
    vi.fn((_caller: unknown, _bindingKey: string, _seed: Record<string, unknown>) => ({
      ok: true as const,
      text: "CREATED",
      current: "crawl",
      kickoff: "KICKOFF crawl",
      ...extra,
    }));

  it("G1 설명은 시드로, 생성 알림이 먼저 가고 그다음 첫 실행이 1회 걸린다", async () => {
    const createProject = created();
    const made = makeCommands(service({ createProject } as Partial<OwnerCommandAdmin>));
    const order: string[] = [];
    made.api.sendMessage.mockImplementation(async () => {
      order.push("notice");
      return { message_id: 1 };
    });
    made.startRun.mockImplementation(() => order.push("run"));

    await made.commands.handle("project", "new crawl 웹 크롤링", ctx(true));

    expect(createProject).toHaveBeenCalledOnce();
    expect(createProject.mock.calls[0]![2]).toEqual({ name: "crawl", purpose: "웹 크롤링" });
    expect(sentTexts(made.api)).toEqual(["CREATED"]);
    expect(order).toEqual(["notice", "run"]);
    expect(made.startRun).toHaveBeenCalledExactlyOnceWith({
      chatId: CHAT,
      topicId: undefined,
      sessionKey: chatIdToSessionKey(CHAT, "crawl", undefined),
      message: "KICKOFF crawl",
      ownerVerified: true,
      isDirect: true,
    });
  });

  it("G2 포럼 토픽에서 만들면 알림은 그 토픽으로, 첫 실행의 세션 키도 그 토픽", async () => {
    const createProject = created();
    const made = makeCommands(service({ createProject } as Partial<OwnerCommandAdmin>));

    await made.commands.handle("project", "new crawl", ctx(true, 7));

    expect(made.api.sendMessage).toHaveBeenCalledWith(CHAT, "CREATED", { message_thread_id: 7 });
    const run = made.startRun.mock.calls[0]![0] as { sessionKey: string; topicId: number };
    expect(run.topicId).toBe(7);
    expect(run.sessionKey).toBe(chatIdToSessionKey(CHAT, "crawl", 7));
    expect(run.sessionKey).not.toBe(chatIdToSessionKey(CHAT, "crawl", undefined));
  });

  it("G3 토픽에서 온 /project use·delete·목록의 답도 그 토픽으로", async () => {
    const dispatch = vi.fn(async (): Promise<OwnerCommandResult> => ({ ok: true, text: "DONE" }));
    const listProjects = vi.fn(() => ({
      ok: true as const,
      text: "",
      projects: ["acme"],
      current: undefined,
      summaries: [{ name: "acme", current: false, scheduledJobs: 0, deletable: true }],
    }));
    const made = makeCommands(service({ dispatch, listProjects }));

    await made.commands.handle("project", "use acme", ctx(true, 7));
    await made.commands.handle("project", "delete acme", ctx(true, 7));
    await made.commands.handle("project", "", ctx(true, 7));

    for (const call of made.api.sendMessage.mock.calls) {
      expect(call[2]).toMatchObject({ message_thread_id: 7 });
    }
    expect(made.api.sendMessage).toHaveBeenCalledTimes(3);
  });

  it("G4 생성이 실패하면 첫 실행을 걸지 않고 오류 문구만 그 토픽으로", async () => {
    const createProject = vi.fn(() => ({ ok: false as const, kind: "invalid" as const, text: "FAILED" }));
    const made = makeCommands(service({ createProject } as Partial<OwnerCommandAdmin>));

    await made.commands.handle("project", "new crawl", ctx(true, 7));

    expect(made.startRun).not.toHaveBeenCalled();
    expect(made.api.sendMessage.mock.calls).toEqual([[CHAT, "FAILED", { message_thread_id: 7 }]]);
  });

  it("kickoff 가 없는 결과(첫 실행 문구 미조립)면 첫 실행을 걸지 않는다", async () => {
    const createProject = created({ kickoff: undefined });
    const made = makeCommands(service({ createProject } as Partial<OwnerCommandAdmin>));

    await made.commands.handle("project", "new crawl", ctx(true));

    expect(sentTexts(made.api)).toEqual(["CREATED"]);
    expect(made.startRun).not.toHaveBeenCalled();
  });

  it("T-370 첫 실행을 걸 곳이 없으면 kickoff_unavailable 경고를 남기고, 프로젝트 이름 칸은 싣지 않는다", async () => {
    const api = { sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }), editMessageReplyMarkup: vi.fn() };
    const logger = new InMemoryStructuredLogger();
    const commands = new TelegramOwnerCommands({
      api: api as never,
      sender: new TelegramSender(api as never, undefined),
      logger,
      text: telegramText("ko"),
      locale: "ko",
      service: service({ createProject: created() } as Partial<OwnerCommandAdmin>),
      resolveProject: undefined,
      topics: readOnlyTopics(api as never, undefined),
      inlineButtons: "on",
    });

    await commands.handle("project", "new crawl", ctx(true));

    const warns = logger.snapshot().filter((entry) => entry.event === "telegram.project.kickoff_unavailable");
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ level: "warn", chatId: CHAT });
    expect(warns[0]).not.toHaveProperty("project");
    expect(JSON.stringify(warns[0])).not.toContain('"crawl"');
  });
});

// ── T-121 소유자 명령 디스패치 ───────────────────────────────────────────────

const OC = ownerCommandText("ko");
const OWNER_CALLER: OwnerCommandCaller = { source: "channel-message", trust: { reach: "owner-only", trust: "live-owner" } };
const GROUP_CALLER: OwnerCommandCaller = { source: "channel-message", trust: { reach: "third-party", trust: "third-party" } };
const SCOPE = { sessionKey: "s", bindingKey: telegramBindingKey(CHAT) };
const ctxOf = (who: OwnerCommandCaller, isDirect: boolean) => ({ chatId: CHAT, sessionKey: "s", caller: who, isDirect, topicId: undefined, ownerVerified: isDirect });

/** 실제 서비스 — 기능(저장소)은 주지 않는다. 판정 순서는 서비스가 정하므로 그대로 본다. */
const bareService = () => new OwnerCommandService({ locale: "ko", removeProject: noopRemoval });

/** 생성을 기록하는 프로젝트 저장소 대역 — 실제 서비스에 `project` 기능을 준다. */
function recordingProjects() {
  const created: string[] = [];
  const projects: OwnerCommandProjects = {
    listProjectNames: () => ({ ok: true as const, value: [] }),
    resolveBinding: () => undefined,
    setBinding: () => true,
    createProject: (params) => (created.push(params.name), { ok: true } as never),
    deleteProject: () => ({ ok: true }) as never,
    readProjectFile: () => undefined,
  };
  return { projects, created };
}

/** 전송 경로 — `/project` 는 api.sendMessage 로 직접, 그 외는 sender.replyToCommand 로. */
function routes(made: ReturnType<typeof makeCommands>) {
  const reply = vi.spyOn(made.sender, "replyToCommand");
  return {
    replies: () => reply.mock.calls.map(([, text]) => String(text)),
    /** replyToCommand 를 거치지 않고 api.sendMessage 로 바로 간 메시지. */
    direct: () => made.api.sendMessage.mock.calls.length - reply.mock.calls.length,
  };
}

describe("TelegramOwnerCommands — unavailable 은 거부 뒤 (T-121 D4)", () => {
  it.each([
    ["grants", OC.grants.ownerDmOnly],
    ["bypass", OC.bypass.ownerDmOnly],
    ["structure", OC.structure.ownerDmOnly],
    ["project", OC.project.ownerDmOnly],
  ] as const)("T-O1 그룹 호출자의 /%s — 기능이 없어도 unavailable 이 아니라 거부 문장", async (name, refused) => {
    const made = makeCommands(bareService());
    await made.commands.handle(name, "", ctxOf(GROUP_CALLER, false));
    expect(sentTexts(made.api)).toEqual([refused]);
    expect(sentTexts(made.api)).not.toContain(OC.unavailable[name]);
  });

  it("T-O2 소유자 DM + grants 기능 없음 → unavailable 문장 (replyToCommand)", async () => {
    const made = makeCommands(bareService());
    const sent = routes(made);
    await made.commands.handle("grants", "", ctxOf(OWNER_CALLER, true));
    expect(sent.replies()).toEqual([OC.unavailable.grants]);
    expect(sent.direct()).toBe(0);
  });

  it("T-O3 서비스 자체가 없으면 지금처럼 unavailable 이 먼저", async () => {
    const api = { sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }), editMessageReplyMarkup: vi.fn() };
    const commands = new TelegramOwnerCommands({
      api: api as never,
      sender: new TelegramSender(api as never, undefined),
      logger: undefined,
      text: telegramText("ko"),
      locale: "ko",
      service: undefined,
      resolveProject: undefined,
      topics: readOnlyTopics(api as never, undefined),
      inlineButtons: "on",
    });
    await commands.handle("grants", "", ctxOf(GROUP_CALLER, false));
    expect(sentTexts(api)).toEqual([OC.unavailable.grants]);
  });

  it("T-O4 /skills 는 변경 전 순서 그대로 — 기능이 없으면 거부되는 호출자에게도 unavailable", async () => {
    const made = makeCommands(bareService());
    await made.commands.handle("skills", "", ctxOf(GROUP_CALLER, false));
    expect(sentTexts(made.api)).toEqual([OC.unavailable.skills]);
  });
});

describe("TelegramOwnerCommands — 파싱 실패는 서비스가 답한다 (T-121 D3)", () => {
  it("T-U1 /bypass maybe — answerUnparsed 의 결과 문장이 그대로 가고, TG 안에 별도 probe 호출이 없다", async () => {
    for (const [who, reply] of [
      [OWNER_CALLER, { ok: false as const, kind: "invalid" as const, text: "USAGE" }],
      [GROUP_CALLER, { ok: false as const, kind: "forbidden" as const, text: "REFUSED" }],
    ] as const) {
      const answerUnparsed = vi.fn(() => reply);
      const admit = vi.fn(() => undefined);
      const made = makeCommands(service({ answerUnparsed, admit }));
      const sent = routes(made);
      await made.commands.handle("bypass", "maybe", ctxOf(who, true));
      expect(answerUnparsed).toHaveBeenCalledExactlyOnceWith(who, "bypass", SCOPE);
      expect(admit).not.toHaveBeenCalled();
      expect(sent.replies()).toEqual([reply.text]);
      expect(sent.direct()).toBe(0);
    }
  });

  it("T-U1 실제 서비스 — 허용되면 usage, 거부되면 거부 문장", async () => {
    const withBypass = () =>
      new OwnerCommandService({ locale: "ko", bypass: { isOn: () => false, set: () => undefined, clearSession: () => undefined }, removeProject: noopRemoval });
    const owner = makeCommands(withBypass());
    await owner.commands.handle("bypass", "maybe", ctxOf(OWNER_CALLER, true));
    expect(sentTexts(owner.api)).toEqual([OC.bypass.usage]);
    const group = makeCommands(withBypass());
    await group.commands.handle("bypass", "maybe", ctxOf(GROUP_CALLER, false));
    expect(sentTexts(group.api)).toEqual([OC.bypass.ownerDmOnly]);
  });
});

describe("TelegramOwnerCommands — 파싱된 명령은 dispatch 로 (T-121 D1)", () => {
  it.each<[string, string, OwnerCommandRequest]>([
    ["grants", "", { name: "grants", command: { kind: "list" } }],
    ["grants", "revoke 3", { name: "grants", command: { kind: "revoke", n: 3 } }],
    ["bypass", "on", { name: "bypass", command: { kind: "set", on: true } }],
    ["structure", "", { name: "structure", command: { kind: "show" } }],
  ])("T-D1 /%s %s → dispatch 1회, 그 결과가 replyToCommand 로 간다", async (name, args, request) => {
    const dispatch = vi.fn(async (): Promise<OwnerCommandResult> => ({ ok: true, text: `DONE:${name}` }));
    const made = makeCommands(service({ dispatch }));
    const sent = routes(made);
    await made.commands.handle(name as "grants", args, ctx(true));
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(caller, request, SCOPE);
    expect(sent.replies()).toEqual([`DONE:${name}`]);
    expect(sent.direct()).toBe(0);
  });
});

describe("TelegramOwnerCommands — /project (T-121 D8)", () => {
  it.each<[string, OwnerCommandRequest]>([
    ["use acme", { name: "project", command: { kind: "use", name: "acme" } }],
    ["delete acme", { name: "project", command: { kind: "delete", name: "acme" } }],
  ])("T-P1 /project %s 는 dispatch 로 가고 응답은 api.sendMessage", async (args, request) => {
    const dispatch = vi.fn(async (): Promise<OwnerCommandResult> => ({ ok: true, text: "PROJECT-DONE" }));
    // `acme` is not among the deletable rows, so a typed delete skips the yes/no and goes to the service (T-334).
    const listProjects = vi.fn(() => ({ ok: true as const, text: "", projects: [], current: undefined, summaries: [] }));
    const made = makeCommands(service({ dispatch, listProjects }));
    const sent = routes(made);
    await made.commands.handle("project", args, ctx(true));
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(caller, request, SCOPE);
    expect(sentTexts(made.api)).toEqual(["PROJECT-DONE"]);
    expect(sent.replies()).toEqual([]);
  });

  it("T-P2 그룹의 /project new — 거부 문장 1개, 첫 실행 0회, createProject 0회", async () => {
    const { projects, created } = recordingProjects();
    const made = makeCommands(new OwnerCommandService({ locale: "ko", projects, removeProject: storeRemoval(projects) }));
    const sent = routes(made);
    await made.commands.handle("project", "new acme", ctxOf(GROUP_CALLER, false));
    expect(sentTexts(made.api)).toEqual([OC.project.ownerDmOnly]);
    expect(made.startRun).not.toHaveBeenCalled();
    expect(created).toEqual([]);
    expect(sent.replies()).toEqual([]);
  });

  it("T-P3 소유자 DM + project 기능 없음 — unavailable 1개, 첫 실행 0회", async () => {
    const made = makeCommands(bareService());
    const sent = routes(made);
    await made.commands.handle("project", "new acme", ctxOf(OWNER_CALLER, true));
    expect(sentTexts(made.api)).toEqual([OC.unavailable.project]);
    expect(made.startRun).not.toHaveBeenCalled();
    expect(sent.replies()).toEqual([]);
  });

  it("T-P4 설명 없는 /project new — createProject 시드에 이름만 있고 묻는 질문은 없다", async () => {
    const createProject = vi.fn((_c: unknown, _b: string, _seed: Record<string, unknown>) => ({ ok: true as const, text: "CREATED", current: "acme" }));
    const made = makeCommands(service({ createProject } as Partial<OwnerCommandAdmin>));
    const sent = routes(made);
    await made.commands.handle("project", "new acme", ctx(true));
    expect(createProject).toHaveBeenCalledOnce();
    const [, bindingKey, seed] = createProject.mock.calls[0]!;
    expect(bindingKey).toBe(telegramBindingKey(CHAT));
    expect(seed["name"]).toBe("acme");
    expect(seed["purpose"]).toBeUndefined();
    expect(sentTexts(made.api)).toEqual(["CREATED"]);
    expect(sent.replies()).toEqual([]);
  });

  it("T-P5 DM 의 /project — listProjects 1회, prj:use: 버튼 키보드 응답", async () => {
    const listProjects = vi.fn(() => ({ ok: true as const, text: "", projects: ["acme", "diary"], current: "acme", summaries: [] }));
    const made = makeCommands(service({ listProjects }));
    const sent = routes(made);
    const built = vi.mocked(InlineKeyboard).mock.results.length;
    await made.commands.handle("project", "", ctx(true));
    expect(listProjects).toHaveBeenCalledExactlyOnceWith(caller, telegramBindingKey(CHAT));
    const keyboard = vi.mocked(InlineKeyboard).mock.results[built]!.value as { text: ReturnType<typeof vi.fn> };
    expect(keyboard.text.mock.calls).toEqual([
      ["→ acme", expect.stringMatching(/^prj:use:[0-9a-f]{16}$/)],
      ["diary", expect.stringMatching(/^prj:use:[0-9a-f]{16}$/)],
    ]);
    expect(made.api.sendMessage).toHaveBeenCalledExactlyOnceWith(CHAT, telegramText("ko").project.pick, { reply_markup: keyboard });
    expect(sent.replies()).toEqual([]);
  });
});

describe("TelegramOwnerCommands — 전송 경로 (T-121 §4 위험 4)", () => {
  it("T-M1 /project 의 모든 응답(dispatch·거부·unavailable·목록 실패)은 api.sendMessage 로 바로 간다", async () => {
    const answerUnparsed = vi.fn(() => ({ ok: false as const, kind: "invalid" as const, text: "USAGE" }));
    const createProject = vi.fn(() => ({ ok: false as const, kind: "forbidden" as const, text: "REFUSED" }));
    const dispatch = vi.fn(async (): Promise<OwnerCommandResult> => ({ ok: true, text: "USED" }));
    const listProjects = vi.fn(() => ({ ok: false as const, kind: "forbidden" as const, text: "LIST-REFUSED" }));
    const made = makeCommands(service({ answerUnparsed, createProject, dispatch, listProjects } as Partial<OwnerCommandAdmin>));
    const sent = routes(made);
    await made.commands.handle("project", "frob x y", ctx(true));
    await made.commands.handle("project", "new acme", ctx(true));
    await made.commands.handle("project", "use acme", ctx(true));
    await made.commands.handle("project", "", ctx(true));
    expect(sentTexts(made.api)).toEqual(["USAGE", "REFUSED", "USED", "LIST-REFUSED"]);
    expect(sent.replies()).toEqual([]);
  });

  it("T-M2 /project 밖의 응답(dispatch·파싱 실패·unavailable)은 replyToCommand 로 간다", async () => {
    const answerUnparsed = vi.fn(() => ({ ok: false as const, kind: "invalid" as const, text: "USAGE" }));
    const dispatch = vi.fn(async (): Promise<OwnerCommandResult> => ({ ok: true, text: "DONE" }));
    const made = makeCommands(service({ answerUnparsed, dispatch }));
    const sent = routes(made);
    await made.commands.handle("grants", "", ctx(true));
    await made.commands.handle("bypass", "maybe", ctx(true));
    await made.commands.handle("skills", "", ctx(true));
    expect(sent.replies()).toEqual(["DONE", "USAGE", OC.unavailable.skills]);
    expect(sent.direct()).toBe(0);
  });
});

// ── T-164 토픽 모드: 토픽 하나 = 프로젝트 하나 ─────────────────────────────────

describe("TelegramOwnerCommands — 토픽 모드의 /project use·new·버튼 (T-164 D5·D6·D8)", () => {
  const T = telegramText("ko").project;
  const key = (topicId?: number) => telegramBindingKey(TOPIC_CHAT, topicId);
  /** sendMessage 실패를 한 thread 에만 넣는다. */
  const failThread = (h: ReturnType<typeof makeTopicHarness>, thread: number, err: Error) =>
    h.api.sendMessage.mockImplementation(async (...args: unknown[]) => {
      if ((args[2] as { message_thread_id?: number } | undefined)?.message_thread_id === thread) throw err;
      return { message_id: 1 };
    });

  it("C1 이 토픽이 이미 그 프로젝트면 안내만 한다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"], bindings: { [key(374)]: "a" } });
    await h.commands.handle("project", "use a", h.ctx(374));
    expect(h.sent()).toEqual([{ text: T.topicAlready("a"), thread: 374 }]);
    expect(h.api.createForumTopic).not.toHaveBeenCalled();
    expect(h.api.editForumTopic).not.toHaveBeenCalled();
    expect(h.bindings).toEqual({ [key(374)]: "a" });
  });

  it("C2 다른 토픽이 그 프로젝트면 그 토픽에 알리고 여기서는 그쪽을 가리킨다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"], bindings: { [key(374)]: "a", [key(377)]: "b" } });
    const dispatch = vi.spyOn(h.service, "dispatch");
    await h.commands.handle("project", "use b", h.ctx(374));
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0]![2].bindingKey).toBe(key(377));
    expect(h.sent()).toEqual([
      { text: T.topicContinueHere("b"), thread: 377 },
      { text: T.topicElsewhere("b"), thread: 374 },
    ]);
    expect(h.bindings).toEqual({ [key(374)]: "a", [key(377)]: "b" });
    expect(h.api.createForumTopic).not.toHaveBeenCalled();
  });

  it("C3 바인딩 없는 토픽이면 그 토픽을 묶고 이름을 바꾼다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"] });
    await h.commands.handle("project", "use b", h.ctx(377));
    expect(h.bindings).toEqual({ [key(377)]: "b" });
    expect(h.api.editForumTopic).toHaveBeenCalledExactlyOnceWith(TOPIC_CHAT, 377, { name: "b" });
    expect(h.api.createForumTopic).not.toHaveBeenCalled();
    expect(h.sent().map((s) => s.thread)).toEqual([377]);
  });

  it("C3a 바인딩 없는 토픽에서 이미 다른 토픽에 있는 프로젝트를 고르면 알림 2건, 이 토픽은 그대로", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"], bindings: { [key(377)]: "b" } });
    await h.commands.handle("project", "use b", h.ctx(380));
    expect(h.sent()).toEqual([
      { text: T.topicContinueHere("b"), thread: 377 },
      { text: T.topicElsewhere("b"), thread: 380 },
    ]);
    expect(h.bindings).toEqual({ [key(377)]: "b" });
    expect(h.api.editForumTopic).not.toHaveBeenCalled();
  });

  it("C4 다른 프로젝트의 토픽에서 고르고 그 프로젝트 토픽이 없으면 새로 만든다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"], bindings: { [key(374)]: "a" } });
    await h.commands.handle("project", "use b", h.ctx(374));
    expect(h.api.createForumTopic).toHaveBeenCalledExactlyOnceWith(TOPIC_CHAT, "b");
    expect(h.bindings).toEqual({ [key(374)]: "a", [key(100)]: "b" });
    const sent = h.sent();
    expect(sent[0]!.thread).toBe(100);
    expect(sent[1]).toEqual({ text: T.topicCreated("b"), thread: 374 });
  });

  it("C5 서비스가 거부하면 토픽을 만들거나 이름을 바꾸거나 묶지 않는다", async () => {
    for (const bindings of [{ [key(374)]: "a" }, {}, { [key(374)]: "a", [key(377)]: "b" }]) {
      const h = makeTopicHarness({ projects: ["a", "b"], bindings });
      await h.commands.handle("project", "use b", { ...h.ctx(374), caller: GROUP_CALLER });
      expect(h.api.createForumTopic).not.toHaveBeenCalled();
      expect(h.api.editForumTopic).not.toHaveBeenCalled();
      expect(h.bindings).toEqual(bindings);
      expect(h.sent()).toHaveLength(1);
      expect(h.sent()[0]!.thread).toBe(374);
    }
  });

  it("C5 없는 프로젝트면 토픽을 만들지 않고 서비스의 실패 문구만", async () => {
    for (const bindings of [{ [key(374)]: "a" }, {}]) {
      const h = makeTopicHarness({ projects: ["a"], bindings });
      await h.commands.handle("project", "use ghost", h.ctx(374));
      expect(h.api.createForumTopic).not.toHaveBeenCalled();
      expect(h.api.editForumTopic).not.toHaveBeenCalled();
      expect(h.bindings).toEqual(bindings);
      expect(h.sent()).toHaveLength(1);
      expect(h.sent()[0]!.text).toContain("ghost");
    }
  });

  it("C6 목록 버튼도 같은 규칙이고, 답은 버튼이 있던 토픽으로", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"], bindings: { [key(374)]: "a" } });
    await h.commands.handle("project", "", h.ctx(374));
    await h.press("b", 374, useDataOf("b"));
    expect(h.api.createForumTopic).toHaveBeenCalledExactlyOnceWith(TOPIC_CHAT, "b");
    expect(h.bindings[key(374)]).toBe("a");
    expect(h.sent().at(-1)).toEqual({ text: T.topicCreated("b"), thread: 374 });
    const fresh = makeTopicHarness({ projects: ["a", "b"] });
    await fresh.commands.handle("project", "", fresh.ctx(377));
    await fresh.press("b", 377, useDataOf("b"));
    expect(fresh.bindings).toEqual({ [key(377)]: "b" });
    expect(fresh.sent().every((s) => s.thread === 377)).toBe(true);
  });

  it("C7 바인딩 없는 토픽에서 /project new 는 그 토픽을 새 프로젝트로 쓴다", async () => {
    const h = makeTopicHarness({ projects: ["a"] });
    await h.commands.handle("project", "new crawl", h.ctx(377));
    expect(h.api.createForumTopic).not.toHaveBeenCalled();
    expect(h.api.editForumTopic).toHaveBeenCalledExactlyOnceWith(TOPIC_CHAT, 377, { name: "crawl" });
    expect(h.bindings).toEqual({ [key(377)]: "crawl" });
    expect(h.startRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ topicId: 377, sessionKey: chatIdToSessionKey(TOPIC_CHAT, "crawl", 377), message: "KICKOFF crawl" }),
    );
  });

  it("C8 다른 프로젝트의 토픽에서 /project new 는 토픽을 먼저 만들고 그 토픽에서 첫 run", async () => {
    const h = makeTopicHarness({ projects: ["a"], bindings: { [key(374)]: "a" } });
    const order: string[] = [];
    h.api.createForumTopic.mockImplementation(async (_c: number, name: string) => {
      order.push("topic");
      return { message_thread_id: 100, name, icon_color: 0 };
    });
    const create = vi.spyOn(h.service, "createProject").mockImplementation((...args) => {
      order.push("project");
      return OwnerCommandService.prototype.createProject.apply(h.service, args);
    });
    await h.commands.handle("project", "new crawl", h.ctx(374));
    expect(order).toEqual(["topic", "project"]);
    expect(create.mock.calls[0]![1]).toBe(key(100));
    expect(h.bindings).toEqual({ [key(374)]: "a", [key(100)]: "crawl" });
    expect(h.startRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ topicId: 100, sessionKey: chatIdToSessionKey(TOPIC_CHAT, "crawl", 100) }));
    expect(h.sent().at(-1)).toEqual({ text: T.topicCreated("crawl"), thread: 374 });
  });

  it("C8a 프로젝트 만들기가 실패하면 만든 토픽을 지우고 이유를 알린다", async () => {
    const h = makeTopicHarness({ projects: ["a", "crawl"], bindings: { [key(374)]: "a" } });
    await h.commands.handle("project", "new crawl", h.ctx(374));
    expect(h.api.deleteForumTopic).toHaveBeenCalledExactlyOnceWith(TOPIC_CHAT, 100);
    expect(h.bindings).toEqual({ [key(374)]: "a" });
    expect(h.startRun).not.toHaveBeenCalled();
    expect(h.sent()).toHaveLength(1);
    expect(h.sent()[0]!.thread).toBe(374);
  });

  it("C8b 토픽 지우기도 실패하면 던지지 않고 경고 로그 한 줄", async () => {
    const h = makeTopicHarness({ projects: ["a", "crawl"], bindings: { [key(374)]: "a" } });
    h.api.deleteForumTopic.mockRejectedValueOnce(new Error("nope"));
    await expect(h.commands.handle("project", "new crawl", h.ctx(374))).resolves.toBeUndefined();
    expect(h.logger.snapshot().filter((r) => r.event === "telegram.topic.delete_failed")).toHaveLength(1);
    expect(h.sent()).toHaveLength(1);
  });

  it("C8c 토픽을 못 만들면 프로젝트도 만들지 않는다", async () => {
    const h = makeTopicHarness({ projects: ["a"], bindings: { [key(374)]: "a" } });
    h.api.createForumTopic.mockRejectedValueOnce(new Error("not a forum"));
    const create = vi.spyOn(h.service, "createProject");
    await h.commands.handle("project", "new crawl", h.ctx(374));
    expect(create).not.toHaveBeenCalled();
    expect(h.sent()).toEqual([{ text: T.topicCreateFailed("crawl"), thread: 374 }]);
    expect(h.projectNames).toEqual(["a"]);
  });

  it("C9 토픽 없는 1:1·그룹에서는 방 키 그대로이고 토픽 API 를 부르지 않는다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"] });
    await h.commands.handle("project", "use b", h.ctx(undefined));
    await h.commands.handle("project", "new crawl", h.ctx(undefined));
    await h.commands.handle("project", "", h.ctx(undefined));
    await h.press("a", undefined, useDataOf("a"));
    const group = makeTopicHarness({ projects: ["a", "b"] });
    await group.commands.handle("project", "use b", { ...group.ctx(7, { isDirect: false }), caller: OWNER });
    for (const made of [h, group]) {
      expect(made.api.createForumTopic).not.toHaveBeenCalled();
      expect(made.api.editForumTopic).not.toHaveBeenCalled();
      expect(Object.keys(made.bindings).every((k) => k === key())).toBe(true);
    }
    expect(h.bindings[key()]).toBe("a");
  });

  it("D8a 그 프로젝트의 토픽이 지워졌으면 바인딩을 지우고 새 토픽을 만든다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"], bindings: { [key(374)]: "a", [key(377)]: "b" } });
    failThread(h, 377, threadNotFound());
    await h.commands.handle("project", "use b", h.ctx(374));
    expect(h.clear).toHaveBeenCalledExactlyOnceWith(key(377));
    expect(h.api.createForumTopic).toHaveBeenCalledExactlyOnceWith(TOPIC_CHAT, "b");
    expect(h.bindings).toEqual({ [key(374)]: "a", [key(100)]: "b" });
  });

  it("C10 토픽 모드 전환도 보관된 결과를 그 프로젝트의 토픽에 보낸다 (T-163 과 함께)", async () => {
    const kept: MissedNotifications = {
      items: [{ kind: "cronResult", sessionKey: "project:b:tg:1", text: "⏰ [b] 결과", ts: new Date(2026, 9, 23, 9, 0).getTime() }],
      dropped: 0,
    };
    const cases: { bindings: Record<string, string>; topic: number; expected: number }[] = [
      { bindings: { [key(374)]: "a", [key(377)]: "b" }, topic: 374, expected: 377 }, // ⓑ 그 프로젝트의 토픽
      { bindings: {}, topic: 380, expected: 380 }, // ⓒ 이 토픽을 묶는다
      { bindings: { [key(374)]: "a" }, topic: 374, expected: 100 }, // ⓓ 새 토픽
    ];
    for (const c of cases) {
      const takeMissed = vi.fn(() => kept);
      const h = makeTopicHarness({ projects: ["a", "b"], bindings: c.bindings, takeMissed });
      await h.commands.handle("project", "use b", h.ctx(c.topic));
      expect(takeMissed).toHaveBeenCalledExactlyOnceWith("b");
      const shown = h.sent().filter((m) => m.text.includes("⏰ [b] 결과"));
      expect(shown).toHaveLength(1);
      expect(shown[0]!.thread).toBe(c.expected);
    }
    const already = vi.fn(() => kept);
    const same = makeTopicHarness({ projects: ["a", "b"], bindings: { [key(374)]: "b" }, takeMissed: already });
    await same.commands.handle("project", "use b", same.ctx(374));
    expect(already).not.toHaveBeenCalled();
  });

  it("D8b 다른 오류면 지우지도 만들지도 않는다", async () => {
    for (const err of [apiError(429, "Too Many Requests"), apiError(500, "Internal"), apiError(400, "Bad Request: chat not found")]) {
      const h = makeTopicHarness({ projects: ["a", "b"], bindings: { [key(374)]: "a", [key(377)]: "b" } });
      failThread(h, 377, err);
      await h.commands.handle("project", "use b", h.ctx(374));
      expect(h.clear).not.toHaveBeenCalled();
      expect(h.api.createForumTopic).not.toHaveBeenCalled();
      expect(h.bindings).toEqual({ [key(374)]: "a", [key(377)]: "b" });
    }
  });
});

describe("TelegramOwnerCommands — 전환하면 그 프로젝트에 보관된 결과를 보여 준다 (T-163)", () => {
  const KEPT: MissedNotifications = {
    items: [
      { kind: "cronResult", sessionKey: "project:daily:tg:31", text: "⏰ [daily] 알람\n\n본문", ts: new Date(2026, 9, 23, 16, 44).getTime() },
      { kind: "cronResult", sessionKey: "project:daily:tg:31", text: "⏰ [daily] 둘째", ts: new Date(2026, 9, 23, 17, 0).getTime() },
    ],
    dropped: 0,
  };
  const SHOWN = "📬 놓친 결과 2건\n\n[10-23 16:44 · 예약 결과] ⏰ [daily] 알람\n\n본문\n\n[10-23 17:00 · 예약 결과] ⏰ [daily] 둘째";
  /** 피커를 먼저 띄운 뒤(호출 전에 `shown` 으로) 그 버튼의 토큰으로 누름을 만든다. */
  const pick = (name: string) => ({
    token: useTokenOf(name),
    chatId: CHAT,
    pickerMessageId: undefined,
    ownerVerified: true,
    isDirect: true,
    answer: vi.fn(async () => undefined),
  });

  it("C21 텍스트 /project use 가 성공하면 전환 안내 뒤에 보관분을 보낸다", async () => {
    const dispatch = vi.fn(async (): Promise<OwnerCommandResult> => ({ ok: true, text: "SWITCHED" }));
    const takeMissed = vi.fn(() => KEPT);
    const made = makeCommands(service({ dispatch }), "on", takeMissed);
    await made.commands.handle("project", "use daily", ctx(true));
    expect(takeMissed).toHaveBeenCalledExactlyOnceWith("daily");
    expect(sentTexts(made.api)).toEqual(["SWITCHED", SHOWN]);
  });

  it("C22 인라인 피커로 전환해도 같은 보관분을 보낸다", async () => {
    const useProject = vi.fn(() => ({ ok: true as const, text: "", current: "daily" }));
    const takeMissed = vi.fn(() => KEPT);
    const made = makeCommands(service({ useProject, ...listing("daily") }), "on", takeMissed);
    await made.commands.handle("project", "", ctx(true));
    made.api.sendMessage.mockClear();
    await made.commands.pickProject(pick("daily"));
    expect(takeMissed).toHaveBeenCalledExactlyOnceWith("daily");
    expect(sentTexts(made.api)).toEqual([telegramText("ko").project.switchedIndependent("daily"), SHOWN]);
  });

  it("C23 보관분이 없으면 전환 안내 말고는 보내지 않는다", async () => {
    const dispatch = vi.fn(async (): Promise<OwnerCommandResult> => ({ ok: true, text: "SWITCHED" }));
    const made = makeCommands(service({ dispatch }), "on", () => undefined);
    await made.commands.handle("project", "use daily", ctx(true));
    expect(sentTexts(made.api)).toEqual(["SWITCHED"]);
  });

  it("C24 전환이 실패하면 보관함을 꺼내지 않는다 (텍스트·피커)", async () => {
    const dispatch = vi.fn(async (): Promise<OwnerCommandResult> => ({ ok: false, kind: "invalid", text: "NOPE" }) as OwnerCommandResult);
    const useProject = vi.fn(() => ({ ok: false as const, kind: "invalid" as const, text: "NOPE" }));
    const takeMissed = vi.fn(() => KEPT);
    const made = makeCommands(service({ dispatch, useProject, ...listing("ghost") } as Partial<OwnerCommandAdmin>), "on", takeMissed);
    await made.commands.handle("project", "use ghost", ctx(true));
    await made.commands.handle("project", "", ctx(true));
    await made.commands.pickProject(pick("ghost"));
    expect(takeMissed).not.toHaveBeenCalled();
  });

  it("C25 권한이 없는 호출자의 전환은 보관함을 꺼내지 않는다 (텍스트·피커)", async () => {
    const takeMissed = vi.fn(() => KEPT);
    const { projects } = recordingProjects();
    const made = makeCommands(new OwnerCommandService({ locale: "ko", projects, removeProject: storeRemoval(projects) }), "on", takeMissed);
    await made.commands.handle("project", "use daily", ctxOf(GROUP_CALLER, false));
    await made.commands.handle("project", "", ctx(true));
    await made.commands.pickProject({ ...pick("daily"), ownerVerified: false, isDirect: false });
    expect(takeMissed).not.toHaveBeenCalled();
  });

  it("C26 takeMissed 가 주입되지 않아도 전환은 지금처럼 된다", async () => {
    const dispatch = vi.fn(async (): Promise<OwnerCommandResult> => ({ ok: true, text: "SWITCHED" }));
    const made = makeCommands(service({ dispatch }));
    await made.commands.handle("project", "use daily", ctx(true));
    expect(sentTexts(made.api)).toEqual(["SWITCHED"]);
  });
});

describe("TelegramOwnerCommands — 보관분 송신이 실패하면 되넣는다 (T-858)", () => {
  const long = (c: string) => c.repeat(3000);
  const KEPT: MissedNotifications = {
    items: [
      { kind: "cronResult", sessionKey: "project:daily:tg:31", text: long("가"), ts: new Date(2026, 9, 23, 16, 44).getTime() },
      { kind: "cronResult", sessionKey: "project:daily:tg:31", text: long("나"), ts: new Date(2026, 9, 23, 17, 0).getTime() },
    ],
    dropped: 1,
  };
  const switched = () => service({ dispatch: vi.fn(async (): Promise<OwnerCommandResult> => ({ ok: true, text: "SWITCHED" })) });

  it("T-858 C27 /project use 길: 송신 실패는 전환을 막지 않고, 꺼낸 것 전부를 되넣고, 기록은 남기지 않는다", async () => {
    const putBack = vi.fn(() => true);
    const record = vi.fn();
    const made = makeCommands(switched(), "on", () => KEPT, record, putBack);
    made.api.sendMessage.mockResolvedValueOnce({ message_id: 1 }).mockRejectedValueOnce(new Error("socket hang up"));
    await expect(made.commands.handle("project", "use daily", ctx(true))).resolves.not.toThrow();
    expect(putBack).toHaveBeenCalledExactlyOnceWith("daily", KEPT);
    expect(record).not.toHaveBeenCalled();
  });

  it("T-858 C28 둘째 조각이 실패하면 이미 나간 첫 조각은 빼고 되넣는다 (피커 길, T-2014)", async () => {
    const putBack = vi.fn(() => true);
    const useProject = vi.fn(() => ({ ok: true as const, text: "", current: "daily" }));
    const made = makeCommands(service({ useProject, ...listing("daily") }), "on", () => KEPT, undefined, putBack);
    await made.commands.handle("project", "", ctx(true));
    made.api.sendMessage.mockClear();
    made.api.sendMessage
      .mockResolvedValueOnce({ message_id: 1 }) // switch notice
      .mockResolvedValueOnce({ message_id: 2 }) // first part
      .mockRejectedValue(new Error("boom"));
    await made.commands.pickProject({ token: useTokenOf("daily"), chatId: CHAT, pickerMessageId: undefined, ownerVerified: true, isDirect: true, answer: vi.fn(async () => undefined) });
    // The first part held the header and the first item: neither comes back.
    expect(putBack).toHaveBeenCalledExactlyOnceWith("daily", { items: KEPT.items.slice(1), dropped: 0 });
  });

  it("T-2014 F3 /project use 로 돌아올 때도 모델 글은 서식으로, 여러 조각이어도 나간다", async () => {
    const KEPT_MARKDOWN: InboxBatch = { items: [{ ...KEPT.items[0]!, text: `**굵게**\n${long("가")}\n${long("나")}`, format: "markdown" }], dropped: 0 };
    const made = makeCommands(switched(), "on", () => KEPT_MARKDOWN);
    await made.commands.handle("project", "use daily", ctx(true));
    const shown = made.api.sendMessage.mock.calls.filter(([, , options]) => (options as { parse_mode?: string } | undefined)?.parse_mode === "HTML");
    expect(shown.length).toBeGreaterThan(1);
    expect(shown[0]![1]).toContain("<b>굵게</b>");
  });

  it("T-858 C29 되넣는 포트가 없거나 던져도 전환은 계속된다", async () => {
    const none = makeCommands(switched(), "on", () => KEPT);
    none.api.sendMessage.mockResolvedValueOnce({ message_id: 1 }).mockRejectedValue(new Error("boom"));
    await expect(none.commands.handle("project", "use daily", ctx(true))).resolves.not.toThrow();

    const throwing = makeCommands(switched(), "on", () => KEPT, undefined, () => {
      throw new Error("disk full");
    });
    throwing.api.sendMessage.mockResolvedValueOnce({ message_id: 1 }).mockRejectedValue(new Error("boom"));
    await expect(throwing.commands.handle("project", "use daily", ctx(true))).resolves.not.toThrow();
  });
});

describe("TelegramOwnerCommands — 보여 준 보관분은 보여 준 대화의 기록에 (T-232)", () => {
  const KEPT: MissedNotifications = {
    items: [
      { kind: "securityAlert", sessionKey: "project:b:cli:main", text: "⚠️ 경고", ts: new Date(2026, 9, 23, 9, 0).getTime() },
      { kind: "cronResult", sessionKey: "project:b:tg:1", text: "⏰ [b] 결과", ts: new Date(2026, 9, 23, 9, 30).getTime() },
    ],
    dropped: 0,
  };
  const tkey = (topicId?: number) => telegramBindingKey(TOPIC_CHAT, topicId);
  const switched = () => service({ dispatch: vi.fn(async (): Promise<OwnerCommandResult> => ({ ok: true, text: "SWITCHED" })) });

  it("OOB-TG-6 토픽 없는 /project use·피커 — 보낸 뒤 그 채팅의 프로젝트 키로 한 번 기록한다", async () => {
    const order: string[] = [];
    const record = vi.fn((_key: string, _missed: MissedNotifications) => {
      order.push("record");
    });
    const made = makeCommands(switched(), "on", () => KEPT, record);
    made.api.sendMessage.mockImplementation(async () => {
      order.push("send");
      return { message_id: 1 };
    });
    await made.commands.handle("project", "use b", ctx(true));
    expect(record).toHaveBeenCalledExactlyOnceWith(chatIdToSessionKey(CHAT, "b", undefined), KEPT);
    expect(order.at(-1)).toBe("record");
    expect(order.filter((o) => o === "send").length).toBeGreaterThanOrEqual(2);

    const pickRecord = vi.fn();
    const useProject = vi.fn(() => ({ ok: true as const, text: "", current: "b" }));
    const picked = makeCommands(service({ useProject, ...listing("b") }), "on", () => KEPT, pickRecord);
    await picked.commands.handle("project", "", ctx(true));
    await picked.commands.pickProject({ token: useTokenOf("b"), chatId: CHAT, pickerMessageId: undefined, ownerVerified: true, isDirect: true, answer: vi.fn(async () => undefined) });
    expect(pickRecord).toHaveBeenCalledExactlyOnceWith(chatIdToSessionKey(CHAT, "b", undefined), KEPT);
  });

  it.each([
    { path: "elsewhere(그 프로젝트의 토픽)", bindings: { [tkey(374)]: "a", [tkey(377)]: "b" }, topic: 374, expected: 377, press: false },
    { path: "boundHere(이 토픽을 묶음)", bindings: {}, topic: 380, expected: 380, press: false },
    { path: "created(새 토픽)", bindings: { [tkey(374)]: "a" }, topic: 374, expected: 100, press: false },
    { path: "토픽 피커(이 토픽을 묶음)", bindings: {}, topic: 381, expected: 381, press: true },
  ])("OOB-TG-7 토픽 경로 $path — 보관분이 실제로 간 토픽의 키에만 기록한다", async (c) => {
    const record = vi.fn();
    const h = makeTopicHarness({ projects: ["a", "b"], bindings: c.bindings, takeMissed: () => KEPT, recordMissedShown: record });
    if (c.press) {
      await h.commands.handle("project", "", h.ctx(c.topic));
      await h.press("b", c.topic, useDataOf("b"));
    }
    else await h.commands.handle("project", "use b", h.ctx(c.topic));
    const shownIn = h.sent().find((m) => m.text.includes("⏰ [b] 결과"))?.thread;
    expect(shownIn).toBe(c.expected);
    expect(record).toHaveBeenCalledExactlyOnceWith(chatIdToSessionKey(TOPIC_CHAT, "b", c.expected), KEPT);
  });

  it("OOB-TG-8 보관함이 비었으면 기록하지 않는다", async () => {
    const record = vi.fn();
    const made = makeCommands(switched(), "on", () => undefined, record);
    await made.commands.handle("project", "use b", ctx(true));
    expect(record).not.toHaveBeenCalled();
  });

  it("OOB-TG-9 보관분 보내기가 실패하면 기록하지 않는다", async () => {
    const record = vi.fn();
    const made = makeCommands(switched(), "on", () => KEPT, record);
    made.api.sendMessage.mockImplementation(async (_chat: number, text: string) => {
      if (String(text).includes("⏰ [b] 결과")) throw new Error("send failed");
      return { message_id: 1 };
    });
    await made.commands.handle("project", "use b", ctx(true)).catch(() => undefined);
    expect(record).not.toHaveBeenCalled();
  });

  it("OOB-TG-10 기록 콜백이 없어도 보관분은 그대로 보인다", async () => {
    const made = makeCommands(switched(), "on", () => KEPT);
    await made.commands.handle("project", "use b", ctx(true));
    expect(sentTexts(made.api).some((t) => t.includes("⏰ [b] 결과"))).toBe(true);
  });

  it("OOB-TG-11 기록 콜백이 던져도 전환 응답은 그대로이고 오류 문구는 없다", async () => {
    const made = makeCommands(switched(), "on", () => KEPT, () => {
      throw new Error("record broke");
    });
    await expect(made.commands.handle("project", "use b", ctx(true))).resolves.toBeUndefined();
    const texts = sentTexts(made.api);
    expect(texts[0]).toBe("SWITCHED");
    expect(texts.some((t) => t.includes("⏰ [b] 결과"))).toBe(true);
    expect(texts.some((t) => t.includes("record broke"))).toBe(false);
  });
});

describe("TelegramOwnerCommands — 스킬 초안 버튼 (T-266)", () => {
  it("T9 서비스 없음(unavailable) → 팝업만, 메시지 0건, 토픽과 함께 로그 1건", async () => {
    const api = { sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }), editMessageReplyMarkup: vi.fn() };
    const logger = new InMemoryStructuredLogger();
    const commands = new TelegramOwnerCommands({
      api: api as never,
      sender: new TelegramSender(api as never, undefined),
      logger,
      text: telegramText("ko"),
      locale: "ko",
      service: undefined,
      resolveProject: undefined,
      topics: readOnlyTopics(api as never, undefined),
      inlineButtons: "on",
    });
    const answer = vi.fn().mockResolvedValue(true);
    await commands.pressSkillDraft({
      token: "0123456789abcdef",
      action: "a",
      chatId: CHAT,
      messageId: 77,
      ownerVerified: true,
      isDirect: true,
      answer,
    });
    expect(answer).toHaveBeenCalledWith(telegramText("ko").skillDraft.notPermitted);
    expect(api.sendMessage).not.toHaveBeenCalled();
    const pressed = logger.snapshot().filter((entry) => entry.event === "telegram.skill_draft.pressed");
    expect(pressed).toHaveLength(1);
    expect(pressed[0]).toMatchObject({ chatId: CHAT, action: "approve", outcome: "unavailable" });
    expect(pressed[0]).not.toHaveProperty("skill");
  });
});

describe("TelegramOwnerCommands — 스킬 버튼 callback (T-303 → T-1179 [거절] 제거)", () => {
  const withSkills = (approveSkill = vi.fn()) =>
    service({
      available: { grants: true, bypass: true, structure: true, project: true, skills: true },
      approveSkill,
    } as unknown as Partial<OwnerCommandAdmin>);

  it("SC-67 SKILL_DRAFT_CALLBACK 은 a·s 만 받는다 — 재승인 알림의 d 는 T-1179 에 없어져 승인으로 새지 않는다", () => {
    expect(SKILL_DRAFT_CALLBACK.test("sk:0123456789abcdef:d")).toBe(false);
    expect(SKILL_DRAFT_CALLBACK.exec("sk:0123456789abcdef:a")?.[2]).toBe("a");
    expect(SKILL_DRAFT_CALLBACK.exec("sk:0123456789abcdef:s")?.[2]).toBe("s");
    expect(SKILL_DRAFT_CALLBACK.test("sk:0123456789abcdef:x")).toBe(false);
    expect(SKILL_DRAFT_CALLBACK.test("sk:0123456789abcdef:dd")).toBe(false);
  });

  /** 키보드가 만든 승인 토큰을 꺼낸다 — grammy 는 목이라 text() 호출 인자를 본다. */
  function approveTokenOf(keyboard: unknown): string {
    const calls = (keyboard as { text: ReturnType<typeof vi.fn> }).text.mock.calls.map(([, data]) => String(data));
    return /^sk:([0-9a-f]{16}):/.exec(calls.find((d) => d.endsWith(":a"))!)![1]!;
  }
  const RUN = { sessionKey: chatIdToSessionKey(CHAT, undefined, undefined), showToolArgs: true };

  const pressOf = (token: string, action: string, ownerVerified: boolean, answer = vi.fn().mockResolvedValue(true)) => ({
    token,
    action,
    chatId: CHAT,
    messageId: 9,
    ownerVerified,
    isDirect: ownerVerified,
    answer,
  });

  it("T303-KB 소유자의 a → approveSkill 이 (caller, 버튼의 sessionKey, 이름) 으로 1회", async () => {
    const approveSkill = vi.fn(() => ({ ok: true, text: "APPROVED" }));
    const { commands } = makeCommands(withSkills(approveSkill));
    const a = approveTokenOf(commands.skillDraftKeyboard(RUN, "x"));
    await commands.pressSkillDraft(pressOf(a, "a", true));
    expect(approveSkill).toHaveBeenCalledTimes(1);
    expect((approveSkill.mock.calls[0] as unknown[]).slice(1)).toEqual([RUN.sessionKey, "x"]);
  });

  it("T-1274 스킬 초안 버튼은 2분이 지나도 눌리고 하루가 지나면 만료된다", async () => {
    const clock = { t: 1_000_000 };
    const approveSkill = vi.fn(() => ({ ok: true, text: "APPROVED" }));
    const api = {
      sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }),
      editMessageReplyMarkup: vi.fn().mockResolvedValue(true),
    };
    const commands = new TelegramOwnerCommands({
      api: api as never,
      sender: new TelegramSender(api as never, undefined),
      logger: undefined,
      text: telegramText("ko"),
      locale: "ko",
      service: withSkills(approveSkill),
      resolveProject: undefined,
      topics: readOnlyTopics(api as never, undefined),
      inlineButtons: "on",
      nowMs: () => clock.t,
    });
    const fresh = approveTokenOf(commands.skillDraftKeyboard(RUN, "x"));
    clock.t += PROMPT_TTL_MS + 1;
    await commands.pressSkillDraft(pressOf(fresh, "a", true));
    expect(approveSkill).toHaveBeenCalledTimes(1);

    const late = approveTokenOf(commands.skillDraftKeyboard(RUN, "y"));
    clock.t += SKILL_DRAFT_TTL_MS;
    const answer = vi.fn().mockResolvedValue(true);
    await commands.pressSkillDraft(pressOf(late, "a", true, answer));
    expect(approveSkill).toHaveBeenCalledTimes(1);
    expect(answer).toHaveBeenCalledWith(telegramText("ko").skillDraft.expired);
  });

  // T-554 T3: the button removal moved to `remove-buttons.ts`; the skill-draft site keeps its event name.
  it("T-554 T3 소유자의 a 뒤 버튼 지우기가 실패해도 흐름은 그대로, telegram.skill_draft.buttons_close_failed 1회", async () => {
    const approveSkill = vi.fn(() => ({ ok: true, text: "APPROVED" }));
    const logger = new InMemoryStructuredLogger();
    const api = {
      sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }),
      editMessageReplyMarkup: vi.fn().mockRejectedValue(new Error("400: message is not modified")),
    };
    const commands = new TelegramOwnerCommands({
      api: api as never,
      sender: new TelegramSender(api as never, undefined),
      logger,
      text: telegramText("ko"),
      locale: "ko",
      service: withSkills(approveSkill),
      resolveProject: undefined,
      inlineButtons: "on",
      topics: readOnlyTopics(api as never, undefined),
    });
    const a = approveTokenOf(commands.skillDraftKeyboard(RUN, "x"));
    await expect(commands.pressSkillDraft(pressOf(a, "a", true))).resolves.toBeUndefined();

    expect(api.editMessageReplyMarkup).toHaveBeenCalledExactlyOnceWith(CHAT, 9);
    const failures = logger.snapshot().filter((e) => e.event === "telegram.skill_draft.buttons_close_failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ level: "warn", chatId: CHAT, error: "400: message is not modified" });
    // Approve still answers with the result after the failed removal.
    expect(api.sendMessage.mock.calls.map(([, text]) => text)).toContain("APPROVED");
  });
});

// ── T-334 /project list 표 · /project delete 고르기 → 예/아니오 ─────────────────────────────

describe("TelegramOwnerCommands — /project list 표와 /project delete 확인 (T-334 §5 G1~G14b)", () => {
  const P = OC.project;
  const BOUND = telegramBindingKey(CHAT);
  const identity = (line: string) => `# p\n\n## Identity\n\n${line}\n## Always\n`;
  /** The store's archive folder (T-349): the delete question names it. */
  const ARCHIVE_DIR = "/archive";

  /** 실제 서비스 + 메모리 저장소. 이 채팅은 alpha 에 묶여 있다. 시계는 `clock.t` 로 고정한다. */
  function harness(
    options: { names?: string[]; inlineButtons?: "on" | "off"; files?: Record<string, string>; openInCli?: string[] } = {},
  ) {
    const names = [...(options.names ?? ["alpha", "beta", "gamma"])];
    const bindings: Record<string, string> = names.includes("alpha") ? { [BOUND]: "alpha" } : {};
    const clock = { t: Date.parse("2026-11-04T12:00:00.000Z") };
    const projects: OwnerCommandProjects = {
      listProjectNames: () => ({ ok: true as const, value: [...names] }),
      resolveBinding: (key) => bindings[key],
      setBinding: () => true,
      createProject: () => ({ ok: true }) as never,
      deleteProject: () => {
        throw new Error("the store's own delete is not used when removeProject is given");
      },
      readProjectFile: (name) => options.files?.[name],
      archiveDir: ARCHIVE_DIR,
    };
    const removeProject = vi.fn<ProjectRemoval>(async (name) => {
      names.splice(names.indexOf(name), 1);
      return { ok: true, archivedTo: `/archive/${name}` };
    });
    const logger = new InMemoryStructuredLogger();
    // `openInCli`: projects a CLI window has open (T-429); absent, no CLI window is connected.
    const cliWindows = options.openInCli
      ? { cliWindows: { projectOf: () => undefined, openProjects: () => new Set(options.openInCli) } }
      : {};
    const svc = new OwnerCommandService({ locale: "ko", projects, removeProject, logger, nowMs: () => clock.t, ...cliWindows });
    const api = {
      sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }),
      editMessageReplyMarkup: vi.fn().mockResolvedValue(true),
    };
    const commands = new TelegramOwnerCommands({
      api: api as never,
      sender: new TelegramSender(api as never, undefined),
      logger,
      text: telegramText("ko"),
      locale: "ko",
      service: svc,
      resolveProject: (key) => bindings[key],
      topics: readOnlyTopics(api as never, (key) => bindings[key]),
      inlineButtons: options.inlineButtons ?? "on",
      nowMs: () => clock.t,
    });
    const run = (args: string) => commands.handle("project", args, ctxOf(OWNER_CALLER, true));
    /** The last message's text and its buttons as [label, callback data]. */
    const last = () => {
      const call = api.sendMessage.mock.calls.at(-1)!;
      const markup = (call[2] as { reply_markup?: { text: ReturnType<typeof vi.fn> } } | undefined)?.reply_markup;
      return {
        text: String(call[1]),
        options: call[2] as Record<string, unknown> | undefined,
        buttons: (markup?.text.mock.calls ?? []).map(([label, data]) => [String(label), String(data)] as const),
      };
    };
    const tokenOf = (data: string) => PROJECT_DELETE_CALLBACK.exec(data)?.[2];
    const press = async (data: string, who: { ownerVerified: boolean; isDirect: boolean } = { ownerVerified: true, isDirect: true }) => {
      const match = PROJECT_DELETE_CALLBACK.exec(data);
      const answer = vi.fn(async (_text: string | undefined) => true);
      await commands.pressProjectDelete({
        action: match?.[1],
        token: match?.[2],
        chatId: CHAT,
        messageId: 9,
        ...who,
        answer,
      });
      return answer;
    };
    /** Telegram-side log records (the service's own `gateway.*` lines are checked elsewhere). */
    const telegramLogs = () => logger.snapshot().filter((entry) => entry.event.startsWith("telegram."));
    return { api, commands, removeProject, logger, clock, run, last, tokenOf, press, telegramLogs, names, svc };
  }

  it("G1 /project list (정책 on) — HTML 의 <pre> 표, 인라인 키보드 없음", async () => {
    const h = harness();
    await h.run("list");
    expect(h.api.sendMessage).toHaveBeenCalledTimes(1);
    const { text, options } = h.last();
    expect(options).toEqual({ parse_mode: "HTML" });
    expect(text.startsWith("<pre>")).toBe(true);
    expect(text).toContain("</pre>");
    const table = text.slice("<pre>".length, text.indexOf("</pre>"));
    expect(table).toContain(P.table.name);
    expect(table.split("\n").filter((line) => line.startsWith("●"))).toEqual([expect.stringContaining("alpha")]);
    expect(text).toContain(P.tableFooter);
    expect(h.removeProject).not.toHaveBeenCalled();
  });

  it("G2 /project list (정책 off) — G1 과 같은 표, pickerOff 안내가 아니다", async () => {
    const on = harness();
    await on.run("list");
    const off = harness({ inlineButtons: "off" });
    await off.run("list");
    expect(off.last().text).toBe(on.last().text);
    expect(off.last().options).toEqual({ parse_mode: "HTML" });
    expect(off.last().text).not.toContain(telegramText("ko").project.pickerOff);
  });

  it("G4 설명의 < 와 & 는 <pre> 안에서 이스케이프된다", async () => {
    const h = harness({ files: { beta: identity("a <b> & c") } });
    await h.run("list");
    const { text } = h.last();
    const inside = text.slice("<pre>".length, text.indexOf("</pre>"));
    expect(inside).toContain("&lt;b&gt;");
    expect(inside).toContain("&amp;");
    expect(inside).not.toContain("<b>");
  });

  it("G5 /project (정책 on) — 기존 전환 버튼판(prj:use:) 그대로", async () => {
    const h = harness();
    await h.run("");
    const { text, buttons } = h.last();
    expect(text).toBe(telegramText("ko").project.pick);
    expect(buttons.map(([label]) => label)).toEqual(["→ alpha", "beta", "gamma"]);
    for (const [, data] of buttons) expect(data).toMatch(/^prj:use:[0-9a-f]{16}$/);
  });

  it("G6 /project delete — 버튼은 지울 수 있는 beta·gamma 만(prj:del:), 현재 alpha 가 빠진 이유 한 줄, 콜백 ≤ 64바이트", async () => {
    const h = harness();
    await h.run("delete");
    const { text, buttons } = h.last();
    expect(text).toBe([P.deletePick, P.deleteCurrentExcluded("alpha")].join("\n"));
    expect(buttons.map(([label]) => label)).toEqual(["beta", "gamma"]);
    for (const [, data] of buttons) {
      expect(data).toMatch(PROJECT_DELETE_CALLBACK);
      expect(data.startsWith("prj:del:")).toBe(true);
      expect(Buffer.byteLength(data, "utf8")).toBeLessThanOrEqual(64);
    }
    expect(h.removeProject).not.toHaveBeenCalled();
  });

  it("T-429 G1 CLI 창이 연 beta 는 버튼에서 빠지고, 질문 뒤에 내 것 줄 → 다른 창 줄", async () => {
    const h = harness({ openInCli: ["beta"] });
    await h.run("delete");
    const { text, buttons } = h.last();
    expect(text).toBe([P.deletePick, P.deleteCurrentExcluded("alpha"), P.deleteOpenElsewhereExcluded("'beta'")].join("\n"));
    expect(buttons.map(([label]) => label)).toEqual(["gamma"]);
  });

  it("T-429 G2 지울 것 없음 — 없음 뒤 내 것 줄, 다른 창 한 줄(이름 둘)", async () => {
    const h = harness({ openInCli: ["beta", "gamma"] });
    await h.run("delete");
    expect(h.last().text).toBe(
      [P.deleteNone, P.deleteCurrentExcluded("alpha"), P.deleteOpenElsewhereExcluded("'beta', 'gamma'")].join("\n"),
    );
    expect(h.last().buttons).toEqual([]);
  });

  it("G7 지울 것이 없으면 안내만, 버튼 없음", async () => {
    const onlyCurrent = harness({ names: ["alpha"] });
    await onlyCurrent.run("delete");
    expect(onlyCurrent.last().text).toBe([P.deleteNone, P.deleteCurrentExcluded("alpha")].join("\n"));
    expect(onlyCurrent.last().buttons).toEqual([]);
    expect(onlyCurrent.last().options?.["reply_markup"]).toBeUndefined();
    const none = harness({ names: [] });
    await none.run("delete");
    expect(none.last().text).toBe(P.deleteNone);
    expect(none.last().options?.["reply_markup"]).toBeUndefined();
  });

  it("G8 beta 를 누르면 고르기판을 닫고 질문 + 보관 안내 + [예]/[아니오] — 이 시점 삭제 0회", async () => {
    const h = harness();
    await h.run("delete");
    const beta = h.last().buttons.find(([label]) => label === "beta")![1];
    const answer = await h.press(beta);
    expect(answer).toHaveBeenCalledWith(undefined);
    expect(h.api.editMessageReplyMarkup).toHaveBeenCalledWith(CHAT, 9);
    const { text, buttons } = h.last();
    expect(text).toBe(P.deleteConfirm("beta", ARCHIVE_DIR));
    expect(text).toContain(ARCHIVE_DIR);
    expect(buttons.map(([label]) => label)).toEqual([P.deleteYes, P.deleteNo]);
    expect(buttons[0]![1]).toMatch(/^prj:dy:[0-9a-f]{16}$/);
    expect(buttons[1]![1]).toMatch(/^prj:dn:[0-9a-f]{16}$/);
    expect(h.removeProject).not.toHaveBeenCalled();
  });

  /** /project delete → beta → 확인 메시지의 [예]·[아니오] 콜백. */
  async function toConfirm(h: ReturnType<typeof harness>) {
    await h.run("delete");
    await h.press(h.last().buttons.find(([label]) => label === "beta")![1]);
    const [yes, no] = h.last().buttons.map(([, data]) => data);
    return { yes: yes!, no: no! };
  }

  it("G9 [아니오] — 삭제 0회, 취소 안내", async () => {
    const h = harness();
    const { no } = await toConfirm(h);
    await h.press(no);
    expect(h.removeProject).not.toHaveBeenCalled();
    expect(h.last().text).toBe(P.deleteCancelled);
    expect(h.names).toContain("beta");
  });

  it("G10 [예] — deleteProject(beta) 정확히 1회, 결과 문구, 기존 삭제 로그가 나오고 Telegram 로그엔 이름이 없다", async () => {
    const h = harness();
    const { yes } = await toConfirm(h);
    await h.press(yes);
    expect(h.removeProject).toHaveBeenCalledExactlyOnceWith("beta");
    expect(h.last().text).toBe(P.deleted("beta", "/archive/beta"));
    expect(h.logger.snapshot().map((entry) => entry.event)).toContain("gateway.project.delete");
    const pressed = h.telegramLogs().filter((entry) => entry.event === "telegram.project.delete_pressed");
    expect(pressed.map((entry) => entry["outcome"])).toEqual(["asked", "deleted"]);
    for (const name of ["alpha", "beta", "gamma"]) expect(JSON.stringify(h.telegramLogs())).not.toContain(name);
  });

  it("G10 [예] 는 누른 사람의 신뢰로 판정 — 소유자가 아닌 누름은 거부 팝업, 삭제 0회", async () => {
    const h = harness();
    const { yes } = await toConfirm(h);
    const answer = await h.press(yes, { ownerVerified: false, isDirect: false });
    expect(answer).toHaveBeenCalledWith(telegramText("ko").project.notPermitted);
    expect(h.removeProject).not.toHaveBeenCalled();
  });

  it("G11 [예] 두 번 — 두 번째는 만료 팝업, 삭제는 총 1회", async () => {
    const h = harness();
    const { yes } = await toConfirm(h);
    await h.press(yes);
    const second = await h.press(yes);
    expect(second).toHaveBeenCalledWith(P.deleteExpired);
    expect(h.removeProject).toHaveBeenCalledTimes(1);
  });

  it("G12 120초 지난 [예] 는 만료 팝업, 삭제 0회", async () => {
    const h = harness();
    const { yes } = await toConfirm(h);
    h.clock.t += 120_001;
    const answer = await h.press(yes);
    expect(answer).toHaveBeenCalledWith(P.deleteExpired);
    expect(h.removeProject).not.toHaveBeenCalled();
  });

  it("G12 새 /project delete 를 연 뒤의 이전 버튼(고르기·예)은 만료, 삭제 0회", async () => {
    const h = harness();
    const { yes } = await toConfirm(h);
    await h.run("delete");
    const staleYes = await h.press(yes);
    expect(staleYes).toHaveBeenCalledWith(P.deleteExpired);

    await h.run("delete");
    const oldPick = h.last().buttons[0]![1];
    await h.run("delete");
    const stalePick = await h.press(oldPick);
    expect(stalePick).toHaveBeenCalledWith(P.deleteExpired);
    expect(h.removeProject).not.toHaveBeenCalled();
  });

  it("G13 /project delete beta (지울 수 있음) — 고르기 없이 G8 과 같은 확인, 삭제 0회", async () => {
    const h = harness();
    await h.run("delete beta");
    expect(h.api.sendMessage).toHaveBeenCalledTimes(1);
    const { text, buttons } = h.last();
    expect(text).toBe(P.deleteConfirm("beta", ARCHIVE_DIR));
    expect(buttons.map(([label]) => label)).toEqual([P.deleteYes, P.deleteNo]);
    expect(h.removeProject).not.toHaveBeenCalled();
  });

  it("C11 T-349 /project delete beta — 확인 메시지에 서비스 목록의 archiveDir", async () => {
    const h = harness();
    await h.run("delete beta");
    expect(h.last().text).toContain(ARCHIVE_DIR);
    expect(h.last().text).not.toContain("~/.sponge");
  });

  it("C12 T-349 고르기 버튼 콜백 — 버튼을 만들 때의 archiveDir 로 확인, 콜백 중 목록 재조회 0회", async () => {
    const h = harness();
    await h.run("delete");
    const beta = h.last().buttons.find(([label]) => label === "beta")![1];
    const listSpy = vi.spyOn(h.svc, "listProjects");
    await h.press(beta);
    expect(h.last().text).toBe(P.deleteConfirm("beta", ARCHIVE_DIR));
    expect(listSpy).not.toHaveBeenCalled();
    listSpy.mockRestore();
  });

  it("G14 /project delete alpha(현재)·ghost(없음) — 확인 없이 서비스 거부 문구 그대로, 삭제 0회", async () => {
    const h = harness();
    await h.run("delete alpha");
    expect(h.last().text).toBe(P.failed(P.reasons.inUse("alpha"), P.switchFirstHint));
    expect(h.last().buttons).toEqual([]);
    await h.run("delete ghost");
    expect(h.last().text).toBe(P.failed(P.reasons.notFound("ghost"), ""));
    expect(h.last().buttons).toEqual([]);
    expect(h.removeProject).not.toHaveBeenCalled();
  });

  it("T-2058 R-2 목록을 읽은 뒤 요청이 닿기 전에 CLI 창이 닫혀도 확인 없이 지워지지 않고, 다시 치면 확인이 뜬다", async () => {
    const openInCli = ["beta"];
    const h = harness({ openInCli });
    const list = h.svc.listProjects.bind(h.svc);
    const spy = vi.spyOn(h.svc, "listProjects").mockImplementationOnce((...args) => {
      const listed = list(...args);
      openInCli.length = 0; // the window closes right after the listing was read
      return listed;
    });
    await h.run("delete beta");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(openInCli).toEqual([]);
    expect(h.removeProject).not.toHaveBeenCalled();
    expect(h.last().text).toBe(P.failed(P.reasons.unconfirmed("beta"), ""));
    expect(h.last().buttons).toEqual([]);

    await h.run("delete beta");
    expect(h.last().buttons.map(([label]) => label)).toEqual([P.deleteYes, P.deleteNo]);
    await h.press(h.last().buttons[0]![1]);
    expect(h.removeProject).toHaveBeenCalledExactlyOnceWith("beta");
  });

  it("T-2058 T-3 확인이 뜬 뒤 CLI 창이 그 프로젝트를 열면 [예] 여도 다른 창 이유로 거절, 삭제 0회", async () => {
    const openInCli: string[] = [];
    const h = harness({ openInCli });
    await h.run("delete beta");
    const yes = h.last().buttons[0]![1];
    openInCli.push("beta");
    await h.press(yes);
    expect(h.last().text).toBe(P.failed(P.reasons.openElsewhere("beta"), ""));
    expect(h.removeProject).not.toHaveBeenCalled();
  });

  it("G14b 정책 off — delete beta 는 즉시 삭제(기존), 이름 없는 delete 는 사용법, 버튼 0개", async () => {
    const h = harness({ inlineButtons: "off" });
    await h.run("delete beta");
    expect(h.removeProject).toHaveBeenCalledExactlyOnceWith("beta");
    expect(h.last().text).toBe(P.deleted("beta", "/archive/beta"));
    await h.run("delete");
    expect(h.last().text).toBe(P.usage);
    for (const call of h.api.sendMessage.mock.calls) {
      expect((call[2] as { reply_markup?: unknown } | undefined)?.reply_markup).toBeUndefined();
    }
    expect(h.removeProject).toHaveBeenCalledTimes(1);
  });

  it("G6 콜백 패턴은 del·dy·dn 과 16자 hex 토큰만 받는다", () => {
    expect(PROJECT_DELETE_CALLBACK.test("prj:del:0123456789abcdef")).toBe(true);
    expect(PROJECT_DELETE_CALLBACK.test("prj:dy:0123456789abcdef")).toBe(true);
    expect(PROJECT_DELETE_CALLBACK.test("prj:dn:0123456789abcdef")).toBe(true);
    expect(PROJECT_DELETE_CALLBACK.test("prj:use:alpha")).toBe(false);
    expect(PROJECT_DELETE_CALLBACK.test("prj:dy:beta")).toBe(false);
  });
});

describe("TelegramOwnerCommands — 토픽 모드의 /project list (T-334 §5 G3)", () => {
  it("G3 토픽 칸이 붙고, 토픽을 만들거나 바꾸거나 묶지 않는다", async () => {
    const key = (topicId?: number) => telegramBindingKey(TOPIC_CHAT, topicId);
    const bindings = { [key(374)]: "a", [key(377)]: "b" };
    const h = makeTopicHarness({ projects: ["a", "b", "c"], bindings });
    await h.commands.handle("project", "list", h.ctx(374));
    expect(h.sent()).toHaveLength(1);
    const [, text, options] = h.api.sendMessage.mock.calls[0]!;
    expect(options).toEqual({ parse_mode: "HTML", message_thread_id: 374 });
    const table = String(text);
    expect(table).toContain(OC.project.table.topic);
    expect(table).toContain("#374");
    expect(table).toContain("#377");
    expect(h.api.createForumTopic).not.toHaveBeenCalled();
    expect(h.api.editForumTopic).not.toHaveBeenCalled();
    expect(h.api.deleteForumTopic).not.toHaveBeenCalled();
    expect(h.bindings).toEqual(bindings);
  });

  it("G3 토픽 모드가 아니면 토픽 칸이 없다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"] });
    await h.commands.handle("project", "list", h.ctx(undefined));
    expect(String(h.api.sendMessage.mock.calls[0]![1])).not.toContain(OC.project.table.topic);
  });
});

describe("TelegramOwnerCommands — /skills 목록에 공용·번들 읽기 전용 줄 (T-287)", () => {
  /** A real service with a skills fake: no project skills, one shared and one bundled in the model's catalog. */
  function skillsService() {
    const notFound = { ok: false as const, error: { kind: "not_found" as const } };
    return new OwnerCommandService({
      locale: "ko",
      removeProject: noopRemoval,
      skills: {
        list: () => ({ ok: true, value: { active: [], pending: [], entries: [], needsReapproval: [], approvalRecordNewer: false } }),
        catalog: async () => ({
          ok: true,
          value: [
            { name: "shared-one", source: "user" },
            { name: "web-access", source: "bundled" },
          ],
        }),
        unmet: async () => ({ ok: true, value: [] }),
        listTrash: () => notFound,
        restore: () => notFound,
        show: async () => notFound,
        approve: () => notFound,
        remove: () => notFound,
        discard: () => notFound,
      },
    });
  }

  it.each(["", "list"])("SL-17 소유자 DM /skills %s — 메시지 1건, 두 읽기 전용 줄, 버튼 없음", async (args) => {
    const made = makeCommands(skillsService());
    const sent = routes(made);
    await made.commands.handle("skills", args, ctxOf(OWNER_CALLER, true));
    const expected = [OC.skills.listActive(2), OC.skills.listShared("shared-one"), OC.skills.listBundled("web-access")].join("\n");
    expect(sent.replies()).toEqual([expected]);
    expect(sentTexts(made.api).join("\n")).not.toContain("[object Promise]");
    for (const call of made.api.sendMessage.mock.calls) {
      expect((call[2] as { reply_markup?: unknown } | undefined)?.reply_markup).toBeUndefined();
    }
  });

  it("SL-18 그룹 호출자의 /skills — 목록을 읽지 않고 거부 문장 그대로", async () => {
    const made = makeCommands(skillsService());
    await made.commands.handle("skills", "", ctxOf(GROUP_CALLER, false));
    expect(sentTexts(made.api)).toEqual([OC.skills.ownerDmOnly]);
  });
});

describe("TelegramOwnerCommands — pushOwnerInbox 는 다 나갔는지 돌려준다 (T-1660)", () => {
  const kept = (project: string): MissedNotifications => ({
    items: [{ kind: "cronResult", sessionKey: `project:${project}:tg:31`, text: `⏰ [${project}] 결과`, ts: new Date(2026, 10, 26, 9, 1).getTime() }],
    dropped: 0,
  });
  const targets = [
    { topicId: 7, sessionKey: chatIdToSessionKey(CHAT, "crawl", 7) },
    { topicId: undefined, sessionKey: chatIdToSessionKey(CHAT, "daily") },
  ];

  it("H-01 보관분을 보냈거나 없으면 true", async () => {
    const boxes: Record<string, MissedNotifications | undefined> = { crawl: kept("crawl") };
    const made = makeCommands(service({}), "on", (p) => {
      const got = boxes[p];
      delete boxes[p];
      return got;
    });
    await expect(made.commands.pushOwnerInbox(CHAT, targets)).resolves.toBe(true);
    expect(sentTexts(made.api).some((t) => t.includes("[crawl] 결과"))).toBe(true);
    await expect(made.commands.pushOwnerInbox(CHAT, targets)).resolves.toBe(true);
  });

  it("H-02 H-03 대상 하나의 송신이 실패하면 false — 꺼낸 것은 되넣고 다른 대상은 그대로 간다", async () => {
    const putBack = vi.fn(() => true);
    const made = makeCommands(service({}), "on", (p) => kept(p), undefined, putBack);
    made.api.sendMessage.mockRejectedValueOnce(new Error("socket hang up")).mockResolvedValue({ message_id: 2 });
    await expect(made.commands.pushOwnerInbox(CHAT, targets)).resolves.toBe(false);
    expect(putBack).toHaveBeenCalledExactlyOnceWith("crawl", kept("crawl"));
    expect(sentTexts(made.api).some((t) => t.includes("[daily] 결과"))).toBe(true);
  });

  it("H-02 꺼내기가 던져도 false 이고 reject 하지 않는다", async () => {
    const made = makeCommands(service({}), "on", () => {
      throw new Error("disk gone");
    });
    await expect(made.commands.pushOwnerInbox(CHAT, targets)).resolves.toBe(false);
  });
});

describe("T-1617 Telegram /project — 목록을 못 읽으면 그 문구만 보내고 새 프로젝트를 권하지 않는다", () => {
  it("T-1617 B9-O5 실제 서비스가 못 읽음을 돌려주면 그 문구 한 건, 버튼 없음, 생성 없음", async () => {
    const { projects, created } = recordingProjects();
    const unreadable: OwnerCommandProjects = { ...projects, listProjectNames: () => ({ ok: false as const, reason: "broken" }) };
    const real = new OwnerCommandService({ locale: "ko", removeProject: noopRemoval, projects: unreadable });
    const { api, commands } = makeCommands(real, "on");

    await commands.handle("project", "", ctxOf(OWNER_CALLER, true));

    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    const [, text, options] = api.sendMessage.mock.calls[0]!;
    expect(text).toBe(ownerCommandText("ko").project.unreadable);
    expect(options).toBeUndefined();
    expect(created).toEqual([]);
  });
});


describe("TelegramOwnerCommands — 명령 답에는 링크 미리보기 카드가 없다 (T-1926)", () => {
  const OFF = { link_preview_options: { is_disabled: true } };
  const BODY = "example.com/a";
  const replying = (text: string) =>
    service({
      available: { grants: true, bypass: true, structure: true, project: true, browser: true },
      dispatch: vi.fn(() => ({ ok: true as const, text })),
    } as unknown as Partial<OwnerCommandAdmin>);

  function expectOneReplyWithoutPreview(api: ReturnType<typeof makeCommands>["api"]) {
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    const [, text, options] = api.sendMessage.mock.calls[0]!;
    expect(String(text)).toContain(BODY);
    expect(options).toEqual(OFF);
  }

  it("PM-32 나뉘어 나가는 긴 답은 조각마다 끄고 토픽을 지킨다", async () => {
    const long = [`${BODY} ${"a".repeat(3900)}`, "b".repeat(4000), "c".repeat(4000)].join("\n");
    expect(splitForTelegram(long)).toHaveLength(3);
    const { api, commands } = makeCommands(replying(long));
    await commands.handle("grants", "", ctx(true, 7));
    expect(api.sendMessage.mock.calls.map(([, , options]) => options)).toEqual(Array(3).fill({ message_thread_id: 7, ...OFF }));
  });

  it.each([
    ["browser", "history"],
    ["browser", "login https://example.com/a"],
    ["grants", ""],
    ["structure", ""],
  ] as const)("PM-32 /%s %s", async (name, args) => {
    const { api, commands } = makeCommands(replying(`방문 ${BODY}`));
    await commands.handle(name, args, ctx(true));
    expectOneReplyWithoutPreview(api);
  });

  it("PM-32 /skills show — 스킬 본문의 주소", async () => {
    const skills = new OwnerCommandService({
      locale: "ko",
      removeProject: noopRemoval,
      skills: { show: async () => ({ ok: true, value: { content: BODY, tier: "active" } }) } as never,
    });
    const { api, commands } = makeCommands(skills);
    await commands.handle("skills", "show x", ctxOf(OWNER_CALLER, true));
    expectOneReplyWithoutPreview(api);
  });

  it("PM-32 스킬 초안 버튼의 승인 답", async () => {
    const admin = service({
      available: { grants: true, bypass: true, structure: true, project: true, skills: true },
      approveSkill: vi.fn(() => ({ ok: true, text: `APPROVED ${BODY}` })),
    } as unknown as Partial<OwnerCommandAdmin>);
    const { api, commands } = makeCommands(admin);
    const keyboard = commands.skillDraftKeyboard({ sessionKey: chatIdToSessionKey(CHAT, undefined, undefined), showToolArgs: true }, "x");
    const data = (keyboard as unknown as { text: ReturnType<typeof vi.fn> }).text.mock.calls.map(([, d]) => String(d));
    const token = /^sk:([0-9a-f]{16}):/.exec(data.find((d) => d.endsWith(":a"))!)![1]!;
    await commands.pressSkillDraft({
      token,
      action: "a",
      chatId: CHAT,
      messageId: 9,
      ownerVerified: true,
      isDirect: true,
      answer: vi.fn().mockResolvedValue(true),
    });
    expectOneReplyWithoutPreview(api);
  });
});
