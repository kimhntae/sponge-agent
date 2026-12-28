/**
 * U-폴링 (T-1787, TG-54) — 실제 grammy 가 409 로 멈추거나, 연결이 끊기거나, 송신만 실패한 뒤 우리 코드가 하는 일.
 * 실제 서버가 언제 409 를 주는지, 실제 네트워크가 어떻게 끊기는지는 보지 않는다(409 는 서버가 정한 응답이고, 끊김은 소켓을 닫는 흉내다).
 *
 * 실제로 기다리지 않는다. 409 간격과 다시 보내기 30초는 주입한 `pollingTimers` 를 테스트가 부른다(시계가 없으므로 걸린 값과
 * 부르기 전후를 본다). grammy 가 `getUpdates` 실패 뒤 쉬는 3초에는 주입할 자리가 없어, 그 테스트만 전역 타이머를 가짜로 쓴다.
 */
import { describe, expect, it, vi } from "vitest";
import { chatIdToSessionKey, telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import type { MissedNotifications } from "../../../../src/contracts/gateway/missed-notifications.js";
import { TELEGRAM_ERRORS } from "../../../helpers/fake-telegram-api.js";
import { deliveryFromFakes } from "../../../helpers/missed-delivery-fakes.js";
import {
  connectError,
  DM,
  fakeGlobalTimeouts,
  OWNER,
  startTelegram,
  type Telegram,
} from "../../../helpers/telegram-fake-api-adapter.js";

const RESULT = "⏰ [crawl] 수집 결과";
const GRAMMY_RETRY_MS = 3_000;

const polling = (t: Telegram) => t.api.until("붙잡은 폴링", () => t.api.isPolling());
const pollCount = (t: Telegram) => t.api.calls("getUpdates").length;

/** 놓친 결과를 담는 보관함. `keep` 으로 넣고, 꺼내면 비워진다. */
function inbox() {
  let kept: MissedNotifications | undefined;
  const deliverMissed = deliveryFromFakes({
    takeMissed: () => {
      const taken = kept;
      kept = undefined;
      return taken;
    },
    putBackMissed: (_project, missed) => {
      kept = missed;
      return true;
    },
  })!;
  const keep = () => {
    kept = {
      items: [{ kind: "cronResult", sessionKey: chatIdToSessionKey(OWNER, "crawl"), text: RESULT, ts: Date.UTC(2026, 10, 26) }],
      dropped: 0,
    };
  };
  return { keep, isEmpty: () => kept === undefined, deliverMissed };
}

const crawlRoom = { names: ["crawl"], bindings: { [telegramBindingKey(OWNER)]: "crawl" } };
/** 놓친 결과의 글: 첫 줄은 제목이고, 결과는 한 번만 있다. */
function expectMissed(text: string | undefined): void {
  expect(text!.split("\n")[0]).toBe("📬 놓친 결과 1건");
  expect(text!.split("수집 결과")).toHaveLength(2);
}
/** 이 로그들의 수준. */
const levels = (t: Telegram, event: string) => t.logs(event).map((r) => r.level);

describe("409 로 멈춘 폴링 (TG-54 2·3)", () => {
  it("C29 C30 TG-54 2·3(a) 409 를 받으면 간격을 늘려 다시 시작하고, 정상이 되면 멈추기 전 글과 새 글에 한 번씩 답한다", async () => {
    const t = await startTelegram();
    t.api.say(DM, "처음");
    await t.finalized(1);
    await polling(t);
    const before = pollCount(t);
    const nextOffset = t.api.payloads("getUpdates").at(-1)!["offset"];
    expect(t.adapter.health()).toMatchObject({ polling: "running", restarts: 0 });

    // 붙잡은 폴링이 A 를 건네기 직전에 409 로 끝난다. A 는 서버에 남는다.
    t.api.fail("getUpdates", { times: 3, with: TELEGRAM_ERRORS.conflict });
    const a = t.api.say(DM, "A");
    const waits: number[] = [];
    for (const attempt of [1, 2, 3]) {
      await t.logged("telegram.polling.restarting", attempt);
      expect(t.adapter.health()).toMatchObject({ polling: "restarting", restarts: attempt });
      expect(pollCount(t)).toBe(before + attempt - 1); // 타이머를 부르기 전에는 새 폴링이 없다
      waits.push(t.fireTimer());
      await t.api.until("다시 시작한 폴링", () => pollCount(t) === before + attempt);
    }
    expect(waits).toEqual([5_000, 10_000, 20_000]);
    expect(t.logs("telegram.polling.restarting").map((r) => [r["attempt"], r["delayMs"]])).toEqual([
      [1, 5_000],
      [2, 10_000],
      [3, 20_000],
    ]);
    expect(levels(t, "telegram.polling.restarting")).toEqual(["warn", "warn", "warn"]);
    expect(t.api.payloads("getUpdates").slice(before).map((p) => p["offset"])).toEqual([nextOffset, nextOffset, nextOffset]);

    await t.api.handled(a.updateId);
    await t.finalized(2);
    expect(t.adapter.health()).toMatchObject({ polling: "running" });
    t.api.say(DM, "B");
    await t.finalized(3);
    expect(t.texts()).toEqual(["답: 처음", "답: A", "답: B"]);
  });

  it("C31 TG-54 3(b) 다시 시작 5번을 다 쓰면(409 여섯 번) failed 이고 error 는 1건, 더 시도하지 않는다", async () => {
    const onReceiveFailed = vi.fn();
    const t = await startTelegram({
      adapter: { onReceiveFailed },
      beforeStart: (api) => api.fail("getUpdates", { with: TELEGRAM_ERRORS.conflict }),
    });
    const waits: number[] = [];
    for (const attempt of [1, 2, 3, 4, 5]) {
      await t.logged("telegram.polling.restarting", attempt);
      waits.push(t.fireTimer());
    }
    await t.logged("telegram.polling.failed");
    expect(waits).toEqual([5_000, 10_000, 20_000, 40_000, 60_000]);
    expect(t.adapter.health()).toMatchObject({ polling: "failed" });
    expect(t.logger.snapshot().filter((r) => r.level === "error").map((r) => r.event)).toEqual(["telegram.polling.failed"]);
    expect(onReceiveFailed).toHaveBeenCalledOnce();
    expect(t.api.calls("getUpdates").map((r) => r.outcome)).toEqual(Array(6).fill("error"));
    expect(t.timers).toEqual([]);
    expect(t.api.calls("sendMessage")).toEqual([]); // 알림은 그 Telegram 채팅으로 가지 않는다
  });
});

describe("연결이 끊겼다가 돌아온 폴링 (TG-54 4)", () => {
  /** 붙잡은 폴링을 끊고, grammy 가 3초를 쉰 뒤 다시 폴링할 때까지 간다. */
  async function dropAndReconnect(t: Telegram, restarts = 0): Promise<void> {
    await polling(t);
    const before = pollCount(t);
    const armed = vi.getTimerCount();
    const failed = t.logs("telegram.polling.fetch_failed").length;
    t.api.fail("getUpdates", { times: 1, with: "drop" });
    t.api.endPoll();
    await t.logged("telegram.polling.fetch_failed", failed + 1);
    await t.api.until("grammy 의 3초", () => vi.getTimerCount() >= armed);
    expect(t.adapter.health()).toMatchObject({ polling: "restarting", restarts });

    await vi.advanceTimersByTimeAsync(GRAMMY_RETRY_MS - 1);
    expect(pollCount(t)).toBe(before);
    await vi.advanceTimersByTimeAsync(1);
    await polling(t);
    expect(pollCount(t)).toBe(before + 1);
    // 요청이 붙어 있는 것만으로는 복구가 아니다 — 답을 받아야 한다.
    expect(t.logs("telegram.polling.fetch_recovered")).toEqual([]);
  }

  it("C32 TG-54 4 끊기면 fetch_failed(info) 1건과 restarting(횟수 그대로), 답을 받으면 fetch_recovered 1건과 running 이고 글에 답한다", async () => {
    fakeGlobalTimeouts();
    // 먼저 409 로 한 번 다시 시작해 둔다 — 0 에서 시작하면 "그대로"와 "0 으로 되돌림"을 구별하지 못한다.
    const t = await startTelegram({ beforeStart: (api) => api.fail("getUpdates", { times: 1, with: TELEGRAM_ERRORS.conflict }) });
    await t.logged("telegram.polling.restarting");
    t.fireTimer();
    await dropAndReconnect(t, 1);
    t.api.endPoll();
    await t.logged("telegram.polling.fetch_recovered");
    expect(t.adapter.health()).toMatchObject({ polling: "running", restarts: 1 });
    t.api.say(DM, "돌아왔나");
    await t.finalized(1);
    expect(t.texts()).toEqual(["답: 돌아왔나"]);
    expect(levels(t, "telegram.polling.fetch_failed")).toEqual(["info", "info"]); // 앞의 409 하나, 끊김 하나 — 각각 연속 실패의 첫 번째라 info
    expect(levels(t, "telegram.polling.fetch_recovered")).toEqual(["info"]);
    expect(t.logs("telegram.polling.restarting")).toHaveLength(1);
  });

  it("C33 TG-54 4 (T-1550) 복구되면 글을 받기 전에 놓친 결과가 한 번 나가고, 다음 글 앞에는 다시 나가지 않는다", async () => {
    fakeGlobalTimeouts();
    const box = inbox();
    const t = await startTelegram({ projects: crawlRoom, adapter: { deliverMissed: box.deliverMissed } });
    await dropAndReconnect(t);
    box.keep();
    t.api.endPoll();
    await t.logged("telegram.polling.fetch_recovered");
    expect(t.texts()).toEqual([]); // 다음 틱에 밀어 보낸다
    expect(t.fireTimer()).toBe(0);
    await t.api.until("놓친 결과", () => t.texts().length === 1);
    expect(t.runs).toHaveLength(0);

    t.api.say(DM, "다음 글");
    await t.finalized(1);
    await t.settled();
    expect(t.texts()).toHaveLength(2);
    expectMissed(t.texts()[0]);
    expect(t.texts()[1]).toBe("답: 다음 글");
    expect(t.runs.map((r) => r.turn)).toEqual(["다음 글"]);
    expect(box.isEmpty()).toBe(true);
  });
});

describe("송신만 실패 (TG-54 5)", () => {
  it("C34 TG-54 5 (T-1660) 폴링은 되고 결과 전송만 실패하면 30초 타이머를 걸고, 그 뒤 한 번만 다시 보낸다", async () => {
    const box = inbox();
    const t = await startTelegram({ projects: crawlRoom, adapter: { deliverMissed: box.deliverMissed } });
    await polling(t);
    t.api.fail("sendMessage", { times: 1, with: "drop" });
    const sending = t.adapter.routeToOriginRoom(chatIdToSessionKey(OWNER, "crawl"), RESULT, { route: (room) => room.send(RESULT) });
    await expect(sending).rejects.toMatchObject({ name: "HttpError" });
    box.keep(); // 보관은 전달 쪽이 한다
    expect(t.logs("telegram.missed.repush_scheduled").map((r) => [r["attempt"], r["delayMs"]])).toEqual([[1, 30_000]]);
    expect(t.timers.map((timer) => timer.ms)).toEqual([30_000]);
    expect(t.api.calls("sendMessage").map((r) => r.outcome)).toEqual(["dropped"]);

    // 폴링은 그동안에도 된다.
    await t.api.handled(t.api.sendFromUser(DM, { sticker: { file_id: "s", file_unique_id: "s" } }).updateId);
    expect(t.api.calls("sendMessage")).toHaveLength(1);

    t.fireTimer();
    await t.api.until("다시 보내기", () => t.api.calls("sendMessage").length === 2);
    await t.api.until("보관함 비우기", () => t.api.calls("sendMessage")[1]!.outcome === "ok");
    t.api.say(DM, "다음 글");
    await t.finalized(1);
    await t.settled();
    expect(t.api.calls("sendMessage").map((r) => r.outcome)).toEqual(["dropped", "ok", "ok"]);
    expectMissed(t.texts()[1]);
    expect(t.texts()[2]).toBe("답: 다음 글");
    expect(box.isEmpty()).toBe(true);
    expect(t.timers).toEqual([]);
    expect(t.logs("telegram.polling.fetch_failed")).toEqual([]);
    expect(t.adapter.health()).toMatchObject({ polling: "running", restarts: 0 });
  });
});

describe("정리", () => {
  it("H5 끝나면 타이머가 진짜이고 서버가 닫혀 있으며 범위 밖 요청이 없다", async () => {
    fakeGlobalTimeouts();
    const t = await startTelegram();
    await polling(t);
    await t.stop();
    expect(vi.isFakeTimers()).toBe(false);
    expect(await connectError(t.api.port)).toBe("ECONNREFUSED");
    expect(t.api.unknownCalls).toEqual([]);
  });
});
