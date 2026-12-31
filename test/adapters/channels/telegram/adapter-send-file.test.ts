/**
 * T-1863 — the adapter's two file sends: a live run's (`sendFileForRun`, through the renderer) and a scheduled result's
 * (`sendFileTo`, the chat and topic a session key names), plus the capability guards the assembly asks with.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { chatIdToSessionKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { hasConversationFileSender, hasRunFileSender } from "../../../../src/contracts/channels/capabilities.js";
import type { OutgoingFile } from "../../../../src/contracts/channels/file-send.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { mockApi } from "../../../helpers/telegram-grammy-mock.js";
import { makeAdapter } from "../../../helpers/telegram-adapter-harness.js";

vi.mock("grammy", async () => (await import("../../../helpers/telegram-grammy-mock.js")).grammyModule);

// The sender reads the file itself (T-2437), so the files are real.
const dir = fs.realpathSync.native(makeTempDir("sponge-adapter-send-file-"));
const photo: OutgoingFile = { path: path.join(dir, "shot.jpg"), name: "shot.jpg", kind: "photo" };
const doc: OutgoingFile = { path: path.join(dir, "a.csv"), name: "a.csv", kind: "document" };
beforeAll(() => {
  for (const file of [photo, doc]) fs.writeFileSync(file.path, file.name);
});
afterAll(() => cleanupDir(dir));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("T1863 TelegramChannelAdapter 파일 보내기", () => {
  it("T1863 C24 어댑터는 두 가드를 모두 통과하고, 메서드 없는 객체는 둘 다 통과하지 못한다", () => {
    const { adapter } = makeAdapter({ logger: new InMemoryStructuredLogger() });
    expect(hasRunFileSender(adapter)).toBe(true);
    expect(hasConversationFileSender(adapter)).toBe(true);
    const bare = { channelType: "cli" } as never;
    expect(hasRunFileSender(bare)).toBe(false);
    expect(hasConversationFileSender(bare)).toBe(false);
    expect(hasRunFileSender(undefined)).toBe(false);
  });

  it("T1863 R8 sendFileTo 는 토픽 키의 chat 과 message_thread_id 로 보낸다", async () => {
    const { adapter } = makeAdapter({ logger: new InMemoryStructuredLogger() });
    const result = await adapter.sendFileTo(chatIdToSessionKey(4242, "daily", 7), photo);
    expect(result).toEqual({ ok: true });
    expect(mockApi.sendPhoto).toHaveBeenCalledTimes(1);
    expect(mockApi.sendPhoto.mock.calls[0]![0]).toBe(4242);
    expect(mockApi.sendPhoto.mock.calls[0]![2]).toEqual({ message_thread_id: 7 });
  });

  it("T1863 R8 일반 DM 키는 message_thread_id 가 없다", async () => {
    const { adapter } = makeAdapter({ logger: new InMemoryStructuredLogger() });
    await adapter.sendFileTo(chatIdToSessionKey(4242, "daily"), doc);
    expect(mockApi.sendDocument.mock.calls[0]![0]).toBe(4242);
    expect(mockApi.sendDocument.mock.calls[0]![2]).toEqual({});
  });

  it("T1863 C26 Telegram 대화가 아닌 키는 실패 값, bot api 호출 0", async () => {
    const { adapter } = makeAdapter({ logger: new InMemoryStructuredLogger() });
    const result = await adapter.sendFileTo("project:daily:cli:main", photo);
    expect(result.ok).toBe(false);
    expect(mockApi.sendPhoto).not.toHaveBeenCalled();
    expect(mockApi.sendDocument).not.toHaveBeenCalled();
  });

  it("T1863 C25 진행 중이 아닌 run 의 sendFileForRun 은 실패 값", async () => {
    const { adapter } = makeAdapter({ logger: new InMemoryStructuredLogger() });
    const result = await adapter.sendFileForRun("no-such-run", photo);
    expect(result.ok).toBe(false);
    expect(mockApi.sendPhoto).not.toHaveBeenCalled();
  });
});
