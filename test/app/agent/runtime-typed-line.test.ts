/** T-2289 — 런타임은 "직접 친 글" 칸을 받은 대로만 사용자 줄에 적고, 메모리와 기록 파일이 같은 줄을 갖는다. */
import { describe, expect, it } from "vitest";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import type { TranscriptEntryShape } from "../../../src/contracts/runtime.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { NoopTranscriptWriter, type TranscriptWriter } from "../../../src/platform/transcript/writer.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

const KEY = "project:main:typed";

async function linesOf(typed: { typed?: true }) {
  const written: TranscriptEntryShape[] = [];
  const transcriptWriter: TranscriptWriter = new NoopTranscriptWriter();
  transcriptWriter.append = (_key, _id, entry) => void written.push(entry);
  const runtime = new SpongeAgentRuntime({
    sessionStore: new InMemorySessionStore(),
    locale: "ko",
    logger: new InMemoryStructuredLogger(),
    transcriptWriter,
  });
  const { runId } = runtime.run({
    sessionKey: KEY,
    message: "안녕",
    channel: "telegram",
    models: ["anthropic:m"],
    runAttempt: async () => ({ assistantText: "답" }),
    ...typed,
  });
  await runtime.wait(runId);
  return { memory: runtime.getSessionTranscript(normalizeStoreSessionKey(KEY)), written };
}

describe("런타임 — 직접 친 글 칸 (T-2289)", () => {
  it("R1 typed 로 들어온 글은 메모리와 파일의 사용자 줄에만 칸이 있다", async () => {
    const { memory, written } = await linesOf({ typed: true });
    for (const lines of [memory, written]) {
      expect(lines.map((line) => line.role)).toEqual(["user", "assistant"]);
      expect(lines[0]).toMatchObject({ role: "user", channel: "telegram", typed: true });
      expect(lines[1]).not.toHaveProperty("typed");
    }
    expect(written).toStrictEqual(memory);
  });

  it("R2 없이 들어온 글에는 키가 없다", async () => {
    const { memory, written } = await linesOf({});
    for (const lines of [memory, written]) expect(lines[0]).not.toHaveProperty("typed");
    expect(written).toStrictEqual(memory);
  });
});
