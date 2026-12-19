/**
 * T-1009 / T-928 — the recurring-run notice collected at startup goes out after Telegram is attached, and is kept in the
 * job project's inbox when no channel can take it. (Replaces the manual TC-CRON-30 check for the order.)
 * T-1227: the notifier hands each notice to the notice delivery (which never throws) and records it where it landed.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { CronScheduler } from "../../../../src/app/cron/scheduler.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";
import { FileCronJobStore } from "../../../../src/platform/cron/job-store.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOutOfBandDelivery, wireMissedRunNotice } from "../../../../src/entrypoints/gateway/assembly/out-of-band.js";
import type { DeliveryOutcome, NoticeAddress } from "../../../../src/contracts/cron/delivery.js";
import { chatIdToSessionKey, telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import type { ChannelAdapter } from "../../../../src/contracts/channels/adapter.js";
import { MissedInbox } from "../../../../src/platform/projects/missed-inbox.js";
import { ProjectStore } from "../../../../src/platform/projects/store.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { withTelegramOrigin } from "../../../helpers/telegram-origin-fake.js";

const CHAT = 4242;
const TEXT = "⏰ [crawl] 꺼져 있던 동안 지나간 회차 1건";
let dataDir: string;

beforeEach(() => {
  dataDir = makeTempDir("sponge-missed-notice-");
});
afterEach(() => {
  cleanupDir(dataDir);
});

function assemble() {
  const logger = new InMemoryStructuredLogger();
  const projectStore = new ProjectStore({ dataDir });
  projectStore.createProject({ name: "crawl", tone: "concise and natural." });
  // The room is on the job's project, so the text itself (not a held notice) is what goes out.
  projectStore.setBinding(telegramBindingKey(CHAT), "crawl");
  const missedInbox = new MissedInbox({
    projectDir: (id) => projectStore.projectDir(id),
    inboxFile: (id) => projectStore.missedInboxFile(id),
    takenFile: (id) => projectStore.missedInboxTakenFile(id),
    logger,
  });
  const channels = new Map<string, ChannelAdapter>();
  const delivery = createOutOfBandDelivery(
    { logger, locale: "ko", projectStore, missedInbox, channels },
    { gateway: { get: () => undefined } } as unknown as Parameters<typeof createOutOfBandDelivery>[1],
  );
  // Every outcome the wiring got back, so a test can see how a notice ended (T-1227).
  const outcomes: DeliveryOutcome[] = [];
  const deliverNotice: typeof delivery = async (notice) => {
    const outcome = await delivery(notice);
    outcomes.push(outcome);
    return outcome;
  };
  const record = vi.fn((_key: string, _kind: string, _text: string) => undefined);
  let notifier: ((address: NoticeAddress, text: string) => Promise<unknown>) | undefined;
  const cronScheduler = { setMissedRunNotifier: (n: typeof notifier) => (notifier = n) };
  wireMissedRunNotice({ cronScheduler, deliverNotice, recordOutOfBand: { record } } as never);
  const target = { channelType: "telegram" as const, sessionKey: chatIdToSessionKey(CHAT, "crawl") };
  return {
    channels,
    missedInbox,
    logger,
    deliverNotice,
    outcomes,
    record,
    notify: () => notifier!({ kind: "origin", target }, TEXT),
    target,
  };
}

describe("놓친 반복 예약 안내 (T-1009)", () => {
  it("Telegram 이 붙은 뒤에 알림기가 불리면 그 어댑터로 나간다", async () => {
    const h = assemble();
    const sendText = vi.fn<ChannelAdapter["sendText"]>(async () => undefined);
    h.channels.set("telegram", withTelegramOrigin({ start: async () => undefined, stop: async () => undefined, sendText, sendTyping: async () => undefined }));
    await h.notify();
    expect(sendText.mock.calls.map(([text]) => text)).toContain(TEXT);
    expect(h.missedInbox.take("crawl")).toBeUndefined();
  });

  it("채널이 없으면 배달은 던지지 않고 channel_absent 로그를 남긴 뒤 보관함에 1건, held (T-1227: 던지던 것)", async () => {
    const h = assemble();
    await expect(h.deliverNotice({ address: { kind: "origin", target: h.target }, text: TEXT, kind: "notice" })).resolves.toEqual({ status: "held" });
    expect(h.logger.snapshot().some((e) => e.event === "cron.delivery.channel_absent")).toBe(true);
    expect(h.missedInbox.take("crawl")?.items).toHaveLength(1);
  });

  it("채널이 없으면 안내가 그 프로젝트 보관함에 남는다", async () => {
    const h = assemble();
    await h.notify();
    expect(h.missedInbox.take("crawl")?.items.map((i) => i.text)).toEqual([TEXT]);
  });

  it("T-1235 OOB-REJ-1 읽지 못한 예약 안내도 채널이 없으면 그 프로젝트 보관함에 남는다", () => {
    const logger = new InMemoryStructuredLogger();
    const projectStore = new ProjectStore({ dataDir });
    projectStore.createProject({ name: "crawl", tone: "concise and natural." });
    const missedInbox = new MissedInbox({
      projectDir: (id) => projectStore.projectDir(id),
      inboxFile: (id) => projectStore.missedInboxFile(id),
      takenFile: (id) => projectStore.missedInboxTakenFile(id),
      logger,
    });
    const deliverNotice = createOutOfBandDelivery(
      { logger, locale: "ko", projectStore, missedInbox, channels: new Map<string, ChannelAdapter>() },
      { gateway: { get: () => undefined } } as unknown as Parameters<typeof createOutOfBandDelivery>[1],
    );
    const origin = { channelType: "telegram", sessionKey: chatIdToSessionKey(CHAT, "crawl") };
    const cronFile = dataLayout(dataDir).projectState("crawl").cronFile;
    mkdirSync(dirname(cronFile), { recursive: true });
    const bad = { id: "cron:x", name: "x", schedule: { kind: "cron", expr: "0 9 * * *" }, message: "m", sessionKey: origin.sessionKey, origin, timeoutSeconds: "soon" };
    writeFileSync(cronFile, JSON.stringify({ version: 2, jobs: [bad] }));
    const cronScheduler = new CronScheduler({
      locale: "ko",
      pipeline: { submit: vi.fn() } as never,
      logger,
      jobStore: new FileCronJobStore({ dataDir, logger }),
    } as never);
    cronScheduler.start([]);

    wireMissedRunNotice({ cronScheduler, deliverNotice, recordOutOfBand: { record: () => undefined } } as never);

    return vi.waitFor(() => {
      const items = missedInbox.take("crawl")?.items.map((i) => i.text) ?? [];
      expect(items).toHaveLength(1);
      // T-1627: the job stays in cron.json itself, so the notice points there, not at a copy.
      expect(items[0]).toContain(cronFile);
      expect(items[0]).not.toContain(".rejected-");
      cronScheduler.stop();
    });
  });

  it("T-1227 OW-1 Telegram 이 붙은 뒤 알림기가 불리면 그 어댑터로 정확히 1회, 보관함 0, 놓인 키에 1회 기록", async () => {
    const h = assemble();
    const sendText = vi.fn<ChannelAdapter["sendText"]>(async () => undefined);
    h.channels.set("telegram", withTelegramOrigin({ start: async () => undefined, stop: async () => undefined, sendText, sendTyping: async () => undefined }));
    await h.notify();
    expect(sendText.mock.calls.map(([text, ctx]) => [text, ctx.sessionKey])).toEqual([[TEXT, h.target.sessionKey]]);
    expect(h.missedInbox.take("crawl")).toBeUndefined();
    expect(h.outcomes).toEqual([{ status: "delivered", landedKeys: [h.target.sessionKey] }]);
    expect(h.record.mock.calls).toEqual([[h.target.sessionKey, "notice", TEXT]]);
  });

  it("T-1227 OW-2 채널이 없으면 그 프로젝트 보관함에 1회, channel_absent 는 throw 가 아니라 held 결과로 관측된다", async () => {
    const h = assemble();
    await expect(h.notify()).resolves.toBeUndefined();
    expect(h.missedInbox.take("crawl")?.items).toEqual([expect.objectContaining({ kind: "notice", text: TEXT, sessionKey: h.target.sessionKey })]);
    expect(h.outcomes).toEqual([{ status: "held" }]);
    expect(h.logger.snapshot().filter((e) => e.event === "cron.delivery.channel_absent")).toHaveLength(1);
    expect(h.record).not.toHaveBeenCalled();
  });

  // The start.ts order case reads start.ts as text: test/tooling/entrypoints/gateway/assembly/missed-run-notice-wiring.test.ts.
});
