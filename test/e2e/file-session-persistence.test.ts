/**
 * E2E: FileBackedSessionStore Persistence
 *
 * Verifies that session data written by one runtime instance can be read back
 * by a new runtime instance using the same store file — simulating a restart.
 */

import { SessionStoreFiles, ConversationListFiles } from "../../src/platform/config/sessions/store.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { SpongeAgentRuntime } from "../../src/app/agent/runtime.js";
import { FileBackedSessionStore } from "../../src/app/agent/file-session-store.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { DEFAULT_PROJECT_ID, normalizeStoreSessionKey } from "../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../src/platform/observability/structured-logger.js";

const testLogger = new InMemoryStructuredLogger();

let tempDir: string;
let storePath: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-e2e-persist-"));
  // 이 파일의 세션 키에는 프로젝트가 없다 — 기본 프로젝트의 파일로 간다.
  storePath = dataLayout(tempDir).projectState(DEFAULT_PROJECT_ID).sessionStoreFile;
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("E2E: FileBackedSessionStore 영속성", () => {
  it("run 완료 후 파일에 session이 저장됨", async () => {
    const sessionStore = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    const runtime = new SpongeAgentRuntime({ locale: "ko", logger: testLogger,
      sessionStore,
      attemptExecutor: async () => ({ assistantText: "hello" }),
    });

    const { runId, sessionKey } = runtime.run({ message: "test", sessionKey: "persist-test" });
    await runtime.wait(runId);

    // File must exist after run
    expect(fs.existsSync(storePath)).toBe(true);

    // Session must be retrievable from the same instance
    const session = runtime.getSession(normalizeStoreSessionKey(sessionKey));
    expect(session).not.toBeNull();
    expect(session!.key).toBe(sessionKey);
  });

  it("새 runtime 인스턴스로 이전 session 복원 가능", async () => {
    // --- First runtime instance ---
    const store1 = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    const runtime1 = new SpongeAgentRuntime({ locale: "ko", logger: testLogger,
      sessionStore: store1,
      attemptExecutor: async () => ({ assistantText: "first run" }),
    });

    const { runId, sessionKey } = runtime1.run({ message: "hello", sessionKey: "restart-test" });
    await runtime1.wait(runId);

    const sessionBefore = runtime1.getSession(normalizeStoreSessionKey(sessionKey));
    expect(sessionBefore).not.toBeNull();
    const sessionId = sessionBefore!.sessionId;

    // Clear the in-process cache to simulate a fresh start

    // --- Second runtime instance (same store file) ---
    const store2 = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    const runtime2 = new SpongeAgentRuntime({ locale: "ko", logger: testLogger,
      sessionStore: store2,
      attemptExecutor: async () => ({ assistantText: "second run" }),
    });

    const sessionAfter = runtime2.getSession(normalizeStoreSessionKey(sessionKey));
    expect(sessionAfter).not.toBeNull();
    // Same session ID — persistent identity preserved
    expect(sessionAfter!.sessionId).toBe(sessionId);
    expect(sessionAfter!.key).toBe(sessionKey);
  });

  it("복원된 session에서 totalRuns 카운터 유지", async () => {
    // First runtime: run twice
    const store1 = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    const runtime1 = new SpongeAgentRuntime({ locale: "ko", logger: testLogger,
      sessionStore: store1,
      attemptExecutor: async () => ({ assistantText: "ok" }),
    });

    const r1 = runtime1.run({ message: "run1", sessionKey: "counter-test" });
    await runtime1.wait(r1.runId);
    const r2 = runtime1.run({ message: "run2", sessionKey: "counter-test" });
    await runtime1.wait(r2.runId);

    const sessionBefore = runtime1.getSession(normalizeStoreSessionKey(r1.sessionKey));
    expect(sessionBefore!.usage.totalRuns).toBe(2);

    // Simulate restart

    const store2 = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    const runtime2 = new SpongeAgentRuntime({ locale: "ko", logger: testLogger,
      sessionStore: store2,
      attemptExecutor: async () => ({ assistantText: "ok" }),
    });

    // Run once more on the restored session
    const r3 = runtime2.run({ message: "run3", sessionKey: "counter-test" });
    await runtime2.wait(r3.runId);

    const sessionAfter = runtime2.getSession(normalizeStoreSessionKey(r3.sessionKey));
    expect(sessionAfter!.usage.totalRuns).toBe(3);
  });
});
