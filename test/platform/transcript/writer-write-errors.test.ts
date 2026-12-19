/**
 * 대화 기록 기록기의 쓰기 실패 카운터 (T-1544) — 버려진 줄만 센다.
 *
 * 쓰기 실패는 run 을 막지 않으려고 warn 한 줄로 삼켜진다. 그 수를 Gateway 가 `status` 에 올리므로, "디스크에 남지 않은 줄"만
 * 세고 회전 실패(줄은 그대로 써진다)·사라진 프로젝트 쓰기(의도된 버림)는 세지 않아야 한다.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JsonlTranscriptWriter } from "../../../src/platform/transcript/writer.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { transcriptFilePath } from "../../../src/platform/config/sessions/transcript-paths.js";
import { flushTranscriptWriter as flush } from "../../helpers/transcript-writer.js";
import { WriteFailureCount } from "../../../src/platform/observability/write-failure-count.js";

const KEY = "project:main:cli";
const at = "2026-01-01T00:00:00.000Z";
const entry = (text: string) => ({ role: "user" as const, text, runId: "r1", at });
const events = (logger: InMemoryStructuredLogger, name: string) => logger.snapshot().filter((e) => e.event === name);

describe("JsonlTranscriptWriter — 쓰기 실패 카운터 (T-1544)", () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-writer-errors-"));
  });
  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("SW-05 아무것도 쓰지 않은 기록기는 0 이다", () => {
    const writer = new JsonlTranscriptWriter({ dataDir, logger: new InMemoryStructuredLogger(), debugEnabled: false });
    expect(writer.getWriteErrorCount()).toBe(0);
  });

  it("SW-01 경로를 만들 수 없는 세션 ID 는 줄마다 1 씩 센다 — warn 도 그대로, 호출자에게 던지지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: false });
    expect(() => writer.append(KEY, "../escape", entry("a"))).not.toThrow();
    expect(() => writer.append(KEY, "../escape", entry("b"))).not.toThrow();
    await flush(writer);
    expect(writer.getWriteErrorCount()).toBe(2);
    expect(events(logger, "transcript.write.failed")).toHaveLength(2);
  });

  it("SW-02 append 가 실패한 줄만 센다 — 성공한 쓰기는 세지 않는다", async () => {
    // A regular file where the data folder should be makes mkdir fail, without touching real ACLs.
    const notADir = path.join(dataDir, "not-a-directory");
    fs.writeFileSync(notADir, "x");
    const logger = new InMemoryStructuredLogger();
    const broken = new JsonlTranscriptWriter({ dataDir: path.join(notADir, "nested"), logger, debugEnabled: false });
    broken.append(KEY, "s1", entry("lost"));
    await flush(broken);
    expect(broken.getWriteErrorCount()).toBe(1);
    expect(events(logger, "transcript.write.failed")).toHaveLength(1);

    const healthy = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: false });
    healthy.append(KEY, "s1", entry("kept"));
    await flush(healthy);
    expect(healthy.getWriteErrorCount()).toBe(0);
  });

  it("SW-03 회전이 실패해도 줄이 써지면 세지 않는다 — rotate.failed warn 은 나온다", async () => {
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: false, maxBytes: 10 });
    const file = transcriptFilePath("s1", dataLayout(dataDir).projectState("main").transcriptsDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "x".repeat(20));
    // The `.1` slot is a non-empty folder, so moving the main file there (rotation deletes nothing since T-1541) throws.
    fs.mkdirSync(`${file}.1`);
    fs.writeFileSync(path.join(`${file}.1`, "keep"), "x");
    writer.append(KEY, "s1", entry("after"));
    await flush(writer);
    expect(events(logger, "transcript.rotate.failed")).toHaveLength(1);
    expect(fs.readFileSync(file, "utf8")).toContain("after");
    expect(fs.readFileSync(path.join(`${file}.1`, "keep"), "utf8")).toBe("x");
    expect(writer.getWriteErrorCount()).toBe(0);
  });

  it("SW-04 사라진 프로젝트로의 줄은 버리지만 세지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: false, liveProject: () => false });
    writer.append("project:gone:cli", "s1", entry("x"));
    await flush(writer);
    expect(events(logger, "transcript.write.project-gone")).toHaveLength(1);
    expect(writer.getWriteErrorCount()).toBe(0);
  });
});

describe("JsonlTranscriptWriter — 건넨 쓰기 실패 수 (T-1824)", () => {
  it("SN-S1 건넨 WriteFailureCount 에 세고 getWriteErrorCount 가 같은 값이다", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-writer-sn-"));
    try {
      const failures = new WriteFailureCount();
      const writer = new JsonlTranscriptWriter({
        dataDir,
        logger: new InMemoryStructuredLogger(),
        debugEnabled: false,
        writeFailures: failures,
      });
      writer.append(KEY, "../escape", entry("a"));
      await flush(writer);
      expect(failures.count()).toBe(1);
      expect(writer.getWriteErrorCount()).toBe(1);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
