// T-1298 — a whole damaged or unreadable cron.json is told to the owner like the job-level rejection of T-1235.
// Pass bar: run 20261113_cron-file-damage-notice design §5 SCH-DMG-*.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { CronScheduler } from "../../../src/app/cron/scheduler.js";
import { cronText } from "../../../src/app/cron/cron-text.js";
import type { NoticeAddress } from "../../../src/contracts/cron/delivery.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { FileCronLastRunStore } from "../../../src/platform/cron/last-run-store.js";
import {
  FileCronJobStore,
  type CronJobStore,
  type CronJobStoreLoadResult,
  type CronRejectedJobs,
} from "../../../src/platform/cron/job-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const PROJECT = "mail";
const ORIGIN = { channelType: "cli", sessionKey: `project:${PROJECT}:cli:main` } as const;
const NOW = new Date(2026, 10, 12, 10, 5, 0).getTime();

let dataDir: string;
const cronFile = (project = PROJECT): string => dataLayout(dataDir).projectState(project).cronFile;
const projectDir = (): string => path.dirname(cronFile());

/** A store whose `load()` returns a fixed result and whose `save` is a spy. */
function fakeStore(rejected: CronRejectedJobs[]): CronJobStore & { save: Mock<CronJobStore["save"]> } {
  const result: CronJobStoreLoadResult = { ok: true, jobs: [], rejected };
  return { load: () => result, save: vi.fn<CronJobStore["save"]>() };
}

function start(jobStore: CronJobStore) {
  const logger = new InMemoryStructuredLogger();
  const notifyOwner = vi.fn(async (_text: string, _projectId: string) => {});
  const notify = vi.fn(async (_target: unknown, _text: string) => {});
  const notifier = async (address: NoticeAddress, text: string): Promise<void> => {
    if (address.kind === "origin") await notify(address.target, text);
    else await notifyOwner(text, address.projectId);
  };
  const scheduler = new CronScheduler({
    locale: "ko",
    pipeline: { submit: vi.fn() } as never,
    logger,
    jobStore,
    lastRunStore: new FileCronLastRunStore({ dataDir, logger }),
  } as never);
  scheduler.start([]);
  const beforeWiring = notifyOwner.mock.calls.length;
  scheduler.setMissedRunNotifier(notifier);
  return { scheduler, logger, notifyOwner, notify, beforeWiring };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  dataDir = makeTempDir("sponge-cron-damage-");
});
afterEach(() => {
  vi.useRealTimers();
  cleanupDir(dataDir);
});

describe("CronScheduler — 파일 단위 손상 알림 (T-1298)", () => {
  it("T-1298 SCH-DMG-1 손상은 알림기 연결 때 소유자에게 한 번, 옮긴 경로와 함께 알리고 다시 저장하지 않는다", () => {
    const store = fakeStore([{ kind: "file-corrupt", projectId: PROJECT, keptPath: "/x/cron.json.corrupt-1" }]);
    const h = start(store);
    expect(h.beforeWiring).toBe(0);
    expect(h.notifyOwner).toHaveBeenCalledTimes(1);
    const [text, projectId] = h.notifyOwner.mock.calls[0]!;
    expect(text).toBe(cronText("ko").fileCorruptKept(PROJECT, "/x/cron.json.corrupt-1"));
    expect(text).toContain("/x/cron.json.corrupt-1");
    expect(projectId).toBe(PROJECT);
    expect(h.notify).not.toHaveBeenCalled();
    expect(store.save).not.toHaveBeenCalled();
    h.scheduler.stop();
  });

  it("T-1298 SCH-DMG-2 읽기 불가는 파일 경로를 담은 다른 문구로 알리고 다시 저장하지 않는다", () => {
    const store = fakeStore([{ kind: "file-unreadable", projectId: PROJECT, keptPath: "/x/cron.json" }]);
    const h = start(store);
    expect(h.notifyOwner).toHaveBeenCalledTimes(1);
    const text = h.notifyOwner.mock.calls[0]![0];
    expect(text).toBe(cronText("ko").fileUnreadable(PROJECT, "/x/cron.json"));
    expect(text).not.toBe(cronText("ko").fileCorruptKept(PROJECT, "/x/cron.json"));
    expect(store.save).not.toHaveBeenCalled();
    h.scheduler.stop();
  });

  it("T-1522 SCH-DMG-L 목록 전체를 못 읽으면 기동은 계속하고 소유자에게 사유와 함께 시작할 때마다 알린다", () => {
    const failing = (): CronJobStore => ({ load: () => ({ ok: false, reason: "read failed: EACCES" }), save: vi.fn() });
    const first = start(failing());
    expect(first.beforeWiring).toBe(0);
    expect(first.notifyOwner).toHaveBeenCalledTimes(1);
    const [text, projectId] = first.notifyOwner.mock.calls[0]!;
    expect(text).toBe(cronText("ko").listUnreadable("read failed: EACCES"));
    expect(text).toContain("EACCES");
    expect(projectId).toBe("daily");
    expect(first.logger.snapshot().some((e) => e.event === "cron.persist.load_failed")).toBe(true);
    first.scheduler.stop();
    const second = start(failing());
    expect(second.notifyOwner).toHaveBeenCalledTimes(1);
    second.scheduler.stop();
  });

  it("T-1298 SCH-DMG-3 읽기 불가는 시작할 때마다 다시 알린다", () => {
    const rejected: CronRejectedJobs[] = [{ kind: "file-unreadable", projectId: PROJECT, keptPath: "/x/cron.json" }];
    const first = start(fakeStore(rejected));
    first.scheduler.stop();
    const second = start(fakeStore(rejected));
    expect(first.notifyOwner).toHaveBeenCalledTimes(1);
    expect(second.notifyOwner).toHaveBeenCalledTimes(1);
    second.scheduler.stop();
  });

  it("T-1298 SCH-DMG-4 손상 끝-끝: 실제 .corrupt- 경로로 한 번 알리고 cron.json 을 만들지 않으며, 다시 시작하면 알리지 않는다", () => {
    fs.mkdirSync(projectDir(), { recursive: true });
    fs.writeFileSync(cronFile(), "{ not json");
    const h = start(new FileCronJobStore({ dataDir, logger: new InMemoryStructuredLogger() }));
    expect(h.notifyOwner).toHaveBeenCalledTimes(1);
    const copies = fs.readdirSync(projectDir()).filter((f) => f.startsWith("cron.json.corrupt-"));
    expect(copies).toHaveLength(1);
    expect(h.notifyOwner.mock.calls[0]![0]).toContain(path.join(projectDir(), copies[0]!));
    expect(fs.existsSync(cronFile())).toBe(false);
    h.scheduler.stop();

    vi.setSystemTime(NOW + 60_000);
    const again = start(new FileCronJobStore({ dataDir, logger: new InMemoryStructuredLogger() }));
    expect(again.notifyOwner).not.toHaveBeenCalled();
    expect(fs.readdirSync(projectDir()).filter((f) => f.startsWith("cron.json.corrupt-"))).toHaveLength(1);
    again.scheduler.stop();
  });

  it("T-1298 SCH-DMG-5 항목 거부와 파일 손상이 섞이면 각자의 길로 알리고, 그것만으로는 다시 저장하지 않는다 (T-1627)", () => {
    const store = fakeStore([
      { kind: "entries", projectId: "alpha", count: 1, keptPath: "/a/cron.json", origin: ORIGIN },
      { kind: "file-corrupt", projectId: "beta", keptPath: "/b/cron.json.corrupt-1" },
    ]);
    const h = start(store);
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify.mock.calls[0]![0]).toEqual(ORIGIN);
    expect(h.notifyOwner).toHaveBeenCalledTimes(1);
    expect(h.notifyOwner.mock.calls[0]![1]).toBe("beta");
    expect(store.save).not.toHaveBeenCalled();
    h.scheduler.stop();
  });

  it("T-1627 SCH-DMG-6 항목 거부만 있으면 다시 저장하지 않는다 — 거부 항목은 파일에 남는다", () => {
    const store = fakeStore([{ kind: "entries", projectId: PROJECT, count: 2, keptPath: "/a/cron.json" }]);
    const h = start(store);
    expect(store.save).not.toHaveBeenCalled();
    h.scheduler.stop();
  });

  it("T-1298 SCH-DMG-7 두 문구는 ko·en 모두 프로젝트와 경로를 담고 서로 다르다", () => {
    for (const locale of ["ko", "en"] as const) {
      const t = cronText(locale);
      const corrupt = t.fileCorruptKept("mail", "/p/cron.json.corrupt-1");
      const unreadable = t.fileUnreadable("mail", "/p/cron.json");
      for (const text of [corrupt, unreadable]) {
        expect(text).toContain("mail");
        expect(text).toContain("/p/cron.json");
      }
      expect(corrupt).not.toBe(unreadable);
      expect(corrupt).not.toBe(t.rejectedJobsKept("mail", 1, "/p/cron.json.corrupt-1"));
    }
    expect(cronText("ko").fileCorruptKept("mail", "/p")).not.toBe(cronText("en").fileCorruptKept("mail", "/p"));
    expect(cronText("ko").fileUnreadable("mail", "/p")).not.toBe(cronText("en").fileUnreadable("mail", "/p"));
  });
});
