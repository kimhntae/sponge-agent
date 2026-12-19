/**
 * T-556 D15(K15) — `session.init` 을 handlers 폴더 팩토리로 옮겼다. 조립이 넘기는 포트를 가짜로 채워 RPC 계약을 본다.
 * 실제 조립·e2e 는 gateway-boot-wiring(W5)·session-init-canonical-key(T5·T6)가 지킨다.
 */
import { describe, expect, it } from "vitest";
import { buildSessionInitHandler, type SessionInitHandlerDeps } from "../../../../src/adapters/gateway/handlers/session-init-handler.js";
import type { MethodContext } from "../../../../src/adapters/gateway/handler-types.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import type { MissedNotifications } from "../../../../src/contracts/gateway/missed-notifications.js";
import { createMissedDelivery } from "../../../../src/app/projects/missed-delivery.js";
import { CommandLaneRegistry } from "../../../../src/core/concurrency/command-lane.js";
import type { SessionTrust } from "../../../../src/contracts/projects/context.js";
import { ownerCommandText } from "../../../../src/core/commands/owner-command-text.js";
import { parseSessionInitOk } from "../../../../src/contracts/gateway/payloads.js";
import type { InboxBatch } from "../../../../src/contracts/projects/missed-inbox-file.js";
import { handlerText } from "../../../../src/adapters/gateway/handlers/handler-text.js";

const TRUST: SessionTrust = { reach: "owner-only", trust: "live-owner" };

/** The inbox the cases fake; it is wired as the delivery's inbox (`createMissedDelivery`). */
type InboxFakes = {
  takeMissed?: (projectId: string) => MissedNotifications | undefined;
  confirmMissed?: (projectId: string) => void;
  putBackMissed?: (projectId: string, missed: MissedNotifications) => boolean;
};

function setup(options: Partial<SessionInitHandlerDeps> & InboxFakes = {}) {
  const { takeMissed = () => undefined, confirmMissed = () => {}, putBackMissed = () => false, ...overrides } = options;
  const logger = new InMemoryStructuredLogger();
  const attached: Array<{ key: string; attach: { ownerVerified: boolean; cwd: string } }> = [];
  const recorded: Array<{ key: string; count: number }> = [];
  const deps: SessionInitHandlerDeps = {
    logger,
    locale: "ko",
    resolveCliProject: () => ({ ok: true, projectId: "daily" }),
    attachSession: (key, attach) => {
      attached.push({ key, attach });
      return { ok: true, trust: TRUST };
    },
    enterSeat: () => {},
    deliverMissed: createMissedDelivery({ take: takeMissed, confirmTaken: confirmMissed, putBack: putBackMissed }, new CommandLaneRegistry()),
    recordInbox: (key, missed) => recorded.push({ key, count: missed.items.length }),
    loadRegistry: () => ({ ok: true, value: { projects: {}, lastProject: {} }, invalidEntries: [] }),
    workspaceDir: (key) => `/home/${key}`,
    systemJobs: () => [],
    bypassOn: () => false,
    ...overrides,
  };
  const handlers = buildSessionInitHandler(deps);
  const connectionCalls: string[] = [];
  const context: MethodContext = {
    remoteTrusted: true,
    connection: {
      attachSession: (key: string) => connectionCalls.push(`session:${key}`),
      attachWindow: (key: string) => connectionCalls.push(`window:${key}`),
    } as unknown as MethodContext["connection"],
  };
  const init = (params: unknown, ctx: MethodContext | undefined = context) =>
    handlers["session.init"]!(params, ctx) as Promise<Record<string, unknown>>;
  return { logger, attached, recorded, handlers, init, connectionCalls };
}

describe("T-556 session.init 핸들러 팩토리", () => {
  it("C-SI1 팩토리가 돌려주는 표의 키는 session.init 하나다", () => {
    expect(Object.keys(setup().handlers)).toEqual(["session.init"]);
  });

  it("C-SI2 요청 키는 정규형으로 한 번 바꿔 attach·연결·응답에 같은 키를 쓴다", async () => {
    const t = setup();
    const result = await t.init({ cwd: "/tmp", sessionKey: "  Project:Alpha:CLI:Main " });
    expect(result["ok"]).toBe(true);
    expect(result["sessionKey"]).toBe("project:alpha:cli:main");
    expect(t.attached.map((a) => a.key)).toEqual(["project:alpha:cli:main"]);
    expect(t.connectionCalls).toContain("session:project:alpha:cli:main");
  });

  it("키가 없으면 CLI 채팅방 바인딩으로 project:<id>:cli:main 을 만든다", async () => {
    const t = setup({ resolveCliProject: () => ({ ok: true, projectId: "work" }) });
    const result = await t.init({ cwd: "/tmp" });
    expect(result["sessionKey"]).toBe("project:work:cli:main");
    expect(result["workspaceDir"]).toBe("/home/project:work:cli:main");
  });

  it("바인딩을 못 풀면 그 이유로 거절하고 attach 하지 않는다", async () => {
    const t = setup({ resolveCliProject: () => ({ ok: false, reason: "no project" }) });
    expect(await t.init({ cwd: "/tmp" })).toEqual({ ok: false, reason: "no project" });
    expect(t.attached).toHaveLength(0);
  });

  it.each(["ko", "en"] as const)("B19 T-1682 S1·S2 프로젝트 목록을 못 읽으면(%s) /project list 의 못 읽음 문구로 거절하고 attach 하지 않는다", async (locale) => {
    const t = setup({ locale, resolveCliProject: () => ({ ok: false, reason: "project registry unreadable", unreadable: true }) });
    expect(await t.init({ cwd: "/tmp" })).toEqual({ ok: false, reason: ownerCommandText(locale).project.unreadable });
    expect(t.attached).toHaveLength(0);
  });

  it("PM-14 C-SI3 다른 채널 소유 키는 거절하고 연결에 세션을 기록하지 않으며 경고를 한 번 남긴다", async () => {
    const t = setup({ attachSession: () => ({ ok: false, reason: "channel_owned_key" }) });
    const result = await t.init({ cwd: "/tmp", sessionKey: "project:p:telegram:dm:1" });
    expect(result["ok"]).toBe(false);
    expect(typeof result["reason"]).toBe("string");
    expect(t.connectionCalls).toEqual([]);
    expect(t.logger.snapshot().filter((e) => e.event === "gateway.session.init.channel_owned_key")).toHaveLength(1);
  });

  it("PM-16 C-SI4 정상 init 은 attachSession 을 정확히 한 번, 서버 판정 owner·cwd 로 부른다", async () => {
    const ok = setup();
    await ok.init({ cwd: "/work", sessionKey: "project:p:cli:main" });
    expect(ok.attached).toEqual([{ key: "project:p:cli:main", attach: { ownerVerified: true, cwd: "/work" } }]);
    const untrusted = setup();
    await untrusted.init({ cwd: "/work", sessionKey: "project:p:cli:main" }, {});
    expect(untrusted.attached[0]!.attach.ownerVerified).toBe(false);
  });

  it("C-SI5 wantsMissed 면 받은 알림을 순서대로 싣고 이 대화에 기록한다 — 아니면 꺼내지 않는다", async () => {
    const missed: MissedNotifications = {
      items: [
        { kind: "notice", sessionKey: "project:p:cli:main", text: "a", ts: 1 },
        { kind: "notice", sessionKey: "project:p:cli:main", text: "b", ts: 2 },
      ],
      dropped: 0,
    } as MissedNotifications;
    const taken: string[] = [];
    const t = setup({ takeMissed: (projectId: string) => (taken.push(projectId), missed) });
    const result = await t.init({ cwd: "/tmp", sessionKey: "project:p:cli:main", wantsMissed: true });
    expect(result["missed"]).toEqual(missed);
    expect(taken).toEqual(["p"]);
    expect(t.recorded).toEqual([{ key: "project:p:cli:main", count: 2 }]);

    const old = setup({ takeMissed: (projectId: string) => (taken.push(projectId), missed) });
    const oldResult = await old.init({ cwd: "/tmp", sessionKey: "project:p:cli:main" });
    expect(oldResult).not.toHaveProperty("missed");
    expect(taken).toEqual(["p"]);
  });

  it("T-1229 9a 꺼낸 보관분을 대화에 기록한 뒤에만 그 프로젝트로 전달 확인을 부른다", async () => {
    const missed = {
      items: [{ kind: "notice", sessionKey: "project:p:cli:main", text: "a", ts: 1 }],
      dropped: 0,
    } as MissedNotifications;
    const order: string[] = [];
    const t = setup({
      takeMissed: () => missed,
      recordInbox: () => order.push("record"),
      confirmMissed: (projectId: string) => order.push(`confirm:${projectId}`),
    });
    await t.init({ cwd: "/tmp", sessionKey: "project:p:cli:main", wantsMissed: true });
    expect(order).toEqual(["record", "confirm:p"]);

    const none = setup({ takeMissed: () => undefined, confirmMissed: (projectId: string) => order.push(`confirm:${projectId}`) });
    await none.init({ cwd: "/tmp", sessionKey: "project:p:cli:main", wantsMissed: true });
    expect(order).toEqual(["record", "confirm:p"]);
  });

  it("S-F1 보관분을 대화에 기록하다 던지면 되넣고 missed 없이 답하며 경고를 남긴다 (T-1240 D4)", async () => {
    const missed = { items: [{ kind: "notice", sessionKey: "project:p:cli:main", text: "a", ts: 1 }], dropped: 0 } as MissedNotifications;
    const order: string[] = [];
    const t = setup({
      takeMissed: () => missed,
      recordInbox: () => {
        throw new Error("disk full");
      },
      putBackMissed: () => (order.push("putBack"), true),
      confirmMissed: () => order.push("confirm"),
    });
    const result = await t.init({ cwd: "/tmp", sessionKey: "project:p:cli:main", wantsMissed: true });
    expect(result).not.toHaveProperty("missed");
    expect(order).toEqual(["putBack"]);
    const warns = t.logger.snapshot().filter((e) => e.event === "gateway.session.init.missed_deliver_failed");
    expect(warns).toHaveLength(1);
    expect(warns[0]?.level).toBe("warn");
  });

  it("S-F2 되넣기도 던져도 핸들러는 답하고 같은 경고 1건 (T-1240 D4)", async () => {
    const missed = { items: [{ kind: "notice", sessionKey: "project:p:cli:main", text: "a", ts: 1 }], dropped: 0 } as MissedNotifications;
    const t = setup({
      takeMissed: () => missed,
      recordInbox: () => {
        throw new Error("disk full");
      },
      putBackMissed: () => {
        throw new Error("readonly");
      },
    });
    const result = await t.init({ cwd: "/tmp", sessionKey: "project:p:cli:main", wantsMissed: true });
    expect(result).not.toHaveProperty("missed");
    const warns = t.logger.snapshot().filter((e) => e.event === "gateway.session.init.missed_deliver_failed");
    expect(warns).toHaveLength(1);
  });

  it("C-SI6 telegram 바인딩 유무가 telegramBound 로, cronJobsFor 는 주입됐을 때만 cronJobs 로 실린다", async () => {
    const bound = setup({
      loadRegistry: () => ({ ok: true, value: { projects: {}, lastProject: { "telegram:dm:1": "p" } }, invalidEntries: [] }),
      cronJobsFor: () => [],
    });
    const r1 = await bound.init({ cwd: "/tmp", sessionKey: "project:p:cli:main" });
    expect(r1["telegramBound"]).toBe(true);
    expect(r1["cronJobs"]).toEqual([]);

    const unbound = setup();
    const r2 = await unbound.init({ cwd: "/tmp", sessionKey: "project:p:cli:main" });
    expect(r2["telegramBound"]).toBe(false);
    expect(r2).not.toHaveProperty("cronJobs");

    const unreadable = setup({ loadRegistry: () => ({ ok: false, reason: "broken" }) });
    const r3 = await unreadable.init({ cwd: "/tmp", sessionKey: "project:p:cli:main" });
    expect(r3).not.toHaveProperty("telegramBound");
  });

  it("C-SI7 응답 시점의 이 프로젝트·전역 실행 중 시스템 잡을 싣는다", async () => {
    const t = setup({
      systemJobs: () => [
        { job: "daily-log", projectId: "p", running: true, consecutiveFailures: 0 },
        { job: "daily-log", projectId: "q", running: true, consecutiveFailures: 0 },
        { job: "cleanup", running: true, consecutiveFailures: 0 },
        { job: "idle", projectId: "p", running: false, consecutiveFailures: 0 },
      ],
    });
    const result = await t.init({ cwd: "/tmp", sessionKey: "project:p:cli:main" });
    expect(result["runningSystemJobs"]).toEqual([{ job: "daily-log", projectId: "p" }, { job: "cleanup" }]);
  });

  it("잘못된 파라미터는 attach 없이 { ok: false } 로 답한다", async () => {
    const t = setup();
    const result = await t.init({ cwd: 1 });
    expect(result["ok"]).toBe(false);
    expect(t.attached).toHaveLength(0);
  });
});

describe("T-1213 session.init 응답의 bypass — 서버 저장소가 원천", () => {
  it("S1 bypass 는 정규화한 키로 읽고, 그 키가 켜져 있으면 응답 bypass:true", async () => {
    const asked: string[] = [];
    const t = setup({
      bypassOn: (key) => {
        asked.push(key);
        return key === "project:alpha:cli:main";
      },
    });
    const result = await t.init({ cwd: "/tmp", sessionKey: "  Project:Alpha:CLI:Main " });
    expect(asked).toEqual([result["sessionKey"]]);
    expect(result["bypass"]).toBe(true);
  });

  it("S2 꺼져 있거나 다른 키에만 켜져 있으면 bypass:false — 칸을 비우지 않는다", async () => {
    const off = await setup({ bypassOn: () => false }).init({ cwd: "/tmp", sessionKey: "project:alpha:cli:main" });
    expect(off["bypass"]).toBe(false);
    const other = await setup({ bypassOn: (key) => key === "project:beta:cli:main" }).init({ cwd: "/tmp", sessionKey: "project:alpha:cli:main" });
    expect(other["bypass"]).toBe(false);
  });
});

describe("session.init — 보관함 손상 표지 (T-1317)", () => {
  it("DM-S1 보관함이 표지 묶음을 내면 응답 missed.damage 에 그대로 싣고 전달 확인을 부른다", async () => {
    const missed: MissedNotifications = {
      items: [],
      dropped: 0,
      damage: [{ kind: "corrupt", ts: 1, backupPath: "/state/p/missed-notifications.json.corrupt-1", lost: 2 }],
    };
    const confirms: string[] = [];
    const t = setup({ takeMissed: () => missed, confirmMissed: (id) => void confirms.push(id) });
    const result = await t.init({ cwd: "/tmp", sessionKey: "project:p:cli:main", wantsMissed: true });
    expect(result["missed"]).toEqual(missed);
    expect(confirms).toEqual(["p"]);
  });
});

describe("session.init — 보관한 파일은 터미널에 경로 줄로 (T-1914)", () => {
  const KEY = "project:p:cli:main";
  const withFiles: InboxBatch = {
    items: [
      {
        kind: "cronResult",
        sessionKey: KEY,
        text: "⏰ 결과",
        ts: 1,
        files: [
          { path: "/real/p/a.pdf", name: "a.pdf", kind: "document" },
          { path: "/real/p/deleted.png", name: "deleted.png", kind: "photo", caption: "화면" },
        ],
      },
      { kind: "notice", sessionKey: KEY, text: "알림", ts: 2 },
    ],
    dropped: 0,
  };
  const line = handlerText("ko").session.missedFileTerminal;

  function run(batch: InboxBatch) {
    const texts: string[][] = [];
    const t = setup({
      takeMissed: () => batch,
      recordInbox: (_key, missed) => void texts.push(missed.items.map((i) => i.text)),
    });
    return { t, texts, result: t.init({ cwd: "/tmp", sessionKey: KEY, wantsMissed: true }) };
  }

  it("T1914 C1 응답 missed 의 항목에 files 칸이 없고, 옛 CLI 도 응답 전체를 읽는다", async () => {
    const result = await run(withFiles).result;
    const items = (result["missed"] as MissedNotifications).items;
    for (const item of items) expect(item).not.toHaveProperty("files");
    expect(parseSessionInitOk(result)).toBeDefined();
    expect(parseSessionInitOk(result)?.missed?.items).toHaveLength(2);
  });

  it("T1914 C2 파일마다 경로와 터미널 문구 한 줄 — 지워진 파일도 판정하지 않고 같은 줄", async () => {
    const result = await run(withFiles).result;
    const items = (result["missed"] as MissedNotifications).items;
    expect(items[0]!.text).toBe(`⏰ 결과\n${line("/real/p/a.pdf")}\n${line("/real/p/deleted.png")}`);
    expect(line("/real/p/a.pdf").startsWith("📎 /real/p/a.pdf — ")).toBe(true);
  });

  it("T1914 C3 대화 기록에 남는 글이 응답 글과 같다", async () => {
    const r = run(withFiles);
    const result = await r.result;
    expect(r.texts).toEqual([(result["missed"] as MissedNotifications).items.map((i) => i.text)]);
  });

  it("T-2014 C1 C2 응답에는 모델 글 표시가 없고(기호는 원문 그대로) 창이 응답 전체를 읽는다", async () => {
    const marked: InboxBatch = {
      items: [
        { kind: "cronResult", sessionKey: KEY, text: "**a**", ts: 1, format: "markdown", files: [{ path: "/real/p/a.pdf", name: "a.pdf", kind: "document" }] },
        { kind: "notice", sessionKey: KEY, text: "b*", ts: 2 },
      ],
      dropped: 0,
    };
    const result = await run(marked).result;
    const items = parseSessionInitOk(result)?.missed?.items;
    expect(items?.map((i) => i.text)).toEqual([`**a**\n${line("/real/p/a.pdf")}`, "b*"]);
    for (const item of items ?? []) expect(Object.keys(item).sort()).toEqual(["kind", "sessionKey", "text", "ts"]);
    expect(marked.items[0]).toHaveProperty("format", "markdown");
  });

  it("T-2014 C4 본문이 빈 항목도 창이 읽고 파일 경로 줄이 있다", async () => {
    const result = await run({
      items: [{ kind: "cronResult", sessionKey: KEY, text: "", ts: 1, format: "markdown", files: [{ path: "/real/p/a.pdf", name: "a.pdf", kind: "document" }] }],
      dropped: 0,
    }).result;
    expect(parseSessionInitOk(result)?.missed?.items[0]?.text).toContain(line("/real/p/a.pdf"));
  });

  it("T-2014 C3 기록이 던져 되넣을 때는 표시가 남아 있다", async () => {
    const marked: InboxBatch = { items: [{ kind: "cronResult", sessionKey: KEY, text: "**a**", ts: 1, format: "markdown" }], dropped: 0 };
    const backs: MissedNotifications[] = [];
    const t = setup({
      takeMissed: () => marked,
      recordInbox: () => {
        throw new Error("disk full");
      },
      putBackMissed: (_projectId, missed) => backs.push(missed) > 0,
    });
    await t.init({ cwd: "/tmp", sessionKey: KEY, wantsMissed: true });
    expect(backs).toEqual([marked]);
  });

  it("T1914 C4 files 없는 항목은 응답·기록이 지금과 같다", async () => {
    const plain: MissedNotifications = { items: [{ kind: "notice", sessionKey: KEY, text: "알림", ts: 2 }], dropped: 0 };
    const r = run(plain);
    const result = await r.result;
    expect(result["missed"]).toEqual(plain);
    expect(r.texts).toEqual([["알림"]]);
  });
});
