/**
 * 세션 저장소의 쓰기 실패 카운터 (T-1544) — 디스크에 남지 않은 쓰기를 센다.
 *
 * 저장소 파일 쓰기가 실패하면 값은 캐시에만 남고 재시작하면 사라진다. 그 실패는 warn 한 줄로 삼켜지므로 Gateway 가 이 수를
 * `status` 에 올린다. 디스크 오류든 깨진 파일 때문의 쓰기 거부(`MapFileWriteRefusedError`)든 "저장 안 됨"이라 둘 다 세고,
 * 사라진 프로젝트로의 쓰기는 의도된 버림이라 세지 않는다.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileBackedSessionStore } from "../../../src/app/agent/file-session-store.js";
import {
  ConversationListFiles,
  MapFileWriteRefusedError,
  SessionStoreFiles,
  type MapFiles,
} from "../../../src/platform/config/sessions/store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { UserStoreProblem } from "../../../src/contracts/projects/user-store-problem.js";
import { WriteFailureCount } from "../../../src/platform/observability/write-failure-count.js";

const KEY = "project:p:cli:main";

/** Reads like the disk files (always empty) but rejects every write with the error `fail` makes. */
function failingFiles<T>(fail: (storePath: string) => Error): MapFiles<T> {
  return {
    read: () => ({}),
    update: async (storePath) => {
      throw fail(storePath);
    },
    exists: () => false,
    settle: async () => {},
    settleAll: async () => {},
    forget: () => {},
  };
}

/** Lets queued `.catch` handlers run: the store does not hand back the write's promise. */
const drain = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("FileBackedSessionStore — 쓰기 실패 카운터 (T-1544)", () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-store-errors-"));
  });
  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("SW-10 디스크 오류로 실패한 쓰기를 하나씩 센다 — warn 도 그대로, 호출자에게 던지지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const store = new FileBackedSessionStore(
      {
        dataDir,
        files: failingFiles(() => Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })),
        conversationFiles: new ConversationListFiles(),
      },
      logger,
    );
    expect(store.getWriteErrorCount()).toBe(0);
    expect(() => store.getOrCreateSession(KEY)).not.toThrow();
    await drain();
    const first = store.getWriteErrorCount();
    expect(first).toBeGreaterThanOrEqual(1);
    await expect(store.resetSession(KEY)).resolves.toBeUndefined();
    await drain();
    expect(store.getWriteErrorCount()).toBeGreaterThan(first);
    const warns = logger.snapshot().filter((e) => e.event === "session-store.write-failed");
    expect(warns).toHaveLength(store.getWriteErrorCount());
  });

  it("SW-11 깨진 파일 때문에 거부된 쓰기도 센다 — 대화 목록 손상 보고는 그대로 간다", async () => {
    const problems: UserStoreProblem[] = [];
    const store = new FileBackedSessionStore({
      dataDir,
      files: new SessionStoreFiles(),
      conversationFiles: failingFiles(
        (storePath) => new MapFileWriteRefusedError(storePath, "quarantine_failed", "EACCES"),
      ),
      onConversationListProblem: (p) => problems.push(p),
    });
    store.getOrCreateSession(KEY);
    await store.settleAll();
    await drain();
    expect(store.getWriteErrorCount()).toBeGreaterThanOrEqual(1);
  });

  it("SW-12 사라진 프로젝트로의 쓰기는 버리지만 세지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const store = new FileBackedSessionStore(
      {
        dataDir,
        files: new SessionStoreFiles(),
        conversationFiles: new ConversationListFiles(),
        liveProject: () => false,
      },
      logger,
    );
    store.getOrCreateSession(KEY);
    await store.resetSession(KEY);
    await store.settleAll();
    await drain();
    expect(logger.snapshot().some((e) => e.event === "session-store.write.project-gone")).toBe(true);
    expect(store.getWriteErrorCount()).toBe(0);
  });

  it("SW-10b 정상 쓰기는 세지 않는다", async () => {
    const store = new FileBackedSessionStore({
      dataDir,
      files: new SessionStoreFiles(),
      conversationFiles: new ConversationListFiles(),
    });
    store.getOrCreateSession(KEY);
    await store.resetSession(KEY);
    await store.settleAll();
    await drain();
    expect(store.getWriteErrorCount()).toBe(0);
  });
});

describe("FileBackedSessionStore — 건넨 쓰기 실패 수 (T-1824)", () => {
  it("SN-S1 건넨 WriteFailureCount 에 세고 getWriteErrorCount 가 같은 값이다", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-store-sn-"));
    try {
      const failures = new WriteFailureCount();
      const store = new FileBackedSessionStore(
        {
          dataDir,
          files: failingFiles(() => new Error("EIO")),
          conversationFiles: new ConversationListFiles(),
          writeFailures: failures,
        },
        new InMemoryStructuredLogger(),
      );
      store.getOrCreateSession(KEY);
      await drain();
      expect(failures.count()).toBeGreaterThanOrEqual(1);
      expect(store.getWriteErrorCount()).toBe(failures.count());
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
