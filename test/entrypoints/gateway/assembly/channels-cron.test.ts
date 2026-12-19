/**
 * 소유자 알림이 놓인 대화 키 모으기 (T-232, run 20261028_t232-out-of-band-transcript §5 OOB-W-1~4) — 키를 말할 수 있는
 * 채널은 키를, 한 채널의 실패는 그 채널 키만 잃는다.
 * 놓친 1회성 예약 알림은 놓인 대화마다 한 번 알림으로 기록된다 (T-236, run 20261028_t236-missed-at-record §5 C1~C8).
 *
 * T-1227: 소유자 알림은 이제 배달 함수의 `owner` 주소다 — 채널 조립(`assembleChannelsAndCron`)의 채널 맵을
 * `createOutOfBandDelivery` 에 넘기고, 스케줄러 안내는 `wireMissedRunNotice` 가 연결한 뒤 놓인 키마다 기록한다.
 * `notifyOwnerInConversation` 이 없는 채널은 소유자 표면이 아니고, 아무 데도 못 닿으면 그 프로젝트 보관함에 남는다.
 * 조립의 `notifyOwner` 는 크래시 알림 전용으로 각 채널의 `notifyOwner` 만 부른다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assembleChannelsAndCron } from "../../../../src/entrypoints/gateway/assembly/channels-cron.js";
import {
  createOutOfBandDelivery,
  createOutOfBandRecorder,
  wireMissedRunNotice,
} from "../../../../src/entrypoints/gateway/assembly/out-of-band.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";
import type { ChannelAdapter } from "../../../../src/contracts/channels/adapter.js";
import type { NoticeAddress } from "../../../../src/contracts/cron/delivery.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { MissedInbox } from "../../../../src/platform/projects/missed-inbox.js";
import { ProjectStore } from "../../../../src/platform/projects/store.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import fs from "node:fs";
import path from "node:path";
import { WriteFailureCount } from "../../../../src/platform/observability/write-failure-count.js";

let dataDir: string;
beforeEach(() => {
  dataDir = makeTempDir("sponge-channels-cron-");
});
afterEach(() => cleanupDir(dataDir));

type Recorder = Parameters<typeof wireMissedRunNotice>[0]["recordOutOfBand"];

function assemble(opts: { spongeConfig?: Record<string, unknown>; recorder?: Recorder } = {}) {
  const logger = new InMemoryStructuredLogger();
  const record = vi.fn((_key: string, _kind: string, _text: string) => undefined);
  const recordOutOfBand: Recorder = opts.recorder ?? ({ record, recordInbox: () => undefined } as unknown as Recorder);
  const assembled = assembleChannelsAndCron({
    logger,
    spongeConfig: opts.spongeConfig ?? { cron: { enabled: false } },
    dataLayoutPaths: dataLayout(dataDir),
    locale: "ko",
    runtime: {} as never,
  });
  const projectStore = new ProjectStore({ dataDir });
  projectStore.createProject({ name: "daily", tone: "concise and natural." });
  const missedInbox = new MissedInbox({
    projectDir: (id) => projectStore.projectDir(id),
    inboxFile: (id) => projectStore.missedInboxFile(id),
    takenFile: (id) => projectStore.missedInboxTakenFile(id),
    logger,
  });
  // No CLI window: only the channels attached to the assembled map are owner surfaces.
  const deliverNotice = createOutOfBandDelivery(
    { logger, locale: "ko", projectStore, missedInbox, channels: assembled.channels },
    { gateway: { get: () => undefined } } as unknown as Parameters<typeof createOutOfBandDelivery>[1],
  );
  const toOwner = (text: string) => deliverNotice({ address: { kind: "owner", projectId: "daily" }, text, kind: "notice" });
  /** The scheduler's notifier as `wireMissedRunNotice` connects it, captured from a stand-in scheduler. */
  const notifierOf = () => {
    let notifier: ((address: NoticeAddress, text: string) => Promise<void>) | undefined;
    wireMissedRunNotice({
      cronScheduler: { setMissedRunNotifier: (fn: typeof notifier) => (notifier = fn) } as never,
      deliverNotice,
      recordOutOfBand,
    });
    return (text: string) => notifier!({ kind: "owner", projectId: "daily" }, text);
  };
  return { ...assembled, logger, record, recordOutOfBand, deliverNotice, toOwner, notifierOf, missedInbox };
}

function channel(extra: Partial<ChannelAdapter>): ChannelAdapter {
  return { start: async () => undefined, stop: async () => undefined, sendText: async () => undefined, sendTyping: async () => undefined, ...extra };
}

describe("소유자 주소 배달 — 놓인 대화 키 (T-232, T-1227)", () => {
  it("OOB-W-1 키를 말하는 채널은 그 키를 돌려주고, notifyOwnerInConversation 이 없는 채널은 소유자 표면이 아니다", async () => {
    const h = assemble();
    const a = vi.fn(async (_text: string, _projectId?: string) => "key-a");
    const b = vi.fn(async () => undefined);
    h.channels.set("a", channel({ notifyOwnerInConversation: a }));
    h.channels.set("b", channel({ notifyOwner: b }));
    expect(await h.toOwner("알림")).toEqual({ status: "delivered", landedKeys: ["key-a"] });
    expect(a).toHaveBeenCalledExactlyOnceWith("알림", "daily");
    expect(b).not.toHaveBeenCalled();
    expect(h.missedInbox.take("daily")).toBeUndefined();
  });

  it("OOB-W-2 한 채널이 던져도 다른 채널의 키는 남고 전체는 reject 하지 않는다", async () => {
    const h = assemble();
    h.channels.set("a", channel({ notifyOwnerInConversation: async () => Promise.reject(new Error("down")) }));
    h.channels.set("b", channel({ notifyOwnerInConversation: async () => "key-b" }));
    await expect(h.toOwner("알림")).resolves.toEqual({ status: "delivered", landedKeys: ["key-b"] });
    expect(h.logger.snapshot().filter((e) => e.event === "gateway.notify_owner.failed")).toMatchObject([{ channel: "a" }]);
    expect(h.missedInbox.take("daily")).toBeUndefined();
  });

  it("OOB-W-3 아무 채널도 받지 못하면 놓인 키가 없고, 그 프로젝트 보관함에 1건 (T-1227)", async () => {
    const h = assemble();
    h.channels.set("a", channel({ notifyOwnerInConversation: async () => undefined }));
    h.channels.set("b", channel({ notifyOwner: async () => undefined }));
    h.channels.set("c", channel({}));
    expect(await h.toOwner("알림")).toEqual({ status: "held" });
    expect(h.missedInbox.take("daily")?.items).toEqual([expect.objectContaining({ kind: "notice", text: "알림" })]);
  });

  it("OOB-W-4 크래시용 notifyOwner 는 채널의 notifyOwner 만 한 번씩 부르고 값 없이 끝난다 (T-1227)", async () => {
    const h = assemble();
    const a = vi.fn(async () => "key-a");
    const b = vi.fn(async () => undefined);
    h.channels.set("a", channel({ notifyOwnerInConversation: a }));
    h.channels.set("b", channel({ notifyOwner: b }));
    await expect(h.notifyOwner("알림")).resolves.toBeUndefined();
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);
  });
});

describe("스케줄러 안내 — 놓친 1회성 예약 알림을 놓인 대화에 남긴다 (T-236, T-1227)", () => {
  it("C1 놓인 키 하나에 알림(notice)으로 한 번 기록한다", async () => {
    const h = assemble();
    h.channels.set("a", channel({ notifyOwnerInConversation: async () => "K1" }));
    await expect(h.notifierOf()("T")).resolves.toBeUndefined();
    expect(h.record.mock.calls).toEqual([["K1", "notice", "T"]]);
  });

  it("C2 채널 둘에 놓이면 각 키에 같은 문구로 한 번씩", async () => {
    const h = assemble();
    h.channels.set("a", channel({ notifyOwnerInConversation: async () => "K1" }));
    h.channels.set("b", channel({ notifyOwnerInConversation: async () => "K2" }));
    await h.notifierOf()("T");
    expect(h.record.mock.calls).toEqual(expect.arrayContaining([["K1", "notice", "T"], ["K2", "notice", "T"]]));
    expect(h.record).toHaveBeenCalledTimes(2);
  });

  it("C3 같은 키가 두 번 나와도 한 번만 기록한다", async () => {
    const h = assemble();
    h.channels.set("a", channel({ notifyOwnerInConversation: async () => "K1" }));
    h.channels.set("b", channel({ notifyOwnerInConversation: async () => "K1" }));
    await h.notifierOf()("T");
    expect(h.record.mock.calls).toEqual([["K1", "notice", "T"]]);
  });

  it("C4 크래시 알림이 쓰는 notifyOwner 는 보내기만 하고 기록하지 않는다", async () => {
    const h = assemble();
    const a = vi.fn(async () => undefined);
    h.channels.set("a", channel({ notifyOwner: a }));
    await h.notifyOwner("T");
    expect(a).toHaveBeenCalledTimes(1);
    expect(h.record).not.toHaveBeenCalled();
  });

  it("C5 기록이 실패해도 알림은 끝나고 warn 이 남는다 — 알림은 이미 갔다", async () => {
    const logger = new InMemoryStructuredLogger();
    const recorder = createOutOfBandRecorder({
      logger,
      runtime: {
        appendAfterSessionWork: async () => {
          throw new Error("lane gone");
        },
      } as never,
    });
    const h = assemble({ recorder });
    const a = vi.fn(async () => "K1");
    h.channels.set("a", channel({ notifyOwnerInConversation: a }));
    await expect(h.notifierOf()("T")).resolves.toBeUndefined();
    expect(a).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(logger.snapshot().filter((e) => e.event === "gateway.oob.record_failed")).toMatchObject([
        { level: "warn", sessionKey: "K1", kind: "notice", reason: "lane gone" },
      ]),
    );
  });

  it("C6 놓인 키를 아무도 모르면 기록하지 않고 끝난다 (T-1227: 보관함에 1건)", async () => {
    const h = assemble();
    h.channels.set("a", channel({ notifyOwner: async () => undefined }));
    await expect(h.notifierOf()("T")).resolves.toBeUndefined();
    expect(h.record).not.toHaveBeenCalled();
    expect(h.missedInbox.take("daily")?.items).toHaveLength(1);
  });

  const pastAtJob = {
    id: "remind",
    name: "약 먹기",
    enabled: true,
    schedule: { kind: "at" as const, at: "2020-01-01T09:00:00" },
    message: "약 먹을 시간",
    sessionKey: "project:daily:cli:main",
  };

  /** The start.ts order: the scheduler starts with no channel, Telegram attaches, then the notifier is connected. */
  function wireAfterTelegram(h: ReturnType<typeof assemble>) {
    wireMissedRunNotice({ cronScheduler: h.cronScheduler, deliverNotice: h.deliverNotice, recordOutOfBand: h.recordOutOfBand });
  }

  it("C7 실제 스케줄러·실제 조립 순서 — notify 정책에서 놓친 1회성 예약 알림이 한 번 가고 놓인 키에 그 문구로 기록된다", async () => {
    const h = assemble({ spongeConfig: { cron: { atMissedPolicy: "notify" } } });
    const sent = vi.fn(async (_text: string, _projectId?: string) => "K1");
    h.cronScheduler!.start([pastAtJob] as never);
    try {
      h.channels.set("telegram", channel({ notifyOwnerInConversation: sent }));
      wireAfterTelegram(h);
      await vi.waitFor(() => expect(h.record).toHaveBeenCalledTimes(1));
    } finally {
      h.cronScheduler!.stop();
    }
    expect(sent).toHaveBeenCalledTimes(1);
    const text = sent.mock.calls[0]![0];
    expect(text).toContain("약 먹기");
    expect(h.record.mock.calls).toEqual([["K1", "notice", text]]);
  });

  it("T-1227 C7′ 채널이 빈 채로 start 하면 그 시점 전송 0회, 채널을 붙이고 알림기를 연결하면 그 안내가 정확히 1회", async () => {
    const h = assemble({ spongeConfig: { cron: { atMissedPolicy: "notify" } } });
    const sent = vi.fn(async (_text: string, _projectId?: string) => "K1");
    expect(h.channels.size).toBe(0);
    h.cronScheduler!.start([pastAtJob] as never);
    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(sent).not.toHaveBeenCalled();
      expect(h.missedInbox.take("daily")).toBeUndefined();
      h.channels.set("telegram", channel({ notifyOwnerInConversation: sent }));
      wireAfterTelegram(h);
      await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      h.cronScheduler!.stop();
    }
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0]![0]).toContain("약 먹기");
    expect(sent.mock.calls[0]![1]).toBe("daily");
    // Reached the owner, so it is not kept as a missed one as well.
    expect(h.missedInbox.take("daily")).toBeUndefined();
  });

  it("C8 notify 정책이 아니면 알림도 기록도 없다", async () => {
    const h = assemble({ spongeConfig: { cron: { atMissedPolicy: "run" } } });
    const sent = vi.fn(async (_text: string) => "K1");
    h.cronScheduler!.start([pastAtJob] as never);
    h.channels.set("telegram", channel({ notifyOwnerInConversation: sent }));
    wireAfterTelegram(h);
    h.cronScheduler!.stop();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent).not.toHaveBeenCalled();
    expect(h.record).not.toHaveBeenCalled();
  });
});

describe("예약 저장소 문제를 상태판에 (T-1824)", () => {
  it("SN-A8 조립된 스케줄러가 깨진 예약 파일을 만나면 소유자 알림 문장을 상태판 reporter 에 한 번 건넨다", () => {
    const file = dataLayout(dataDir).projectState("daily").cronFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{not json");
    const reportCronStoreProblem = vi.fn();
    const counter = new WriteFailureCount();
    const assembled = assembleChannelsAndCron({
      logger: new InMemoryStructuredLogger(),
      spongeConfig: {},
      dataLayoutPaths: dataLayout(dataDir),
      locale: "ko",
      runtime: {} as never,
      statusNotices: {
        reportCronStoreProblem,
        writeFailures: {
          transcript: new WriteFailureCount(),
          sessionStore: new WriteFailureCount(),
          profileStore: new WriteFailureCount(),
          cronLastRun: counter,
          systemJobState: new WriteFailureCount(),
          missedInbox: new WriteFailureCount(),
        },
      },
    });
    try {
      expect(reportCronStoreProblem).toHaveBeenCalledTimes(1);
      expect(reportCronStoreProblem.mock.calls[0]![0]).toContain("daily");
    } finally {
      assembled.cronScheduler!.stop();
    }
  });
});

