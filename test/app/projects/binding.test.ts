import { describe, expect, it, vi } from "vitest";
import {
  resolveChannelProject,
  resolveOriginConversation,
  type ChannelProjectStore,
  type QuickStartCreation,
  type QuickStartCreator,
} from "../../../src/app/projects/binding.js";
import { DEFAULT_PROJECT_ID, normalizeProjectId } from "../../../src/core/routing/session-key.js";
import { QUICK_START_PROJECT_ID } from "../../../src/platform/projects/templates.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

type FakeStoreOptions = {
  bindings?: Record<string, string>;
  names?: string[];
  /** 빠른 시작 생성 포트가 반환할 결과. 미지정 시 성공. */
  createResult?: QuickStartCreation;
};

function makeFakeStore(options: FakeStoreOptions = {}) {
  const bindings = { ...(options.bindings ?? {}) };
  const names = [...(options.names ?? [])];
  const createQuickStart = vi.fn<QuickStartCreator>(() => {
    if (options.createResult && !options.createResult.ok) return options.createResult;
    names.push(QUICK_START_PROJECT_ID);
    return { ok: true };
  });
  const setBinding = vi.fn((channelKey: string, name: string) => {
    bindings[channelKey] = name;
    return true;
  });
  const store: ChannelProjectStore = {
    resolveBinding: (channelKey: string) => bindings[channelKey],
    listProjectNames: () => ({ ok: true as const, value: [...names] }),
    setBinding,
  };
  return { store, createQuickStart, setBinding, bindings };
}

/** T-1565 Q5 — 타입 검사만: 생성 포트 없이는 부를 수 없다(실행하지 않는다). */
export function quickStartPortIsRequired(store: ChannelProjectStore): void {
  // @ts-expect-error createQuickStart 는 필수다
  resolveChannelProject({ store, channelKey: "cli:default" });
}

describe("resolveChannelProject — 기존 바인딩", () => {
  it("이미 바인딩된 채널은 그 프로젝트를 그대로 반환한다", () => {
    const { store, createQuickStart } = makeFakeStore({ bindings: { "cli:default": "stocks" }, names: ["stocks"] });
    const result = resolveChannelProject({ store, createQuickStart, channelKey: "cli:default" });
    expect(result).toEqual({ ok: true, projectId: "stocks" });
    expect(createQuickStart).not.toHaveBeenCalled();
  });
});

describe("resolveChannelProject — 퀵 생성 (레지스트리 비어있음)", () => {
  it("T-1565 정상 생성 → 생성 포트를 들어온 채널 키로 한 번 부르고 daily 에 바인딩", () => {
    const { store, createQuickStart, setBinding } = makeFakeStore({ names: [] });
    const logger = new InMemoryStructuredLogger();
    const result = resolveChannelProject({ store, createQuickStart, channelKey: "cli:default", logger });
    expect(result).toEqual({ ok: true, projectId: QUICK_START_PROJECT_ID });
    expect(createQuickStart.mock.calls).toEqual([["cli:default"]]);
    expect(setBinding.mock.calls).toEqual([["cli:default", QUICK_START_PROJECT_ID]]);
    expect(logger.snapshot().map((e) => e.event)).toEqual(["projects.quickstart.created"]);
  });

  it("동시 진입 경쟁(INFO-04): 생성이 '이미 있음'으로 거부돼도 성공으로 간주하고 바인딩한다", () => {
    const { store, createQuickStart, setBinding } = makeFakeStore({
      names: [],
      createResult: { ok: false, exists: true, reason: `project already exists: ${QUICK_START_PROJECT_ID}` },
    });
    const logger = new InMemoryStructuredLogger();
    const result = resolveChannelProject({ store, createQuickStart, channelKey: "cli:default", logger });

    expect(result).toEqual({ ok: true, projectId: QUICK_START_PROJECT_ID });
    expect(setBinding).toHaveBeenCalledWith("cli:default", QUICK_START_PROJECT_ID);
    expect(logger.snapshot().map((e) => e.event)).toEqual(["projects.quickstart.race_detected"]);
  });

  it("진짜 다른 이유로 생성 실패하면 그대로 실패를 전파한다 (경쟁으로 오인하지 않음)", () => {
    const { store, createQuickStart, setBinding } = makeFakeStore({
      names: [],
      createResult: { ok: false, exists: false, reason: "project.json parse error: boom" },
    });
    const logger = new InMemoryStructuredLogger();
    const result = resolveChannelProject({ store, createQuickStart, channelKey: "cli:default", logger });

    expect(result).toEqual({ ok: false, reason: "project.json parse error: boom" });
    expect(setBinding).not.toHaveBeenCalled();
    expect(logger.snapshot()).toEqual([]);
  });
});

describe("resolveChannelProject — 등록된 프로젝트가 있을 때", () => {
  it("daily가 있으면 daily를 우선 선택한다", () => {
    const { store, createQuickStart, setBinding } = makeFakeStore({ names: ["work", QUICK_START_PROJECT_ID] });
    const result = resolveChannelProject({ store, createQuickStart, channelKey: "cli:default" });
    expect(createQuickStart).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: true, projectId: QUICK_START_PROJECT_ID });
    expect(setBinding).toHaveBeenCalledWith("cli:default", QUICK_START_PROJECT_ID);
  });

  it("daily가 없으면 첫 번째 등록 프로젝트를 선택한다", () => {
    const { store, createQuickStart, setBinding } = makeFakeStore({ names: ["work", "stocks"] });
    const result = resolveChannelProject({ store, createQuickStart, channelKey: "cli:default" });
    expect(createQuickStart).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: true, projectId: "work" });
    expect(setBinding).toHaveBeenCalledWith("cli:default", "work");
  });
});

describe("resolveOriginConversation — 바깥 메시지가 가는 대화 (T-1537)", () => {
  const storeOf = (bindings: Record<string, string>, listed: ReturnType<ChannelProjectStore["listProjectNames"]> = { ok: true, value: [] }) => {
    const resolveBinding = vi.fn((key: string) => bindings[key]);
    const listProjectNames = vi.fn(() => listed);
    return { store: { resolveBinding, listProjectNames }, resolveBinding, listProjectNames };
  };

  it("B1 방의 바인딩 키는 앞(가장 좁은 것)이 이긴다", () => {
    const { store } = storeOf({ topic: "news", room: "crawl" });
    expect(resolveOriginConversation(store, { bindingKeys: ["topic", "room"] }, true)).toEqual({ kind: "room", projectId: "news" });
  });

  it("B2 토픽 키가 바인딩 없으면 방 키의 프로젝트", () => {
    const { store } = storeOf({ room: "crawl" });
    expect(resolveOriginConversation(store, { bindingKeys: ["topic", "room"] }, true)).toEqual({ kind: "room", projectId: "crawl" });
  });

  it("B3 어느 키도 바인딩 없으면 기본 프로젝트", () => {
    const { store } = storeOf({});
    expect(resolveOriginConversation(store, { bindingKeys: ["topic", "room"] }, true)).toEqual({ kind: "room", projectId: DEFAULT_PROJECT_ID });
  });

  it("B4 바인딩 값은 정규화해 돌려준다", () => {
    const { store } = storeOf({ room: "Crawl" });
    expect(resolveOriginConversation(store, { bindingKeys: ["room"] }, true)).toEqual({ kind: "room", projectId: normalizeProjectId("Crawl") });
  });

  it("B5 방이 없고 보관할 수 있는 종류면 none — 저장소를 읽지 않는다", () => {
    const { store, resolveBinding, listProjectNames } = storeOf({ room: "crawl" });
    expect(resolveOriginConversation(store, undefined, true)).toEqual({ kind: "none" });
    expect(resolveBinding).not.toHaveBeenCalled();
    expect(listProjectNames).not.toHaveBeenCalled();
  });

  it("B6 방이 없고 보관할 수 없는 종류(보안 경고)면 소유자 1:1 — 저장소를 읽지 않는다", () => {
    const { store, resolveBinding, listProjectNames } = storeOf({ room: "crawl" });
    expect(resolveOriginConversation(store, undefined, false)).toEqual({ kind: "owner-direct" });
    expect(resolveBinding).not.toHaveBeenCalled();
    expect(listProjectNames).not.toHaveBeenCalled();
  });

  it("B7 키가 하나(토픽 없는 키)여도 같은 규칙 — 방이 있으면 보관 가능 여부와 상관없다", () => {
    expect(resolveOriginConversation(storeOf({ room: "crawl" }).store, { bindingKeys: ["room"] }, false)).toEqual({ kind: "room", projectId: "crawl" });
    expect(resolveOriginConversation(storeOf({}).store, { bindingKeys: ["room"] }, true)).toEqual({ kind: "room", projectId: DEFAULT_PROJECT_ID });
  });
});

describe("T-1822 resolveOriginConversation — 바인딩 없는 방은 직접 친 글과 같은 프로젝트로 본다 (D14)", () => {
  const listedStore = (names: string[]) => {
    const listProjectNames = vi.fn(() => ({ ok: true as const, value: [...names] }));
    return { store: { resolveBinding: vi.fn((_key: string): string | undefined => undefined), listProjectNames }, listProjectNames };
  };

  it.each([
    [["daily", "work"], "daily"],
    [["work", "stocks"], "work"],
    [["stocks"], "stocks"],
    [[], QUICK_START_PROJECT_ID],
  ])("N1 목록 %j → %s, resolveChannelProject 의 선택과 같다", (names, expected) => {
    const origin = resolveOriginConversation(listedStore(names).store, { bindingKeys: ["topic", "room"] }, true);
    expect(origin).toEqual({ kind: "room", projectId: expected });
    const channel = makeFakeStore({ names });
    expect(resolveChannelProject({ store: channel.store, createQuickStart: channel.createQuickStart, channelKey: "room" })).toEqual({
      ok: true,
      projectId: expected,
    });
  });

  it("N2 레지스트리를 못 읽으면 정할 수 없다 — daily 로 꾸미지 않는다", () => {
    const store = {
      resolveBinding: vi.fn((_key: string): string | undefined => undefined),
      listProjectNames: vi.fn(() => ({ ok: false as const, reason: "projects.json cannot be read" })),
    };
    const origin = resolveOriginConversation(store, { bindingKeys: ["room"] }, true);
    expect(origin).toEqual({ kind: "room", projectId: undefined });
  });

  it("N3 바인딩이 있으면 목록을 읽지 않는다", () => {
    const store = {
      resolveBinding: vi.fn((key: string) => (key === "room" ? "crawl" : undefined)),
      listProjectNames: vi.fn(() => ({ ok: true as const, value: ["daily"] })),
    };
    expect(resolveOriginConversation(store, { bindingKeys: ["room"] }, true)).toEqual({ kind: "room", projectId: "crawl" });
    expect(store.listProjectNames).not.toHaveBeenCalled();
  });

  it("N4 읽기만 한다 — 빈 목록이어도 만들거나 묶지 않는다", () => {
    const { store, createQuickStart, setBinding } = makeFakeStore({ names: [] });
    expect(resolveOriginConversation(store, { bindingKeys: ["room"] }, true)).toEqual({ kind: "room", projectId: QUICK_START_PROJECT_ID });
    expect(createQuickStart).not.toHaveBeenCalled();
    expect(setBinding).not.toHaveBeenCalled();
  });
});

describe("T-1617·B19 T-1682 resolveChannelProject — 못 읽는 레지스트리는 빈 레지스트리가 아니다", () => {
  const refused: QuickStartCreation = { ok: false, exists: false, reason: "projects.json cannot be read" };
  function storeWith(listed: ReturnType<ChannelProjectStore["listProjectNames"]>, bound?: string) {
    const createQuickStart = vi.fn<QuickStartCreator>(() => refused);
    const listProjectNames = vi.fn(() => listed);
    const setBinding = vi.fn(() => false);
    const store: ChannelProjectStore = { resolveBinding: () => bound, listProjectNames, setBinding };
    return { store, createQuickStart, listProjectNames, setBinding };
  }

  it("B19 T-1682 B1 못 읽음이면 빠른 시작 생성·바인딩 없이 못 읽음으로 끝난다 (B9-B1 교체)", () => {
    const unread = storeWith({ ok: false, reason: "broken" });
    const result = resolveChannelProject({ store: unread.store, createQuickStart: unread.createQuickStart, channelKey: "cli:default" });
    expect(result).toEqual({ ok: false, reason: "project registry unreadable", unreadable: true });
    expect(unread.createQuickStart).not.toHaveBeenCalled();
    expect(unread.setBinding).not.toHaveBeenCalled();
  });

  it("B19 T-1682 B2 바인딩이 있으면 목록이 못 읽혀도 읽지 않고 그 프로젝트다", () => {
    const bound = storeWith({ ok: false, reason: "broken" }, "work");
    const result = resolveChannelProject({ store: bound.store, createQuickStart: bound.createQuickStart, channelKey: "cli:default" });
    expect(result).toEqual({ ok: true, projectId: "work" });
    expect(bound.listProjectNames).not.toHaveBeenCalled();
  });

  it("B19 T-1682 B3 0개(읽힘)에서 생성이 거절되면 지금처럼 그 사유만 — 못 읽음 표시는 없다", () => {
    const empty = storeWith({ ok: true, value: [] });
    const result = resolveChannelProject({ store: empty.store, createQuickStart: empty.createQuickStart, channelKey: "cli:default" });
    expect(result).toEqual({ ok: false, reason: refused.reason });
    expect("unreadable" in result).toBe(false);
    expect(empty.createQuickStart.mock.calls).toEqual([["cli:default"]]);
  });

  it("T-1617 B9-B2 daily 가 없으면 첫 번째 프로젝트로 묶는다(지금과 같다)", () => {
    const { store, createQuickStart } = storeWith({ ok: true, value: ["alpha"] });
    expect(resolveChannelProject({ store, createQuickStart, channelKey: "cli:default" })).toEqual({ ok: true, projectId: "alpha" });
    expect(createQuickStart).not.toHaveBeenCalled();
  });
});
