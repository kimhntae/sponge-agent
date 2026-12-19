// T-1221 — a run that ended with no text still tells the owner it ran.
import { describe, expect, it, vi } from "vitest";
import { CronRunDelivery, type CronJobLookup } from "../../../src/app/cron/run-delivery.js";
import { markdownToTelegramHtml } from "../../../src/adapters/channels/telegram/markdown-html.js";
import { cronText } from "../../../src/app/cron/cron-text.js";
import type { Locale } from "../../../src/contracts/config/locale.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { MissedNotification } from "../../../src/contracts/gateway/missed-notifications.js";
import type { CronDeliveryTarget, DeliveryOutcome } from "../../../src/contracts/cron/delivery.js";
import { createNoticeDelivery } from "../../../src/app/notifications/deliver-notice.js";

const CRON_KEY = "project:daily:cron:abc";
const ORIGIN = { channelType: "telegram" as const, sessionKey: "project:daily:tg:7" };
const withOrigin: CronJobLookup = { id: "abc", name: "뉴스", origin: ORIGIN };

function harness(job: CronJobLookup | undefined, options: { locale?: Locale; fail?: boolean } = {}) {
  let listener: ((e: RuntimeEvent) => void) | undefined;
  const logger = new InMemoryStructuredLogger();
  const held: MissedNotification[] = [];
  // The port as the Gateway assembles it: the notice delivery at an origin address (T-1227), which keeps a failed
  // send in the project inbox itself.
  const notice = createNoticeDelivery({
    toOrigin: async () => {
      if (options.fail) throw new Error("telegram down");
      return undefined;
    },
    ownerSurfaces: () => [],
    appendMissed: (_projectId, item) => (held.push(item), true),
    logger,
  });
  const deliver = vi.fn(
    async (target: CronDeliveryTarget, text: string): Promise<DeliveryOutcome> =>
      options.fail ? notice({ address: { kind: "origin", target }, text, kind: "cronResult" }) : { status: "delivered", landedKeys: [] },
  );
  new CronRunDelivery({
    locale: options.locale ?? "ko",
    subscribe: (l) => {
      listener = l;
      return () => undefined;
    },
    port: { deliver },
    logger,
    getJob: (sessionKey) => (sessionKey === CRON_KEY ? job : undefined),
  }).start();
  return { emit: (e: RuntimeEvent) => listener?.(e), deliver, logger, held };
}

const completed = (): RuntimeEvent => ({
  runId: "r1",
  sessionId: "s1",
  sessionKey: CRON_KEY,
  at: "2026-09-12T00:00:00.000Z",
  stream: "run.completed",
  data: { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 },
});

const assistant = (text: string): RuntimeEvent => ({
  runId: "r1",
  sessionId: "s1",
  sessionKey: CRON_KEY,
  at: "2026-09-12T00:00:00.000Z",
  stream: "assistant",
  data: { phase: "message", attempt: 1, model: "m", text },
});

const bodyOf = (deliver: ReturnType<typeof harness>["deliver"]): string => String(deliver.mock.calls[0]?.[1]);
const reasons = (logger: InMemoryStructuredLogger): unknown[] =>
  logger
    .snapshot()
    .filter((e) => e.event === "cron.run.delivery_skipped")
    .map((e) => e.reason);

describe("CronRunDelivery — 빈 답 안내 (T-1221)", () => {
  it("T-2014 B5 B8 B9 완료 실행은 답이 있든 비었든 표시 없이(인자 2개) 넘긴다 — 빈 답 문구는 서식으로 읽어도 글자가 같다", async () => {
    for (const events of [[completed()], [assistant("**결과**"), completed()]]) {
      const h = harness(withOrigin);
      for (const e of events) h.emit(e);
      await vi.waitFor(() => expect(h.deliver).toHaveBeenCalledTimes(1));
      expect(h.deliver.mock.calls[0]).toHaveLength(2);
    }
    for (const locale of ["ko", "en"] as const) {
      const line = cronText(locale).emptyResult;
      expect(line).not.toMatch(/[*_<]/);
      expect(markdownToTelegramHtml(line)).toBe(line);
    }
  });

  it("T-1221 ED-1·ED-2 빈 답 회차도 보통 결과와 같은 머리 줄 + 카탈로그 한 줄을 전달한다", async () => {
    const empty = harness(withOrigin);
    empty.emit(completed());
    await vi.waitFor(() => expect(empty.deliver).toHaveBeenCalledTimes(1));
    const normal = harness(withOrigin);
    normal.emit(assistant("ok"));
    normal.emit(completed());
    await vi.waitFor(() => expect(normal.deliver).toHaveBeenCalledTimes(1));
    const [emptyHead, emptyRest] = bodyOf(empty.deliver).split("\n\n");
    expect(emptyRest).toBe(cronText("ko").emptyResult);
    expect(emptyHead).toBe(bodyOf(normal.deliver).split("\n\n")[0]);
  });

  it("T-1221 ED-3 예약이 이미 지워졌으면 배달하지 않고 job_not_found 로 남긴다", async () => {
    const h = harness(undefined);
    h.emit(completed());
    await vi.waitFor(() => expect(reasons(h.logger)).toEqual(["job_not_found"]));
    expect(h.deliver).not.toHaveBeenCalled();
  });

  it("T-1221 ED-4 origin 이 없으면 배달하지 않고 origin_absent 로 남긴다", async () => {
    const h = harness({ id: "abc", name: "뉴스" });
    h.emit(completed());
    await vi.waitFor(() => expect(reasons(h.logger)).toEqual(["origin_absent"]));
    expect(h.deliver).not.toHaveBeenCalled();
  });

  it("T-1221 ED-5 en 설정이면 en 문구가 나간다", async () => {
    const h = harness(withOrigin, { locale: "en" });
    h.emit(completed());
    await vi.waitFor(() => expect(h.deliver).toHaveBeenCalledTimes(1));
    expect(bodyOf(h.deliver).split("\n\n")[1]).toBe(cronText("en").emptyResult);
  });

  it("T-1221 ED-6 전송이 실패하면 보통 결과와 같이 보관함으로 간다", async () => {
    const h = harness(withOrigin, { fail: true });
    h.emit(completed());
    await vi.waitFor(() => expect(h.held).toHaveLength(1));
    expect(h.held[0]?.text).toContain(cronText("ko").emptyResult);
  });

  it("T-1221 ED-7 빈 답 회차에 empty_text 건너뜀이 나오지 않는다", async () => {
    const h = harness(withOrigin);
    h.emit(completed());
    await vi.waitFor(() => expect(h.deliver).toHaveBeenCalledTimes(1));
    expect(reasons(h.logger)).toEqual([]);
  });
});
