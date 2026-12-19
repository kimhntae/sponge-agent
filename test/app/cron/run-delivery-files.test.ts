/**
 * T-1863 — a scheduled run's `send_file` files go where its result landed: after a delivered body, to the first
 * landed conversation in the order attached; never after a held or lost body; never another run's; logged when not
 * sent (design §5 rows 9a·9b·10).
 */
import { describe, expect, it, vi } from "vitest";
import { CronRunDelivery, type CronJobLookup } from "../../../src/app/cron/run-delivery.js";
import { ScheduledResultFileShelf } from "../../../src/app/cron/scheduled-result-files.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import type { DeliveryOutcome } from "../../../src/contracts/cron/delivery.js";
import type { OutgoingFile } from "../../../src/contracts/channels/file-send.js";
import type { MessageOpResult } from "../../../src/contracts/channels/message-ops.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const CRON_KEY = "project:daily:cron:abc";
const ORIGIN = { channelType: "telegram" as const, sessionKey: "project:daily:tg:7" };
const job: CronJobLookup = { id: "cron:abc", name: "아침 브리핑", origin: ORIGIN };
const fileA: OutgoingFile = { path: "/p/projects/daily/a.png", name: "a.png", kind: "photo" };
const fileB: OutgoingFile = { path: "/p/projects/daily/b.csv", name: "b.csv", kind: "document" };

function harness(
  outcome: DeliveryOutcome,
  options: { sendFile?: false; sendResult?: MessageOpResult; lookup?: CronJobLookup | undefined } = {},
) {
  let listener: ((e: RuntimeEvent) => void) | undefined;
  const logger = new InMemoryStructuredLogger();
  const shelf = new ScheduledResultFileShelf();
  const deliver = vi.fn(async (): Promise<DeliveryOutcome> => outcome);
  const sendFile = vi.fn(async (_key: string, _file: OutgoingFile): Promise<MessageOpResult> => options.sendResult ?? { ok: true });
  const settled = vi.fn();
  new CronRunDelivery({
    locale: "ko",
    subscribe: (l) => {
      listener = l;
      return () => undefined;
    },
    port: { deliver },
    logger,
    getJob: (key) => (key === CRON_KEY ? ("lookup" in options ? options.lookup : job) : undefined),
    onRunSettled: settled,
    files: shelf,
    ...(options.sendFile === false ? {} : { sendFile }),
  }).start();
  const emit = (e: RuntimeEvent) => listener?.(e);
  const events = (name: string) => logger.snapshot().filter((e) => e.event === name);
  return { shelf, deliver, sendFile, settled, emit, events, logger };
}

const base = (runId: string) => ({ runId, sessionId: "s1", sessionKey: CRON_KEY, at: "2026-12-07T00:00:00.000Z" });
const completed = (runId = "r1"): RuntimeEvent => ({
  ...base(runId),
  stream: "run.completed",
  data: { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 },
});
const failed = (runId = "r1"): RuntimeEvent => ({ ...base(runId), stream: "run.failed", data: { phase: "error", message: "boom" } });

describe("T1863 예약 결과의 파일", () => {
  it("T1863 F1 delivered 면 첫 landed 키로, 붙인 순서대로", async () => {
    const h = harness({ status: "delivered", landedKeys: ["k1", "k2"] });
    h.shelf.attach("r1", fileA);
    h.shelf.attach("r1", fileB);
    h.emit(completed());
    await vi.waitFor(() => expect(h.settled).toHaveBeenCalledTimes(1));
    expect(h.sendFile.mock.calls).toEqual([
      ["k1", fileA],
      ["k1", fileB],
    ]);
  });

  // T-1914 changed the held case: the inbox item keeps the files, so it is logged as held, not as not sent.
  it("T1863 F2 held 면 보내지 않고 보관함이 쥔다 — files_held 한 번 (개수만, T-1914)", async () => {
    const h = harness({ status: "held" });
    h.shelf.attach("r1", fileA);
    h.shelf.attach("r1", fileB);
    h.emit(completed());
    await vi.waitFor(() => expect(h.settled).toHaveBeenCalledTimes(1));
    expect(h.sendFile).not.toHaveBeenCalled();
    expect(h.events("cron.delivery.files_held")).toEqual([expect.objectContaining({ runId: "r1", count: 2 })]);
    expect(h.events("cron.delivery.files_not_sent")).toEqual([]);
  });

  it("T1863 F3 lost 면 보내지 않고 files_not_sent 한 번", async () => {
    const h = harness({ status: "lost", reason: "nowhere" });
    h.shelf.attach("r1", fileA);
    h.emit(completed());
    await vi.waitFor(() => expect(h.settled).toHaveBeenCalledTimes(1));
    expect(h.sendFile).not.toHaveBeenCalled();
    expect(h.events("cron.delivery.files_not_sent")).toEqual([expect.objectContaining({ count: 1, reason: "lost" })]);
  });

  it("T1863 F4 delivered 인데 landed 키가 없으면 보내지 않는다", async () => {
    const h = harness({ status: "delivered", landedKeys: [] });
    h.shelf.attach("r1", fileA);
    h.emit(completed());
    await vi.waitFor(() => expect(h.settled).toHaveBeenCalledTimes(1));
    expect(h.sendFile).not.toHaveBeenCalled();
    expect(h.events("cron.delivery.files_not_sent")).toHaveLength(1);
  });

  it("T1863 F5 다른 run 의 파일은 섞이지 않는다", async () => {
    const h = harness({ status: "delivered", landedKeys: ["k1"] });
    h.shelf.attach("rA", fileA);
    h.emit(completed("rB"));
    await vi.waitFor(() => expect(h.settled).toHaveBeenCalledTimes(1));
    expect(h.sendFile).not.toHaveBeenCalled();
  });

  it("T1863 F6 실패로 끝난 run 도 결과가 닿으면 보내고, 같은 runId 를 다시 써도 이전 첨부가 없다", async () => {
    const h = harness({ status: "delivered", landedKeys: ["k1"] });
    h.shelf.attach("r1", fileA);
    h.emit(failed("r1"));
    await vi.waitFor(() => expect(h.settled).toHaveBeenCalledTimes(1));
    expect(h.sendFile).toHaveBeenCalledTimes(1);
    h.emit(completed("r1"));
    await vi.waitFor(() => expect(h.settled).toHaveBeenCalledTimes(2));
    expect(h.sendFile).toHaveBeenCalledTimes(1);
  });

  it("T1863 F7 첨부 없는 run 은 sendFile 호출 0, 로그도 없다", async () => {
    const h = harness({ status: "delivered", landedKeys: ["k1"] });
    h.emit(completed());
    await vi.waitFor(() => expect(h.settled).toHaveBeenCalledTimes(1));
    expect(h.sendFile).not.toHaveBeenCalled();
    expect(h.events("cron.delivery.files_not_sent")).toHaveLength(0);
  });

  it("T1863 F8 sendFile 의존이 없으면 조용히 사라지지 않는다 — files_not_sent", async () => {
    const h = harness({ status: "delivered", landedKeys: ["k1"] }, { sendFile: false });
    h.shelf.attach("r1", fileA);
    h.emit(completed());
    await vi.waitFor(() => expect(h.settled).toHaveBeenCalledTimes(1));
    expect(h.events("cron.delivery.files_not_sent")).toEqual([expect.objectContaining({ count: 1, reason: "no_sender" })]);
  });

  it("T1863 F9 보내기 실패는 file_failed 로 남고 배달·정산은 그대로", async () => {
    const h = harness({ status: "delivered", landedKeys: ["k1"] }, { sendResult: { ok: false, reason: "too big" } });
    h.shelf.attach("r1", fileA);
    h.emit(completed());
    await vi.waitFor(() => expect(h.settled).toHaveBeenCalledTimes(1));
    expect(h.events("cron.delivery.file_failed")).toEqual([expect.objectContaining({ runId: "r1", kind: "photo", reason: "too big" })]);
  });

  it("T1863 F10 origin 없는 잡의 첨부도 files_not_sent", async () => {
    const h = harness({ status: "delivered", landedKeys: ["k1"] }, { lookup: { id: "cron:abc", name: "설정 잡" } });
    h.shelf.attach("r1", fileA);
    h.emit(completed());
    await vi.waitFor(() => expect(h.settled).toHaveBeenCalledTimes(1));
    expect(h.sendFile).not.toHaveBeenCalled();
    expect(h.events("cron.delivery.files_not_sent")).toEqual([expect.objectContaining({ reason: "no_origin" })]);
  });

  it("T1863 O2 파일 로그에 경로가 없다", async () => {
    const h = harness({ status: "held" });
    h.shelf.attach("r1", fileA);
    h.emit(completed());
    await vi.waitFor(() => expect(h.settled).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(h.logger.snapshot())).not.toContain("a.png");
  });
});

describe("T1914 보관된 결과의 파일은 포트로 넘어가 보관 항목에 실린다", () => {
  it("T1914 R1 held + 파일 2개 — 포트가 세 번째 인자로 받고 files_held 1회, files_not_sent 0회", async () => {
    const h = harness({ status: "held" });
    h.shelf.attach("r1", fileA);
    h.shelf.attach("r1", fileB);
    h.emit(completed());
    await vi.waitFor(() => expect(h.settled).toHaveBeenCalledTimes(1));
    expect(h.deliver).toHaveBeenCalledTimes(1);
    expect((h.deliver.mock.calls[0] as unknown[])[2]).toEqual([fileA, fileB]);
    expect(h.events("cron.delivery.files_held")).toEqual([expect.objectContaining({ level: "info", runId: "r1", count: 2 })]);
    expect(h.events("cron.delivery.files_not_sent")).toEqual([]);
  });

  it("T1914 R2 delivered + 파일 — 지금처럼 첫 키로 보내고 보관 로그가 없다", async () => {
    const h = harness({ status: "delivered", landedKeys: ["k1"] });
    h.shelf.attach("r1", fileA);
    h.emit(completed());
    await vi.waitFor(() => expect(h.settled).toHaveBeenCalledTimes(1));
    expect(h.sendFile.mock.calls).toEqual([["k1", fileA]]);
    expect(h.events("cron.delivery.files_held")).toEqual([]);
  });

  it("T1914 R3 lost·origin 없음은 지금처럼 files_not_sent", async () => {
    const lost = harness({ status: "lost", reason: "nowhere" });
    lost.shelf.attach("r1", fileA);
    lost.emit(completed());
    await vi.waitFor(() => expect(lost.settled).toHaveBeenCalledTimes(1));
    expect(lost.events("cron.delivery.files_not_sent")).toEqual([expect.objectContaining({ reason: "lost" })]);
    const noOrigin = harness({ status: "held" }, { lookup: { id: "cron:abc", name: "n" } });
    noOrigin.shelf.attach("r1", fileA);
    noOrigin.emit(completed());
    await vi.waitFor(() => expect(noOrigin.events("cron.delivery.files_not_sent")).toHaveLength(1));
    expect(noOrigin.events("cron.delivery.files_not_sent")[0]).toEqual(expect.objectContaining({ reason: "no_origin" }));
    expect(noOrigin.events("cron.delivery.files_held")).toEqual([]);
  });

  it("T1914 R4 파일 없는 run 이 held 면 files_held 가 없고 포트에 files 인자를 넘기지 않는다", async () => {
    const h = harness({ status: "held" });
    h.emit(completed());
    await vi.waitFor(() => expect(h.settled).toHaveBeenCalledTimes(1));
    expect(h.deliver.mock.calls[0]).toHaveLength(2);
    expect(h.events("cron.delivery.files_held")).toEqual([]);
  });
});
