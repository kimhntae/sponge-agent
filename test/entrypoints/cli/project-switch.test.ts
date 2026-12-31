/**
 * T-884 — `/project use` 전환 뒤 화면: 다른 대화면 다시 그린 뒤 안내, 같은 키·안내 없음이면 화면 유지.
 * T-890 — 전환은 끝났을 때 풀리는 약속을 돌려주고(거부 없음), `/project new` 는 그 뒤에 킥오프를 보낸다.
 * T-2424 — 그 약속은 옮겼는지를 돌려준다. 옮기지 못했으면 킥오프를 보내지 않는다.
 */
import { describe, expect, it } from "vitest";
import { createSwitchSession } from "../../../src/entrypoints/cli/project-switch.js";
import { createOwnerCommandHandlers } from "../../../src/entrypoints/cli/owner-commands.js";
import { ownerCommandText } from "../../../src/core/commands/owner-command-text.js";
import type { SessionInitResult } from "../../../src/contracts/gateway/payloads.js";

function setup(options: { current?: string; reject?: boolean } = {}) {
  const events: string[] = [];
  const applied: SessionInitResult[] = [];
  let resolveInit: (() => void) | undefined;
  const answer = (key: string): SessionInitResult => ({ sessionKey: key, bypass: true, trust: { reach: "owner-only", trust: "live-owner" } });
  const sessionSwitch = createSwitchSession({
    currentKey: () => ("current" in options ? options.current : "project:a:cli:main"),
    apply: (result) => {
      applied.push(result);
      events.push(`apply:${result.sessionKey}`);
    },
    init: (key, redraw) =>
      new Promise<SessionInitResult>((resolve, reject) => {
        events.push(`init:${key}:${redraw ? "redraw" : "plain"}`);
        resolveInit = () => {
          if (options.reject) reject(new Error("boom"));
          else {
            // The client draws the screen while the answer is handled, before the promise resolves.
            if (redraw) events.push("redrawn");
            resolve(answer(key));
          }
        };
      }),
    show: (text) => events.push(`show:${text}`),
    failedNotice: "FAILED",
    warn: (event) => events.push(`warn:${event}`),
  });
  const settle = async () => {
    resolveInit?.();
    await new Promise((r) => setTimeout(r, 0));
  };
  return { sessionSwitch, events, settle, applied, answer };
}

describe("createSwitchSession (T-884)", () => {
  it("C8 다른 키 — redraw 요청 → 화면 다시 그림 → 결과 적용 → 안내 (안내가 맨 뒤)", async () => {
    const t = setup();
    t.sessionSwitch("project:b:cli:main", "NOTICE");
    await t.settle();
    expect(t.events).toEqual([
      "init:project:b:cli:main:redraw",
      "redrawn",
      "apply:project:b:cli:main",
      "show:NOTICE",
    ]);
  });

  it("C10 같은 키 — redraw 없이 안내만 바로 띄운다", async () => {
    const t = setup({ current: "project:b:cli:main" });
    t.sessionSwitch("project:b:cli:main", "NOTICE");
    await t.settle();
    expect(t.events).toContain("init:project:b:cli:main:plain");
    expect(t.events).not.toContain("redrawn");
    expect(t.events.filter((e) => e === "show:NOTICE")).toHaveLength(1);
  });

  it("C5 안내 없는 전환 — redraw 없음, 안내 없음", async () => {
    const t = setup();
    t.sessionSwitch("project:c:cli:main");
    await t.settle();
    expect(t.events).toEqual(["init:project:c:cli:main:plain", "apply:project:c:cli:main"]);
  });

  it("C12 session.init 실패 — 경고를 남기고 '전환됨' 안내 대신 실패 안내를 띄운다 (재시도 없음, T-1263)", async () => {
    const t = setup({ reject: true });
    t.sessionSwitch("project:b:cli:main", "NOTICE");
    await t.settle();
    expect(t.events).toEqual([
      "init:project:b:cli:main:redraw",
      "warn:cli.session.init.failed",
      "show:FAILED",
    ]);
  });
});

describe("T-1213 전환 — 표시는 서버 응답으로만", () => {
  it("SW1 응답 전에는 키도 표시도 적용하지 않는다 (T-1228)", () => {
    const t = setup();
    t.sessionSwitch("project:b:cli:main", "NOTICE");
    expect(t.events).toEqual(["init:project:b:cli:main:redraw"]);
    expect(t.applied).toEqual([]);
  });

  it("SW2 응답이 오면 서버 응답 객체로 한 번 적용한다 — 키만 있는 객체가 아니다", async () => {
    const t = setup();
    t.sessionSwitch("project:b:cli:main", "NOTICE");
    await t.settle();
    expect(t.applied).toEqual([t.answer("project:b:cli:main")]);
  });

  it("SW3 session.init 이 거부되면 적용하지 않는다 — 표시가 그대로다", async () => {
    const t = setup({ reject: true });
    t.sessionSwitch("project:b:cli:main", "NOTICE");
    await t.settle();
    expect(t.applied).toEqual([]);
  });
});

describe("전환 약속 (T-890)", () => {
  it.each<[string, { current?: string; reject?: boolean }, string | undefined]>([
    ["P1 다른 키 + 안내", {}, "NOTICE"],
    ["P2 session.init 실패", { reject: true }, "NOTICE"],
    ["P3 같은 키 + 안내", { current: "project:b:cli:main" }, "NOTICE"],
    ["P4 안내 없음", {}, undefined],
  ])("%s — 거부 없이 풀리고, 풀릴 때 할 일이 이미 끝나 있다", async (_label, options, notice) => {
    const t = setup(options);
    const done = t.sessionSwitch("project:b:cli:main", notice);
    await t.settle();
    await expect(done).resolves.toBe(options.reject !== true);
    if (notice !== undefined) expect(t.events.filter((e) => e === (options.reject ? "show:FAILED" : "show:NOTICE"))).toHaveLength(1);
    if (options.reject) expect(t.events).not.toContain("show:NOTICE");
    if (options.reject) expect(t.events).toContain("warn:cli.session.init.failed");
  });
});

describe("/project new 화면 순서 — 실제 전환과 함께 (T-890)", () => {
  const T = ownerCommandText("ko");

  function wire(options: { reject?: boolean } = {}) {
    const events: string[] = [];
    const sessionSwitch = createSwitchSession({
      currentKey: () => "project:alpha:cli:main",
      apply: () => undefined,
      init: (key, redraw) =>
        new Promise<SessionInitResult>((resolve, reject) => {
          events.push(`init:${redraw ? "redraw" : "plain"}`);
          // The answer arrives a moment later; the client clears the screen while handling it.
          setTimeout(() => {
            if (options.reject) {
              reject(new Error("boom"));
              return;
            }
            if (redraw) events.push("cleared");
            resolve({ sessionKey: key });
          }, 5);
        }),
      show: (text) => events.push(`show:${text}`),
      failedNotice: "FAILED",
      warn: (event) => events.push(`warn:${event}`),
    });
    const handlers = createOwnerCommandHandlers({
      locale: "ko",
      request: async () => ({ sessionKey: "project:crawl:cli:main", text: "CREATED", kickoff: "KICKOFF" }),
      show: (text) => events.push(`show:${text}`),
      sessionKey: () => "project:alpha:cli:main",
      switchSession: sessionSwitch,
      sendMessage: (message, key) => {
        events.push(`send:${message}:${key}`);
        return true;
      },
      setBypass: () => undefined,
      bypassUnreadable: "UNREADABLE",
    });
    return { handlers, events };
  }

  it("T890-E1 화면 비움 → 생성 알림 → 킥오프 → '작성 중' (킥오프가 화면 비움보다 앞서지 않는다)", async () => {
    const { handlers, events } = wire();
    await handlers.project("new crawl");
    expect(events).toEqual([
      "init:redraw",
      "cleared",
      "show:CREATED",
      "send:KICKOFF:project:crawl:cli:main",
      `show:${T.project.drafting}`,
    ]);
  });

  it("T890-N4 전환의 session.init 이 실패하면 킥오프를 보내지 않고, 실패 안내 뒤 초안을 부탁하라는 한 줄을 보인다 (T-1263, T-2424)", async () => {
    const { handlers, events } = wire({ reject: true });
    await handlers.project("new crawl");
    expect(events).toEqual([
      "init:redraw",
      "warn:cli.session.init.failed",
      "show:FAILED",
      `show:${T.project.draftNotRequested}`,
    ]);
  });
});
