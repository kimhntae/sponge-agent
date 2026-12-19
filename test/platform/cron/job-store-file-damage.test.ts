// T-1298 — a whole damaged or unreadable cron.json is reported through `load().rejected`, like the job-level
// rejection of T-1235. Pass bar: run 20261113_cron-file-damage-notice design §5 JS-DMG-*.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileCronJobStore } from "../../../src/platform/cron/job-store.js";
import type { PersistedCronJob } from "../../../src/contracts/cron/persisted.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const NOW = 1_700_000_000_000;
let dataDir: string;
const cronFile = (projectId: string): string => dataLayout(dataDir).projectState(projectId).cronFile;
const corrupt = (projectId: string): string => `${cronFile(projectId)}.corrupt-${NOW}`;
const writeCronFile = (projectId: string, content: unknown): void => {
  fs.mkdirSync(path.dirname(cronFile(projectId)), { recursive: true });
  fs.writeFileSync(cronFile(projectId), typeof content === "string" ? content : JSON.stringify(content));
};
const jobOf = (project: string, id = project): PersistedCronJob => ({
  id: `cc-cron:${id}`,
  name: "매일 점검",
  schedule: { kind: "every", everyMs: 3_600_000, anchorMs: 0 },
  message: "점검해줘",
  sessionKey: `project:${project}:cli:main`,
});
const newStore = (logger?: InMemoryStructuredLogger): FileCronJobStore =>
  new FileCronJobStore({ dataDir, now: () => NOW, ...(logger ? { logger } : {}) });
const spyReadFails = (target: string, code: string): void => {
  const real = fs.readFileSync.bind(fs) as (...args: unknown[]) => unknown;
  vi.spyOn(fs, "readFileSync").mockImplementation(((...args: unknown[]) => {
    if (args[0] === target) throw Object.assign(new Error(code), { code });
    return real(...args);
  }) as typeof fs.readFileSync);
};

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-cron-damage-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("FileCronJobStore — 파일 단위 손상 (T-1298)", () => {
  it("T-1298 JS-DMG-1 깨진 JSON 은 옮긴 경로와 함께 file-corrupt 한 건으로 알린다", () => {
    writeCronFile("daily", "{ not json");
    const logger = new InMemoryStructuredLogger();
    expect(newStore(logger).load()).toEqual({
      ok: true,
      jobs: [],
      rejected: [{ kind: "file-corrupt", projectId: "daily", keptPath: corrupt("daily") }],
    });
    expect(fs.readFileSync(corrupt("daily"), "utf-8")).toBe("{ not json");
    expect(logger.snapshot().filter((e) => e.event === "cron.store.corrupt")).toHaveLength(1);
  });

  it("T-1298 JS-DMG-2 겉모양이 틀려도 같은 모양의 file-corrupt 한 건", () => {
    // T-1542: an unknown top-level field alone is a newer build's file, not a broken one (job-store.test NEWER).
    // T-1732: the current version, so the shape alone is wrong — version 1 is now an older file (read-only, CJ-1).
    for (const content of [{ version: 2, jobs: { a: 1 } }, { version: 2 }]) {
      fs.rmSync(path.dirname(cronFile("daily")), { recursive: true, force: true });
      writeCronFile("daily", content);
      expect(newStore().load()).toEqual({
        ok: true,
        jobs: [],
        rejected: [{ kind: "file-corrupt", projectId: "daily", keptPath: corrupt("daily") }],
      });
    }
  });

  it("T-1298 JS-DMG-3 옮기기가 실패하면 원래 파일 경로를 알리고 원본은 그대로다", () => {
    writeCronFile("daily", "{ not json");
    fs.mkdirSync(path.join(corrupt("daily"), "x"), { recursive: true });
    expect(newStore().load()).toEqual({
      ok: true,
      jobs: [],
      rejected: [{ kind: "file-corrupt", projectId: "daily", keptPath: cronFile("daily") }],
    });
    expect(fs.readFileSync(cronFile("daily"), "utf-8")).toBe("{ not json");
  });

  it("T-1298 JS-DMG-4 읽기 불가는 파일 경로로 file-unreadable 한 건이고 파일은 옮기지 않는다", () => {
    writeCronFile("daily", { version: 2, jobs: [jobOf("daily")] });
    spyReadFails(cronFile("daily"), "EACCES");
    const logger = new InMemoryStructuredLogger();
    expect(newStore(logger).load()).toEqual({
      ok: true,
      jobs: [],
      rejected: [{ kind: "file-unreadable", projectId: "daily", keptPath: cronFile("daily") }],
    });
    expect(logger.snapshot().filter((e) => e.event === "cron.store.unreadable")).toHaveLength(1);
    expect(fs.readdirSync(path.dirname(cronFile("daily"))).filter((f) => /corrupt|rejected/.test(f))).toEqual([]);
  });

  it("T-1298 JS-DMG-5 부재와 정상 파일은 rejected 를 만들지 않는다", () => {
    expect(newStore().load()).toEqual({ ok: true, jobs: [] });
    writeCronFile("daily", { version: 2, jobs: [jobOf("daily")] });
    expect(newStore().load()).toEqual({ ok: true, jobs: [jobOf("daily")] });
  });

  it("T-1298 JS-DMG-7 항목 거부·깨진 JSON·읽기 불가·정상이 섞여도 각자 맞는 kind 로 한 건씩", () => {
    writeCronFile("alpha", { version: 2, jobs: [jobOf("alpha"), { ...jobOf("alpha", "bad"), timeoutSeconds: "soon" }] });
    writeCronFile("beta", "{ not json");
    writeCronFile("gamma", { version: 2, jobs: [jobOf("gamma")] });
    writeCronFile("delta", { version: 2, jobs: [jobOf("delta")] });
    spyReadFails(cronFile("delta"), "EACCES");

    const loaded = newStore().load();
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect((loaded.rejected ?? []).map((r) => [r.projectId, r.kind]).sort()).toEqual([
      ["alpha", "entries"],
      ["beta", "file-corrupt"],
      ["delta", "file-unreadable"],
    ]);
    expect(loaded.jobs.map((j) => j.id).sort()).toEqual(["cc-cron:alpha", "cc-cron:gamma"]);
  });

  it("T-1627 JS-DMG-8 항목 거부는 사본을 쓰지 않는다 — 옛 사본 자리가 막혀 있어도 파일을 격리하지 않고 entries 로 알린다", () => {
    writeCronFile("daily", { version: 2, jobs: [jobOf("daily"), { ...jobOf("daily", "bad"), timeoutSeconds: "soon" }] });
    fs.mkdirSync(path.join(`${cronFile("daily")}.rejected-${NOW}`, "x"), { recursive: true });
    expect(newStore().load()).toEqual({
      ok: true,
      jobs: [jobOf("daily")],
      rejected: [{ kind: "entries", projectId: "daily", count: 1, keptPath: cronFile("daily") }],
    });
    expect(fs.existsSync(corrupt("daily"))).toBe(false);
  });

  it("T-1298 JS-DMG-9 손상은 한 번 옮기면 다시 알리지 않고, 읽기 불가는 로드마다 다시 알린다", () => {
    writeCronFile("daily", "{ not json");
    const store = newStore();
    expect(store.load()).toMatchObject({ rejected: [{ kind: "file-corrupt" }] });
    expect(store.load()).toEqual({ ok: true, jobs: [] });

    writeCronFile("stocks", { version: 2, jobs: [jobOf("stocks")] });
    spyReadFails(cronFile("stocks"), "EACCES");
    expect(store.load()).toMatchObject({ rejected: [{ kind: "file-unreadable", projectId: "stocks" }] });
    expect(store.load()).toMatchObject({ rejected: [{ kind: "file-unreadable", projectId: "stocks" }] });
  });
});
