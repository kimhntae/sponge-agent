import { describe, it, expect, vi } from "vitest";
import { routeOutOfBandToProject, routeOutOfBandToRoom } from "../../../src/app/notifications/out-of-band-router.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { OutOfBandRoomDeps, OutOfBandRouterDeps } from "../../../src/app/notifications/out-of-band-router.js";
import { cronText } from "../../../src/app/cron/cron-text.js";
import { NOTICE_KIND_POLICY, type MissedNotification } from "../../../src/contracts/gateway/missed-notifications.js";

function setup(opts: { windows: number; appendOk?: boolean }) {
  const logger = new InMemoryStructuredLogger();
  const pushToProject = vi.fn<OutOfBandRouterDeps["pushToProject"]>(() => opts.windows);
  const appended: Array<{ projectId: string; item: MissedNotification }> = [];
  const appendMissed = vi.fn((projectId: string, item: MissedNotification) => {
    appended.push({ projectId, item });
    return opts.appendOk ?? true;
  });
  const deps = { pushToProject, appendMissed, logger, now: () => 1234 };
  return { deps, pushToProject, appendMissed, appended, logger };
}

describe("routeOutOfBandToProject", () => {
  it("W2 대상 세션의 프로젝트로 푸시하고, 창이 있으면 보관하지 않는다", () => {
    const { deps, pushToProject, appendMissed } = setup({ windows: 1 });
    routeOutOfBandToProject(deps, { sessionKey: "project:p1:cli:main" }, "cronResult", "⏰ job\n\nhi");
    expect(pushToProject).toHaveBeenCalledWith("p1", "cronResult", { sessionKey: "project:p1:cli:main", text: "⏰ job\n\nhi" });
    expect(appendMissed).not.toHaveBeenCalled();
  });

  it("W2 크론 세션 키(project:p1:cron:…)도 프로젝트 p1로 라우팅된다", () => {
    const { deps, pushToProject } = setup({ windows: 1 });
    routeOutOfBandToProject(deps, { sessionKey: "project:p1:cron:daily" }, "securityAlert", "경고");
    expect(pushToProject.mock.calls[0]?.[0]).toBe("p1");
    expect(pushToProject.mock.calls[0]?.[1]).toBe("securityAlert");
  });

  it("W3 창이 0개면 보관함에 kind·ts와 함께 쌓고 queued_missed info를 남긴다", () => {
    const { deps, appended, logger } = setup({ windows: 0 });
    routeOutOfBandToProject(deps, { sessionKey: "project:p1:cli:main" }, "securityAlert", "경고");
    expect(appended).toEqual([
      { projectId: "p1", item: { kind: "securityAlert", sessionKey: "project:p1:cli:main", text: "경고", ts: 1234 } },
    ]);
    expect(logger.snapshot().find((e) => e.event === "gateway.oob.queued_missed")).toMatchObject({
      level: "info",
      projectId: "p1",
      kind: "securityAlert",
    });
  });

  it("T-229 LR-N1 창에 push 하면 true, 보관하거나 버리면 false", () => {
    expect(routeOutOfBandToProject(setup({ windows: 2 }).deps, { sessionKey: "project:p1:cli:main" }, "cronResult", "x")).toBe(true);
    expect(routeOutOfBandToProject(setup({ windows: 0 }).deps, { sessionKey: "project:p1:cli:main" }, "cronResult", "x")).toBe(false);
    expect(
      routeOutOfBandToProject(setup({ windows: 0, appendOk: false }).deps, { sessionKey: "project:p1:cli:main" }, "cronResult", "x"),
    ).toBe(false);
  });

  it("T-235 N5 열린 창으로 가는 알림(notice)은 예약 결과 이벤트로 한 번 push 되고 보관되지 않는다", () => {
    const { deps, pushToProject, appendMissed } = setup({ windows: 1 });
    const pushed = routeOutOfBandToProject(deps, { sessionKey: "project:p1:cli:main" }, "notice", "⚠️ 작업 실패");
    expect(pushed).toBe(true);
    expect(pushToProject).toHaveBeenCalledTimes(1);
    expect(pushToProject).toHaveBeenCalledWith("p1", "cronResult", { sessionKey: "project:p1:cli:main", text: "⚠️ 작업 실패" });
    expect(appendMissed).not.toHaveBeenCalled();
  });

  it("T-235 N5b 창이 없으면 알림은 notice 종류로 보관되고 queued_missed info 를 남긴다", () => {
    const { deps, appended, logger } = setup({ windows: 0 });
    const pushed = routeOutOfBandToProject(deps, { sessionKey: "project:p1:cli:main" }, "notice", "⚠️ 작업 실패");
    expect(pushed).toBe(false);
    expect(appended).toEqual([
      { projectId: "p1", item: { kind: "notice", sessionKey: "project:p1:cli:main", text: "⚠️ 작업 실패", ts: 1234 } },
    ]);
    expect(logger.snapshot().filter((e) => e.event === "gateway.oob.queued_missed")).toEqual([
      expect.objectContaining({ level: "info", projectId: "p1", kind: "notice" }),
    ]);
  });

  it("보관함에 쓸 수 없으면(프로젝트 삭제 등) 조용히 삼키지 않고 warn을 남긴다", () => {
    const { deps, logger } = setup({ windows: 0, appendOk: false });
    routeOutOfBandToProject(deps, { sessionKey: "project:gone:cli:main" }, "cronResult", "x");
    expect(logger.snapshot().find((e) => e.event === "gateway.oob.missed_dropped")).toMatchObject({ level: "warn", projectId: "gone" });
  });
});

describe("routeOutOfBandToRoom (T-163)", () => {
  function room(opts: { roomProject: string | undefined; appendOk?: boolean }) {
    const logger = new InMemoryStructuredLogger();
    const calls: string[] = [];
    const send = vi.fn(async (text: string) => {
      calls.push(`send:${text}`);
    });
    const appended: Array<{ projectId: string; item: MissedNotification }> = [];
    const appendMissed = vi.fn((projectId: string, item: MissedNotification) => {
      calls.push(`append:${projectId}`);
      appended.push({ projectId, item });
      return opts.appendOk ?? true;
    });
    const heldNotice = vi.fn((projectId: string) => `held:${projectId}`);
    const deps = { roomProject: () => opts.roomProject, send, appendMissed, heldNotice, logger, now: () => 99 };
    return { deps, send, appendMissed, appended, heldNotice, logger, calls };
  }
  const KEY = "project:daily:tg:7";

  it("C6 같은 프로젝트면 본문을 그대로 보내고 보관하지 않는다", async () => {
    const r = room({ roomProject: "daily" });
    await routeOutOfBandToRoom(r.deps, { sessionKey: KEY }, "cronResult", "본문");
    expect(r.send.mock.calls).toEqual([["본문"]]);
    expect(r.appendMissed).not.toHaveBeenCalled();
  });

  it("C7 다른 프로젝트면 본문은 그 프로젝트 보관함에, 방에는 한 줄 알림만", async () => {
    const r = room({ roomProject: "crawl" });
    await routeOutOfBandToRoom(r.deps, { sessionKey: KEY }, "cronResult", "본문");
    expect(r.appended).toEqual([{ projectId: "daily", item: { kind: "cronResult", sessionKey: KEY, text: "본문", ts: 99 } }]);
    expect(r.send.mock.calls).toEqual([["held:daily"]]);
    expect(r.heldNotice).toHaveBeenCalledWith("daily", "cronResult");
  });

  it("C8 보안 경고는 프로젝트가 달라도 보류하지 않는다", async () => {
    const r = room({ roomProject: "crawl" });
    await routeOutOfBandToRoom(r.deps, { sessionKey: KEY }, "securityAlert", "경고");
    expect(r.send.mock.calls).toEqual([["경고"]]);
    expect(r.appendMissed).not.toHaveBeenCalled();
  });

  it("C9 보관에 실패하면 본문을 그대로 보내고 warn 을 남긴다(알림은 보내지 않는다)", async () => {
    const r = room({ roomProject: "crawl", appendOk: false });
    await routeOutOfBandToRoom(r.deps, { sessionKey: KEY }, "cronResult", "본문");
    expect(r.send.mock.calls).toEqual([["본문"]]);
    expect(r.heldNotice).not.toHaveBeenCalled();
    const warns = r.logger.snapshot().filter((e) => e.level === "warn");
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ event: "gateway.oob.hold_failed", projectId: "daily" });
  });

  it("C10 보관이 알림보다 먼저다", async () => {
    const r = room({ roomProject: "crawl" });
    await routeOutOfBandToRoom(r.deps, { sessionKey: KEY }, "cronResult", "본문");
    expect(r.calls).toEqual(["append:daily", "send:held:daily"]);
  });

  it("T-1822 N5 방의 프로젝트를 정할 수 없으면(undefined) 본문을 보내지 않고 보관과 한 줄 알림", async () => {
    const r = room({ roomProject: undefined });
    await routeOutOfBandToRoom(r.deps, { sessionKey: KEY }, "cronResult", "본문");
    expect(r.calls).toEqual(["append:daily", "send:held:daily"]);
    expect(r.logger.snapshot().filter((e) => e.event === "gateway.oob.held_for_project")).toHaveLength(1);
  });

  it("T-1822 N5b 정할 수 없고 보관도 못 하면 hold_failed 와 본문", async () => {
    const r = room({ roomProject: undefined, appendOk: false });
    await routeOutOfBandToRoom(r.deps, { sessionKey: KEY }, "cronResult", "본문");
    expect(r.send.mock.calls).toEqual([["본문"]]);
    expect(r.logger.snapshot().find((e) => e.event === "gateway.oob.hold_failed")).toMatchObject({ projectId: "daily" });
  });
});

describe("routeOutOfBandToRoom — 프로젝트 토픽 먼저 (T-196)", () => {
  type Topic = NonNullable<OutOfBandRoomDeps["toProjectTopic"]>;
  function room(opts: { roomProject: string | undefined; topic?: Topic }) {
    const logger = new InMemoryStructuredLogger();
    const send = vi.fn(async (_text: string) => undefined);
    const appendMissed = vi.fn((_projectId: string, _item: MissedNotification) => true);
    const heldNotice = vi.fn((projectId: string) => `held:${projectId}`);
    const toProjectTopic = opts.topic ? vi.fn(opts.topic) : undefined;
    const deps: OutOfBandRoomDeps = {
      roomProject: () => opts.roomProject,
      send,
      appendMissed,
      heldNotice,
      logger,
      now: () => 99,
      ...(toProjectTopic ? { toProjectTopic } : {}),
    };
    const held = () => logger.snapshot().filter((e) => e.event === "gateway.oob.held_for_project");
    return { deps, send, appendMissed, heldNotice, toProjectTopic, logger, held };
  }
  const KEY = "project:daily:tg:7";

  it("T-196 TT14 같은 프로젝트면 토픽 경로를 거치지 않고 본문을 보낸다", async () => {
    const r = room({ roomProject: "daily", topic: async () => "sent" });
    await routeOutOfBandToRoom(r.deps, { sessionKey: KEY }, "cronResult", "본문");
    expect(r.toProjectTopic).not.toHaveBeenCalled();
    expect(r.send.mock.calls).toEqual([["본문"]]);
  });

  it("T-196 TT15 보안 경고는 토픽 경로로 빠지지 않고 바로 보낸다", async () => {
    const r = room({ roomProject: "crawl", topic: async () => "sent" });
    await routeOutOfBandToRoom(r.deps, { sessionKey: KEY }, "securityAlert", "경고");
    expect(r.toProjectTopic).not.toHaveBeenCalled();
    expect(r.send.mock.calls).toEqual([["경고"]]);
    expect(r.appendMissed).not.toHaveBeenCalled();
  });

  it("T-196 TT16 토픽으로 보냈으면 보관·알림·방 전송이 없다", async () => {
    const r = room({ roomProject: "crawl", topic: async () => "sent" });
    await routeOutOfBandToRoom(r.deps, { sessionKey: KEY }, "cronResult", "본문");
    expect(r.toProjectTopic).toHaveBeenCalledExactlyOnceWith("daily", "본문");
    expect(r.appendMissed).not.toHaveBeenCalled();
    expect(r.heldNotice).not.toHaveBeenCalled();
    expect(r.send).not.toHaveBeenCalled();
    expect(r.logger.snapshot().filter((e) => e.event === "gateway.oob.sent_to_project_topic")).toHaveLength(1);
  });

  it("T-196 TT17a off 면 지금 규칙대로 보관하고 로그에 topicDelivery: off", async () => {
    const r = room({ roomProject: "crawl", topic: async () => "off" });
    await routeOutOfBandToRoom(r.deps, { sessionKey: KEY }, "cronResult", "본문");
    expect(r.appendMissed).toHaveBeenCalledOnce();
    expect(r.send.mock.calls).toEqual([["held:daily"]]);
    expect(r.held()).toHaveLength(1);
    expect(r.held()[0]).toMatchObject({ topicDelivery: "off" });
  });

  it("T-196 TT17b failed 면 보관하고 로그에 topicDelivery: failed", async () => {
    const r = room({ roomProject: "crawl", topic: async () => "failed" });
    await routeOutOfBandToRoom(r.deps, { sessionKey: KEY }, "cronResult", "본문");
    expect(r.appendMissed).toHaveBeenCalledOnce();
    expect(r.send.mock.calls).toEqual([["held:daily"]]);
    expect(r.held()[0]).toMatchObject({ topicDelivery: "failed" });
  });

  it("T-196 TT17c 토픽 경로가 없으면 예전 보관 그대로 — topicDelivery 필드 없음", async () => {
    const r = room({ roomProject: "crawl" });
    await routeOutOfBandToRoom(r.deps, { sessionKey: KEY }, "cronResult", "본문");
    expect(r.send.mock.calls).toEqual([["held:daily"]]);
    expect(r.held()[0]).not.toHaveProperty("topicDelivery");
  });

  it("T-196 TT17d 토픽 경로가 throw 해도 라우터는 throw 하지 않고 보관한다", async () => {
    const r = room({
      roomProject: "crawl",
      topic: async () => {
        throw new Error("boom");
      },
    });
    await expect(routeOutOfBandToRoom(r.deps, { sessionKey: KEY }, "cronResult", "본문")).resolves.toBeUndefined();
    expect(r.appendMissed).toHaveBeenCalledOnce();
    expect(r.held()[0]).toMatchObject({ topicDelivery: "failed" });
  });

  it("T-1822 N6 방의 프로젝트를 정할 수 없어도 프로젝트 토픽이 먼저 — 보냈으면 보관·방 전송 없음", async () => {
    const r = room({ roomProject: undefined, topic: async () => "sent" });
    await routeOutOfBandToRoom(r.deps, { sessionKey: KEY }, "cronResult", "본문");
    expect(r.toProjectTopic).toHaveBeenCalledExactlyOnceWith("daily", "본문");
    expect(r.appendMissed).not.toHaveBeenCalled();
    expect(r.send).not.toHaveBeenCalled();
  });

  it("T-196 TT22 보관 안내 문구(ko·en)에 프로젝트 이름과 토픽 모드 안내가 들어간다", () => {
    const ko = cronText("ko").heldNotice("daily");
    const en = cronText("en").heldNotice("daily");
    for (const line of [ko, en]) {
      expect(line).toContain("daily");
      expect(line).not.toContain("{{");
    }
    expect(ko).toContain("토픽 모드");
    expect(en).toContain("topic");
  });
});

describe("routeOutOfBandToRoom — 보류 문구는 종류를 따른다 (T-1227)", () => {
  function room(locale: "ko" | "en") {
    const send = vi.fn(async (_text: string) => undefined);
    const appended: Array<{ projectId: string; item: MissedNotification }> = [];
    const deps: OutOfBandRoomDeps = {
      roomProject: () => "crawl",
      send,
      appendMissed: (projectId, item) => (appended.push({ projectId, item }), true),
      // As the Gateway assembles it: the kind's `heldCopy` picks the wording.
      heldNotice: (projectId, kind) => NOTICE_KIND_POLICY[kind].heldCopy === "notice" ? cronText(locale).heldNoticeNotice(projectId) : cronText(locale).heldNotice(projectId),
      logger: new InMemoryStructuredLogger(),
      now: () => 99,
    };
    return { deps, send, appended };
  }

  it("T-1227 RT-1 다른 프로젝트 방의 notice 는 보관되고, 방에 가는 한 줄은 '안내' 문구다(결과 문구 아님)", async () => {
    for (const locale of ["ko", "en"] as const) {
      const r = room(locale);
      await routeOutOfBandToRoom(r.deps, { sessionKey: "project:daily:tg:7" }, "notice", "⚠️ 작업 실패");
      expect(r.appended).toEqual([
        { projectId: "daily", item: { kind: "notice", sessionKey: "project:daily:tg:7", text: "⚠️ 작업 실패", ts: 99 } },
      ]);
      expect(r.send.mock.calls).toEqual([[cronText(locale).heldNoticeNotice("daily")]]);
      expect(r.send.mock.calls[0]![0]).not.toBe(cronText(locale).heldNotice("daily"));
    }
  });
});
