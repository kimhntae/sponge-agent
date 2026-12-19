/**
 * T-1824 — 예약 파일·목록·커서가 깨지거나 읽히지 않으면 소유자 알림과 같은 문장을 `onStoreProblem` 에도 건넨다
 * (상태판이 `sponge gateway status`·`sponge chat` 에 내도록). 소유자 알림 자체는 그대로다.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { CronScheduler } from "../../../src/app/cron/scheduler.js";
import { cronText } from "../../../src/app/cron/cron-text.js";
import type { NoticeAddress } from "../../../src/contracts/cron/delivery.js";
import type { CronJobStore, CronJobStoreLoadResult } from "../../../src/platform/cron/job-store.js";
import type { CronWatchStore, WatchCursorProblem } from "../../../src/platform/cron/watch-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const PROJECT = "mail";
const NOW = new Date(2026, 11, 2, 10, 0, 0).getTime();

function storeOf(result: CronJobStoreLoadResult): CronJobStore & { save: Mock<CronJobStore["save"]> } {
  return { load: () => result, save: vi.fn<CronJobStore["save"]>() };
}

/** A watch store that only remembers its problem listener, so a test can report a cursor problem. */
function watchStoreSpy(): { store: CronWatchStore; report: (problem: WatchCursorProblem) => void } {
  let listener: ((problem: WatchCursorProblem) => void) | undefined;
  const store = {
    setProblemListener: (l: (problem: WatchCursorProblem) => void) => {
      listener = l;
    },
  } as unknown as CronWatchStore;
  return { store, report: (problem) => listener?.(problem) };
}

function start(
  jobStore: CronJobStore,
  options: { onStoreProblem?: (text: string) => void; watchStore?: CronWatchStore } = {},
) {
  const logger = new InMemoryStructuredLogger();
  const owner: string[] = [];
  const notifier = async (address: NoticeAddress, text: string): Promise<void> => {
    if (address.kind === "owner") owner.push(text);
  };
  const scheduler = new CronScheduler({
    locale: "ko",
    pipeline: { submit: vi.fn() } as never,
    logger,
    jobStore,
    ...(options.watchStore ? { watchStore: options.watchStore } : {}),
    ...(options.onStoreProblem ? { onStoreProblem: options.onStoreProblem } : {}),
  } as never);
  scheduler.start([]);
  scheduler.setMissedRunNotifier(notifier);
  return { scheduler, logger, owner };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("CronScheduler — onStoreProblem (T-1824)", () => {
  it("SN-C1 깨진 파일·읽을 수 없는 파일·읽을 수 없는 목록마다 소유자 알림과 같은 문장으로 한 번", () => {
    const copy = cronText("ko");
    const cases: { result: CronJobStoreLoadResult; text: string }[] = [
      {
        result: { ok: true, jobs: [], rejected: [{ kind: "file-corrupt", projectId: PROJECT, keptPath: "/x/cron.json.corrupt-1" }] },
        text: copy.fileCorruptKept(PROJECT, "/x/cron.json.corrupt-1"),
      },
      {
        result: { ok: true, jobs: [], rejected: [{ kind: "file-unreadable", projectId: PROJECT, keptPath: "/x/cron.json" }] },
        text: copy.fileUnreadable(PROJECT, "/x/cron.json"),
      },
      { result: { ok: false, reason: "EACCES" }, text: copy.listUnreadable("EACCES") },
    ];
    for (const { result, text } of cases) {
      const reported = vi.fn();
      const h = start(storeOf(result), { onStoreProblem: reported });
      expect(h.owner).toEqual([text]);
      expect(reported).toHaveBeenCalledTimes(1);
      expect(reported).toHaveBeenCalledWith(text);
      h.scheduler.stop();
    }
  });

  it("SN-C1b 감시 커서 파일의 깨짐·읽기 불가도 같은 문장으로 건넨다 — 읽기 불가는 기동당 한 번", () => {
    const copy = cronText("ko");
    const watch = watchStoreSpy();
    const reported = vi.fn();
    const h = start(storeOf({ ok: true, jobs: [] }), { onStoreProblem: reported, watchStore: watch.store });
    watch.report({ kind: "corrupt-kept", projectId: PROJECT, path: "/x/cursor.json.corrupt-1" });
    watch.report({ kind: "unreadable", projectId: PROJECT, path: "/x/cursor.json" });
    watch.report({ kind: "unreadable", projectId: PROJECT, path: "/x/cursor.json" });
    expect(reported.mock.calls.map((c) => c[0])).toEqual([
      copy.watchCursorCorruptKept(PROJECT, "/x/cursor.json.corrupt-1"),
      copy.watchCursorUnreadable(PROJECT, "/x/cursor.json"),
    ]);
    expect(h.owner).toEqual(reported.mock.calls.map((c) => c[0]));
    h.scheduler.stop();
  });

  it("SN-C2 onStoreProblem 이 없으면 지금과 같다 — 소유자 알림은 그대로, 던지지 않는다", () => {
    const h = start(storeOf({ ok: false, reason: "EACCES" }));
    expect(h.owner).toEqual([cronText("ko").listUnreadable("EACCES")]);
    h.scheduler.stop();
  });

  it("SN-C3 onStoreProblem 이 던져도 소유자 알림은 나가고 경고를 남긴다; 건강이 아닌 알림에서는 부르지 않는다", () => {
    const throwing = vi.fn(() => {
      throw new Error("board broke");
    });
    const h = start(storeOf({ ok: false, reason: "EACCES" }), { onStoreProblem: throwing });
    expect(h.owner).toEqual([cronText("ko").listUnreadable("EACCES")]);
    expect(h.logger.snapshot().some((e) => e.event === "cron.store_problem.report_failed")).toBe(true);
    h.scheduler.stop();

    // Entries left out of a file that still reads are told, but they are not a damaged store.
    const reported = vi.fn();
    const entries = start(
      storeOf({ ok: true, jobs: [], rejected: [{ kind: "entries", projectId: PROJECT, count: 2, keptPath: "/x/cron.json" }] }),
      { onStoreProblem: reported },
    );
    expect(entries.owner).toHaveLength(1);
    expect(reported).not.toHaveBeenCalled();
    entries.scheduler.stop();
  });
});
