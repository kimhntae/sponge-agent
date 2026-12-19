import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JsonlTranscriptWriter, type DebugPromptPayload } from "../../../src/platform/transcript/writer.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { transcriptFilePath } from "../../../src/platform/config/sessions/transcript-paths.js";
import { flushTranscriptWriter as flush } from "../../helpers/transcript-writer.js";

const ENTRY = { role: "user" as const, text: "hi", runId: "r1", at: "2026-01-01T00:00:00.000Z" };
const DEBUG: DebugPromptPayload = {
  runId: "r1",
  attempt: 1,
  model: "m",
  provider: "p",
  sent: { kind: "messages", system: ["s"], messages: [{ role: "user", content: "hi" }] },
  at: "2026-01-01T00:00:00.000Z",
};

describe("JsonlTranscriptWriter — liveProject (T-1231)", () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-writer-live-"));
  });
  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const stateDir = (projectId: string): string => dataLayout(dataDir).projectState(projectId).dir;
  const fileOf = (projectId: string, sessionId: string): string =>
    transcriptFilePath(sessionId, dataLayout(dataDir).projectState(projectId).transcriptsDir);
  const goneEvents = (logger: InMemoryStructuredLogger) =>
    logger.snapshot().filter((entry) => entry.event === "transcript.write.project-gone");

  it("C1 살아 있는 프로젝트의 줄은 기록되고 경고가 없다", async () => {
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: false, liveProject: () => true });
    writer.append("project:work:cli", "s1", ENTRY);
    await flush(writer);
    expect(fs.readFileSync(fileOf("work", "s1"), "utf8").trim().split("\n")).toHaveLength(1);
    expect(goneEvents(logger)).toHaveLength(0);
  });

  it("C2 살아 있지 않은 프로젝트의 줄은 버려지고 상태 폴더가 생기지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({
      dataDir,
      logger,
      debugEnabled: false,
      liveProject: (projectId) => projectId !== "gone",
    });
    expect(() => writer.append("project:gone:cli", "s1", ENTRY)).not.toThrow();
    writer.append("project:work:cli", "s2", ENTRY);
    await flush(writer);
    expect(fs.existsSync(stateDir("gone"))).toBe(false);
    expect(fs.existsSync(fileOf("work", "s2"))).toBe(true);
    const gone = goneEvents(logger);
    expect(gone).toHaveLength(1);
    expect(gone[0]?.["level"]).toBe("warn");
    expect(gone[0]?.["sessionId"]).toBe("s1");
  });

  it("C3 liveProject 를 주지 않으면 모든 프로젝트에 기록한다", async () => {
    const writer = new JsonlTranscriptWriter({ dataDir, logger: new InMemoryStructuredLogger(), debugEnabled: false });
    writer.append("project:anything:cli", "s1", ENTRY);
    await flush(writer);
    expect(fs.existsSync(fileOf("anything", "s1"))).toBe(true);
  });

  it("C4 debug_prompt 줄도 같은 판정으로 버려진다", async () => {
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: true, liveProject: () => false });
    writer.appendDebugPrompt("project:gone:cli", "s1", DEBUG);
    await flush(writer);
    expect(fs.existsSync(stateDir("gone"))).toBe(false);
    expect(goneEvents(logger)).toHaveLength(1);
  });

  it("project: 밖 키는 daily 의 판정을 따른다", async () => {
    const asked: string[] = [];
    const writer = new JsonlTranscriptWriter({
      dataDir,
      logger: new InMemoryStructuredLogger(),
      debugEnabled: false,
      liveProject: (projectId) => {
        asked.push(projectId);
        return false;
      },
    });
    writer.append("main", "s1", ENTRY);
    await flush(writer);
    expect(asked).toEqual(["daily"]);
    expect(fs.existsSync(stateDir("daily"))).toBe(false);
  });
});
