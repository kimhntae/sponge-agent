/**
 * 테스트용 인메모리 세션 스토어. 운영 구현 `src/app/agent/file-session-store.ts` 를 그대로 쓰고, 그 밑의
 * 두 파일(`sessions.json`·`conversations.json`)만 메모리 맵으로 바꾼다 — 자리·대화 규칙을 테스트용으로
 * 한 벌 더 두지 않기 위해서다(T-942). 파일 IO 없이 runtime·handlers 를 띄우려는 테스트가 쓴다(T-552).
 */
import type { SessionCompactor } from "../../src/contracts/compaction/session-compactor.js";
import type { MapFiles } from "../../src/platform/config/sessions/store.js";
import type { SessionEntry } from "../../src/contracts/sessions/session-store-file.js";
import type { ConversationItem } from "../../src/contracts/sessions/conversation-list-file.js";
import type { SeatClass } from "../../src/core/sessions/conversation-list.js";
import type { StructuredLogger } from "../../src/platform/observability/structured-logger.js";
import { FileBackedSessionStore } from "../../src/app/agent/file-session-store.js";

/** 실제 디스크에 닿지 않는 데이터 폴더 — 경로 계산에만 쓰인다. */
const MEMORY_DATA_DIR = "/nonexistent/sponge-test-memory-store";

/** `MapFiles` 를 메모리에서 — 파일 하나 = 맵 하나, 쓰기는 즉시 반영된다. */
export class InMemoryMapFiles<T> implements MapFiles<T> {
  private readonly files = new Map<string, Record<string, T>>();

  read(storePath: string): Record<string, T> {
    return this.files.get(storePath) ?? {};
  }

  async update(storePath: string, updater: (store: Record<string, T>) => Promise<void> | void): Promise<void> {
    const next = { ...(this.files.get(storePath) ?? {}) };
    await updater(next);
    this.files.set(storePath, next);
  }

  exists(storePath: string): boolean {
    return this.files.has(storePath);
  }

  async settle(): Promise<void> {}

  async settleAll(): Promise<void> {}

  forget(storePath: string): void {
    this.files.delete(storePath);
  }
}

export type InMemorySessionStoreOptions = {
  readonly classifySeat?: (seatKey: string) => SeatClass;
  readonly now?: () => number;
  readonly logger?: StructuredLogger;
};

export class InMemorySessionStore extends FileBackedSessionStore {
  readonly memorySeats: InMemoryMapFiles<SessionEntry>;
  readonly memoryConversations: InMemoryMapFiles<ConversationItem>;

  /** 파일 스토어와 같은 계약: 압축기가 없으면 `compactSession` 이 명시적으로 거절한다. */
  constructor(compactor?: () => SessionCompactor | undefined, options: InMemorySessionStoreOptions = {}) {
    const seatFiles = new InMemoryMapFiles<SessionEntry>();
    const conversationFiles = new InMemoryMapFiles<ConversationItem>();
    super(
      {
        dataDir: MEMORY_DATA_DIR,
        files: seatFiles,
        conversationFiles,
        ...(options.classifySeat ? { classifySeat: options.classifySeat } : {}),
        ...(options.now ? { now: options.now } : {}),
      },
      options.logger,
      compactor,
    );
    this.memorySeats = seatFiles;
    this.memoryConversations = conversationFiles;
  }
}
