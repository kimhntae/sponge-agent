/**
 * sessions.json 맵 키의 고정점 확인 (T-207 D3).
 *
 * run 은 정규화된 키로 세션을 찾는다. 파일에 정규형이 아닌 키가 있으면 그 항목은 run 이 닿지 못한다 —
 * 읽을 때 경고만 남기고, 키는 고치지 않는다(마이그레이션이 되고 정규 키 항목과 부딪칠 수 있다).
 * 같은 store 인스턴스는 파일당 한 번만 경고한다.
 */
import { SessionStoreFiles, ConversationListFiles } from "../../../src/platform/config/sessions/store.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileBackedSessionStore } from "../../../src/app/agent/file-session-store.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const EVENT = "session-store.non-canonical-key";
const CANONICAL = "project:daily:cli:main";
const ODD = "project:Daily:cli:main";

function entry(sessionId: string): Record<string, unknown> {
  return { sessionId, updatedAt: 1, createdAt: 1, totalRuns: 3 };
}

describe("FileBackedSessionStore — sessions.json 비정규 키 경고 (T-207)", () => {
  let dataDir: string;
  let file: string;

  beforeEach(() => {
    dataDir = makeTempDir("sponge-canonical-keys-");
    file = dataLayout(dataDir).projectState("daily").sessionStoreFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
  });

  afterEach(() => {
    cleanupDir(dataDir);
  });

  const writeFile = (content: Record<string, unknown>): string => {
    const text = JSON.stringify(content, null, 2);
    fs.writeFileSync(file, text);
    return text;
  };
  const warnings = (logger: InMemoryStructuredLogger) => logger.snapshot().filter((e) => e.event === EVENT);

  it("T7a 정규 키만 든 파일은 경고가 없다 — 키 조회와 목록 모두", () => {
    writeFile({ [CANONICAL]: entry("s-1"), "project:daily:tg:42": entry("s-2") });
    const logger = new InMemoryStructuredLogger();
    const store = new FileBackedSessionStore({ dataDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() }, logger);
    expect(store.getSession(CANONICAL)?.sessionId).toBe("s-1");
    expect(store.listSessions()).toHaveLength(2);
    expect(warnings(logger)).toEqual([]);
  });

  it("T7b·T7c 키 조회 경로 — 비정규 키 하나에 경고 한 건, 파일과 정규 키 항목은 그대로", () => {
    const before = writeFile({ [ODD]: entry("odd"), [CANONICAL]: entry("canon") });
    const logger = new InMemoryStructuredLogger();
    const store = new FileBackedSessionStore({ dataDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() }, logger);

    expect(store.getSession(CANONICAL)?.sessionId).toBe("canon");
    expect(warnings(logger)).toMatchObject([
      { level: "warn", file, key: ODD, canonical: normalizeStoreSessionKey(ODD) },
    ]);
    expect(normalizeStoreSessionKey(ODD)).toBe(CANONICAL);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  it("T7b·T7c 목록 경로 — 같은 경고 한 건, 비정규 항목은 이름이 바뀌지 않고 정규 항목을 덮지 않는다", () => {
    const before = writeFile({ [ODD]: entry("odd"), [CANONICAL]: entry("canon") });
    const logger = new InMemoryStructuredLogger();
    const store = new FileBackedSessionStore({ dataDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() }, logger);

    // Unfiltered: the project filter matches the canonical prefix, which the odd key does not carry.
    const listed = new Map(store.listSessions().map((s) => [s.key, s.sessionId]));
    expect(listed.get(CANONICAL)).toBe("canon");
    expect(listed.get(ODD)).toBe("odd");
    expect(listed.size).toBe(2);
    expect(warnings(logger)).toMatchObject([{ file, key: ODD, canonical: CANONICAL }]);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  it("T7d·T7e 한 인스턴스는 파일당 한 번만 경고하고, 새 인스턴스는 다시 한 번 경고한다", () => {
    writeFile({ [ODD]: entry("odd"), [CANONICAL]: entry("canon") });
    const logger = new InMemoryStructuredLogger();
    const store = new FileBackedSessionStore({ dataDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() }, logger);
    store.getSession(CANONICAL);
    store.listSessions();
    store.getSession("project:daily:other");
    expect(warnings(logger)).toHaveLength(1);

    const again = new FileBackedSessionStore({ dataDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() }, logger);
    again.listSessions();
    expect(warnings(logger)).toHaveLength(2);
  });
});
