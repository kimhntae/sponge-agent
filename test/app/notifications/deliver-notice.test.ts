/**
 * T-1227 — 실행 답이 아닌 알림의 단일 배달(`createNoticeDelivery`). design §5 ND-1~ND-5:
 * `owner` 주소는 붙은 표면 중 하나라도 닿으면 보관하지 않고, 하나도 안 닿으면 그 프로젝트 보관함에 정확히 1회.
 * `origin` 주소는 전송 쪽이 이미 보관했으면 다시 보관하지 않는다. 어떤 경우에도 reject 하지 않고, 아무 데도 못 남기면
 * `lost` + warn 1건.
 */
import { describe, expect, it, vi } from "vitest";
import { createNoticeDelivery, type OwnerSurface, type NoticeDeliveryDeps } from "../../../src/app/notifications/deliver-notice.js";
import type { MissedNotification } from "../../../src/contracts/gateway/missed-notifications.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const NOW = 1_700_000_000_000;
const TARGET = { channelType: "telegram" as const, sessionKey: "project:daily:tg:7" };

function setup(opts: {
  surfaces?: OwnerSurface[];
  toOrigin?: NoticeDeliveryDeps["toOrigin"];
  append?: (projectId: string, item: MissedNotification) => boolean;
}) {
  const logger = new InMemoryStructuredLogger();
  const appendMissed = vi.fn(opts.append ?? (() => true));
  const deliver = createNoticeDelivery({
    toOrigin: opts.toOrigin ?? (async () => undefined),
    ownerSurfaces: () => opts.surfaces ?? [],
    appendMissed,
    logger,
    now: () => NOW,
  });
  const warns = () => logger.snapshot().filter((e) => e.level === "warn");
  return { deliver, appendMissed, logger, warns };
}

const surface = (name: string, send: OwnerSurface["send"]): OwnerSurface => ({ name, send: vi.fn(send) });
const down = (message: string) => async (): Promise<never> => {
  throw new Error(message);
};

describe("createNoticeDelivery (T-1227)", () => {
  it("T-1227 ND-1 owner — 표면 둘 중 하나만 닿아도 delivered 이고 보관함에 쓰지 않는다", async () => {
    const h = setup({
      surfaces: [surface("telegram", async () => "project:daily:tg:555"), surface("cli", down("no window socket"))],
    });
    const outcome = await h.deliver({ address: { kind: "owner", projectId: "daily" }, text: "⚠️ 작업 실패", kind: "notice" });
    expect(outcome).toEqual({ status: "delivered", landedKeys: ["project:daily:tg:555"] });
    expect(h.appendMissed).not.toHaveBeenCalled();
  });

  it("T-1227 ND-2 owner — 표면이 모두 던지면 held 이고 그 프로젝트 보관함에 정확히 1회(kind 보존)", async () => {
    const h = setup({ surfaces: [surface("telegram", down("telegram down")), surface("cli", down("ws closed"))] });
    const outcome = await h.deliver({ address: { kind: "owner", projectId: "daily" }, text: "구조 점검 제안", kind: "notice" });
    expect(outcome).toEqual({ status: "held" });
    expect(h.appendMissed).toHaveBeenCalledExactlyOnceWith("daily", {
      kind: "notice",
      sessionKey: "project:daily:cli:main",
      text: "구조 점검 제안",
      ts: NOW,
    });
  });

  it("T-1227 ND-3 origin — 전송 쪽이 이미 보관했으면(대화 없음) held 이고 추가 보관은 없다", async () => {
    const h = setup({
      toOrigin: async (target, text, kind, append) => {
        append("daily", { kind, sessionKey: target.sessionKey, text, ts: NOW });
        return undefined;
      },
    });
    const outcome = await h.deliver({ address: { kind: "origin", target: TARGET }, text: "결과", kind: "cronResult" });
    expect(outcome).toEqual({ status: "held" });
    expect(h.appendMissed).toHaveBeenCalledTimes(1);
  });

  it("T-1227 ND-3′ origin — 보관한 뒤 한 줄 안내 전송이 실패해도 held 이고 다시 보관하지 않는다", async () => {
    const h = setup({
      toOrigin: async (target, text, kind, append) => {
        append("daily", { kind, sessionKey: target.sessionKey, text, ts: NOW });
        throw new Error("held notice send failed");
      },
    });
    const outcome = await h.deliver({ address: { kind: "origin", target: TARGET }, text: "결과", kind: "cronResult" });
    expect(outcome).toEqual({ status: "held" });
    expect(h.appendMissed).toHaveBeenCalledTimes(1);
    expect(h.logger.snapshot().filter((e) => e.event === "gateway.oob.held_notice_failed")).toHaveLength(1);
  });

  it("T-1227 ND-3″ origin — 전송이 던지고 아무도 보관하지 않았으면 그 프로젝트 보관함에 1회", async () => {
    const h = setup({ toOrigin: down("telegram 400") });
    const outcome = await h.deliver({ address: { kind: "origin", target: TARGET }, text: "결과", kind: "cronResult" });
    expect(outcome).toEqual({ status: "held" });
    expect(h.appendMissed).toHaveBeenCalledExactlyOnceWith("daily", { kind: "cronResult", sessionKey: TARGET.sessionKey, text: "결과", ts: NOW });
  });

  it("T-1227 ND-4 모든 표면 실패 + 보관함도 던지면 lost{reason} 으로 resolve 하고 warn 1건(이벤트·projectId·kind)", async () => {
    const h = setup({
      surfaces: [surface("telegram", down("telegram down"))],
      append: () => {
        throw new Error("disk full");
      },
    });
    const pending = h.deliver({ address: { kind: "owner", projectId: "daily" }, text: "안내", kind: "notice" });
    await expect(pending).resolves.toMatchObject({ status: "lost" });
    const outcome = await pending;
    expect(outcome.status === "lost" && outcome.reason.length > 0).toBe(true);
    const lostLogs = h.logger.snapshot().filter((e) => e.event === "gateway.notice.lost");
    expect(lostLogs).toHaveLength(1);
    expect(lostLogs[0]).toMatchObject({ level: "warn", projectId: "daily", kind: "notice" });
  });

  it("T-1227 ND-4′ origin 도 전송·보관이 모두 실패하면 reject 하지 않고 lost + gateway.notice.lost warn 1건", async () => {
    const h = setup({ toOrigin: down("telegram 400"), append: () => false });
    const outcome = await h.deliver({ address: { kind: "origin", target: TARGET }, text: "결과", kind: "cronResult" });
    expect(outcome).toEqual({ status: "lost", reason: "telegram 400" });
    const lostLogs = h.logger.snapshot().filter((e) => e.event === "gateway.notice.lost");
    expect(lostLogs).toHaveLength(1);
    expect(lostLogs[0]).toMatchObject({ level: "warn", projectId: "daily", kind: "cronResult" });
  });

  it("T-1227 ND-5 owner — 붙은 표면이 0개면 보관함 1회 → held(조용한 0건 전송이 없다)", async () => {
    const h = setup({ surfaces: [] });
    const outcome = await h.deliver({ address: { kind: "owner", projectId: "daily" }, text: "놓친 예약 안내", kind: "notice" });
    expect(outcome).toEqual({ status: "held" });
    expect(h.appendMissed).toHaveBeenCalledTimes(1);
    expect(h.appendMissed.mock.calls[0]![0]).toBe("daily");
  });

  it("T-1227 ND-5′ owner — 표면이 '지금 알릴 사람 없음'(undefined)만 돌려주면 닿지 않은 것으로 보고 보관한다", async () => {
    const h = setup({ surfaces: [surface("cli", async () => undefined)] });
    const outcome = await h.deliver({ address: { kind: "owner", projectId: "daily" }, text: "안내", kind: "notice" });
    expect(outcome).toEqual({ status: "held" });
    expect(h.appendMissed).toHaveBeenCalledTimes(1);
  });

  it("T-1227 ND-6 owner — 대화를 밝히지 않고 닿은 표면(null)도 delivered, landedKeys 는 비고 같은 키는 한 번", async () => {
    const h = setup({
      surfaces: [
        surface("plain", async () => null),
        surface("telegram", async () => "project:daily:tg:555"),
        surface("telegram-2", async () => "project:daily:tg:555"),
      ],
    });
    const outcome = await h.deliver({ address: { kind: "owner", projectId: "daily" }, text: "안내", kind: "notice" });
    expect(outcome).toEqual({ status: "delivered", landedKeys: ["project:daily:tg:555"] });
    expect(h.appendMissed).not.toHaveBeenCalled();
  });
});

describe("owner 주소의 skipSurfaces (T-1550)", () => {
  it("SKS-01 칸이 없으면 모든 자리를 시도한다", async () => {
    const tg = surface("telegram", async () => "project:daily:tg:555");
    const cli = surface("cli", async () => "project:daily:cli:main");
    const h = setup({ surfaces: [cli, tg] });
    const outcome = await h.deliver({ address: { kind: "owner", projectId: "daily" }, text: "안내", kind: "notice" });
    expect(tg.send).toHaveBeenCalledTimes(1);
    expect(cli.send).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ status: "delivered", landedKeys: ["project:daily:cli:main", "project:daily:tg:555"] });
  });

  it("SKS-02 건너뛴 자리는 받을 수 있어도 시도하지 않고, CLI 창이 없으면 그 프로젝트 보관함에 1건", async () => {
    const tg = surface("telegram", async () => "project:daily:tg:555");
    const cli = surface("cli", async () => undefined);
    const h = setup({ surfaces: [cli, tg] });
    const outcome = await h.deliver({
      address: { kind: "owner", projectId: "daily", skipSurfaces: ["telegram"] },
      text: "⚠️ 폴링 멈춤",
      kind: "notice",
    });
    expect(tg.send).not.toHaveBeenCalled();
    expect(outcome).toEqual({ status: "held" });
    expect(h.appendMissed).toHaveBeenCalledExactlyOnceWith("daily", {
      kind: "notice",
      sessionKey: "project:daily:cli:main",
      text: "⚠️ 폴링 멈춤",
      ts: NOW,
    });
  });

  it("SKS-03 건너뛴 자리 말고 CLI 창이 받으면 delivered 이고 보관하지 않는다", async () => {
    const tg = surface("telegram", async () => "project:daily:tg:555");
    const cli = surface("cli", async () => "project:daily:cli:main");
    const h = setup({ surfaces: [cli, tg] });
    const outcome = await h.deliver({
      address: { kind: "owner", projectId: "daily", skipSurfaces: ["telegram"] },
      text: "⚠️ 폴링 멈춤",
      kind: "notice",
    });
    expect(tg.send).not.toHaveBeenCalled();
    expect(cli.send).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ status: "delivered", landedKeys: ["project:daily:cli:main"] });
    expect(h.appendMissed).not.toHaveBeenCalled();
  });
});

describe("createNoticeDelivery — 보관할 때 글쓴이 표시 (T-2014)", () => {
  it("T-2014 B1 B6 markdown 이라고 한 알림만 표시가 붙고, 나머지는 칸 자체가 없다", async () => {
    for (const address of [{ kind: "origin", target: TARGET }, { kind: "owner", projectId: "daily" }] as const) {
      const h = setup({ toOrigin: down("offline") });
      await h.deliver({ address, text: "**a**", kind: "cronResult", format: "markdown" });
      await h.deliver({ address, text: "a*b", kind: "notice" });
      await h.deliver({ address, text: "a*b", kind: "securityAlert", format: "plain" });
      const items = h.appendMissed.mock.calls.map(([, item]) => item);
      expect(items[0]).toHaveProperty("format", "markdown");
      expect(items[1]).not.toHaveProperty("format");
      expect(items[2]).not.toHaveProperty("format");
    }
  });

  it("T-2014 B1 전송 쪽이 보관해도(다른 프로젝트의 방) 같은 표시가 붙는다", async () => {
    const h = setup({
      toOrigin: async (target, text, kind, append) => (append("daily", { kind, sessionKey: target.sessionKey, text, ts: NOW }), undefined),
    });
    await h.deliver({ address: { kind: "origin", target: TARGET }, text: "**a**", kind: "cronResult", format: "markdown" });
    expect(h.appendMissed.mock.calls[0]![1]).toHaveProperty("format", "markdown");
  });
});
