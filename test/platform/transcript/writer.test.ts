import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  JsonlTranscriptWriter,
  NoopTranscriptWriter,
  TRANSCRIPT_LINES,
  type TranscriptWriter,
  type DebugPromptPayload,
} from "../../../src/platform/transcript/writer.js";
import { parseTranscriptEntry } from "../../../src/contracts/sessions/transcript-entry.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { IGNORE_LINE, jsonLineFormat } from "../../../src/platform/fs/json-lines.js";
import { projectIdOfSessionKey } from "../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { getDefaultDataDir } from "../../../src/platform/config/default-paths.js";
import { transcriptFilePath } from "../../../src/platform/config/sessions/transcript-paths.js";
import type { TranscriptEntry } from "../../../src/app/agent/run-store.js";
import { flushTranscriptWriter as flush } from "../../helpers/transcript-writer.js";
import { failFsCalls } from "../../helpers/fs-failure.js";
import { CredentialMonitor } from "../../../src/app/security/credential-monitor.js";

function makeTmpSessionsDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sponge-transcript-writer-test-"));
}

function readLines(filePath: string): unknown[] {
  const raw = fs.readFileSync(filePath, "utf8");
  return raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

/** 테스트가 쓰는 세션 키와, 그 키의 대화 기록이 쌓이는 폴더(데이터 폴더 기준). */
const KEY = "project:main:cli";
const transcriptsDirOf = (dataDir: string): string => dataLayout(dataDir).projectState("main").transcriptsDir;

const debugPayload: DebugPromptPayload = {
  runId: "run-1",
  attempt: 1,
  model: "test-model",
  provider: "test-provider",
  sent: {
    kind: "messages",
    system: ["stable part", "variable part"],
    messages: [{ role: "user", content: "hello" }],
  },
  at: new Date().toISOString(),
};

describe("JsonlTranscriptWriter — file permissions", () => {
  it("U-1: 신규 생성된 파일의 mode가 0o600이다", async () => {
    const sessionsDir = makeTmpSessionsDir();
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({ dataDir: sessionsDir, logger, debugEnabled: false });

    writer.append(KEY, "perm-1", { role: "user", text: "hi", runId: "r1", at: "2026-01-01T00:00:00.000Z" });
    await flush(writer);

    const filePath = transcriptFilePath("perm-1", transcriptsDirOf(sessionsDir));
    expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
  });

  it("U-2: rotation으로 재생성된 본체 파일도 mode가 0o600이다", async () => {
    const sessionsDir = makeTmpSessionsDir();
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({
      dataDir: sessionsDir,
      logger,
      debugEnabled: false,
      maxBytes: 200,
    });

    const filePath = transcriptFilePath("perm-rot", transcriptsDirOf(sessionsDir));
    for (let i = 0; i < 12; i++) {
      writer.append(KEY, "perm-rot", {
        role: "user",
        text: `message ${i} ${"x".repeat(40)}`,
        runId: "r1",
        at: "2026-01-01T00:00:00.000Z",
      });
    }
    await flush(writer);

    expect(fs.existsSync(`${filePath}.1`)).toBe(true);
    expect(fs.statSync(`${filePath}.1`).mode & 0o777).toBe(0o600);
    expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
  });
});

describe("JsonlTranscriptWriter — append (CP-1)", () => {
  it("구조화 엔트리가 순서대로 유효한 JSONL로 기록된다", async () => {
    const sessionsDir = makeTmpSessionsDir();
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({ dataDir: sessionsDir, logger, debugEnabled: false });

    const entries: TranscriptEntry[] = [
      { role: "user", text: "hi", runId: "r1", at: "2026-01-01T00:00:00.000Z" },
      { role: "assistant", text: "hello", runId: "r1", at: "2026-01-01T00:00:01.000Z" },
      { role: "tool", toolName: "bash", input: { cmd: "ls" }, result: "ok", runId: "r1", at: "2026-01-01T00:00:02.000Z" },
    ];
    for (const entry of entries) writer.append(KEY, "session-1", entry);
    await flush(writer);

    const filePath = transcriptFilePath("session-1", transcriptsDirOf(sessionsDir));
    const lines = readLines(filePath) as TranscriptEntry[];
    expect(lines).toHaveLength(3);
    expect(lines[0]?.role).toBe("user");
    expect(lines[1]?.role).toBe("assistant");
    expect(lines[2]?.role).toBe("tool");
  });
});

describe("JsonlTranscriptWriter — appendDebugPrompt off (CP-4)", () => {
  it("debugEnabled=false면 아무 파일도 생기지 않는다", async () => {
    const sessionsDir = makeTmpSessionsDir();
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({ dataDir: sessionsDir, logger, debugEnabled: false });

    writer.appendDebugPrompt(KEY, "session-1", debugPayload);
    await flush(writer);

    const filePath = transcriptFilePath("session-1", transcriptsDirOf(sessionsDir));
    expect(fs.existsSync(filePath)).toBe(false);
  });
});

describe("JsonlTranscriptWriter — appendDebugPrompt on (CP-5)", () => {
  it("credentialScanner 통과 시 debug_prompt 라인이 기록된다", async () => {
    const sessionsDir = makeTmpSessionsDir();
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({
      dataDir: sessionsDir,
      logger,
      debugEnabled: true,
      credentialScanner: { scan: () => {} },
    });

    writer.appendDebugPrompt(KEY, "session-1", debugPayload);
    await flush(writer);

    const filePath = transcriptFilePath("session-1", transcriptsDirOf(sessionsDir));
    const lines = readLines(filePath) as Array<{ type: string; runId: string }>;
    expect(lines).toHaveLength(1);
    expect(lines[0]?.type).toBe("debug_prompt");
    expect(lines[0]?.runId).toBe("run-1");
  });

  it("T-1150: 줄은 프로바이더가 보낸 sent 를 싣고 옛 message·transcript 키는 없다", async () => {
    const sessionsDir = makeTmpSessionsDir();
    const writer = new JsonlTranscriptWriter({
      dataDir: sessionsDir,
      logger: new InMemoryStructuredLogger(),
      debugEnabled: true,
      credentialScanner: { scan: () => {} },
    });

    writer.appendDebugPrompt(KEY, "session-1", debugPayload);
    await flush(writer);

    const [line] = readLines(transcriptFilePath("session-1", transcriptsDirOf(sessionsDir))) as Array<Record<string, unknown>>;
    expect(Object.keys(line ?? {}).sort()).toEqual(["at", "attempt", "model", "provider", "runId", "sent", "type"]);
    expect(line?.sent).toEqual(debugPayload.sent);
  });

  it("T-1150: sent 안(system·prompt)에 자격 증명이 있으면 줄을 통째로 버린다", async () => {
    const sessionsDir = makeTmpSessionsDir();
    const logger = new InMemoryStructuredLogger();
    const SECRET = "sk-ant-THIS-IS-A-SECRET";
    const writer = new JsonlTranscriptWriter({
      dataDir: sessionsDir,
      logger,
      debugEnabled: true,
      credentialScanner: {
        scan: (text: string) => {
          if (text.includes(SECRET)) throw new Error("credential detected");
        },
      },
    });

    writer.appendDebugPrompt(KEY, "session-1", { ...debugPayload, sent: { kind: "messages", system: [`key ${SECRET}`], messages: [] } });
    writer.appendDebugPrompt(KEY, "session-1", { ...debugPayload, sent: { kind: "prompt", systemPrompt: undefined, prompt: `Human: ${SECRET}` } });
    await flush(writer);

    expect(fs.existsSync(transcriptFilePath("session-1", transcriptsDirOf(sessionsDir)))).toBe(false);
    expect(logger.snapshot().filter((e) => e.event === "transcript.debug.credential_detected")).toHaveLength(2);
  });

  it("credentialScanner가 탐지하면 이 엔트리만 스킵되고 run은 영향받지 않는다", async () => {
    const sessionsDir = makeTmpSessionsDir();
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({
      dataDir: sessionsDir,
      logger,
      debugEnabled: true,
      credentialScanner: {
        scan: () => {
          throw new Error("credential detected");
        },
      },
    });

    expect(() => writer.appendDebugPrompt(KEY, "session-1", debugPayload)).not.toThrow();
    await flush(writer);

    const filePath = transcriptFilePath("session-1", transcriptsDirOf(sessionsDir));
    expect(fs.existsSync(filePath)).toBe(false);
    const warnings = logger.snapshot().filter((e) => e.event === "transcript.debug.credential_detected");
    expect(warnings).toHaveLength(1);
  });
});

describe("JsonlTranscriptWriter — 쓰기 실패 (CP-6)", () => {
  it("파일 쓰기가 실패해도 throw하지 않고 warn만 남긴다", async () => {
    // A regular file used as "sessionsDir" makes mkdir(dirname, {recursive:true}) fail —
    // simulates a permission/filesystem failure without touching real ACLs.
    const parent = makeTmpSessionsDir();
    const notADir = path.join(parent, "not-a-directory");
    fs.writeFileSync(notADir, "x");
    const sessionsDir = path.join(notADir, "nested");
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({ dataDir: sessionsDir, logger, debugEnabled: false });

    expect(() =>
      writer.append(KEY, "session-1", { role: "user", text: "hi", runId: "r1" }),
    ).not.toThrow();
    await flush(writer);

    const warnings = logger.snapshot().filter((e) => e.event === "transcript.write.failed");
    expect(warnings).toHaveLength(1);
  });
});

describe("NoopTranscriptWriter", () => {
  it("append/appendDebugPrompt은 아무 동작도 하지 않고 throw하지 않는다", () => {
    const writer: TranscriptWriter = new NoopTranscriptWriter();
    expect(() => writer.append(KEY, "s1", { role: "user", text: "hi", runId: "r1" })).not.toThrow();
    expect(() => writer.appendDebugPrompt(KEY, "s1", debugPayload)).not.toThrow();
  });

  it("resolvePath는 JsonlTranscriptWriter와 동일한 경로 계산 규칙을 따른다", () => {
    const writer = new NoopTranscriptWriter();
    expect(writer.resolvePath(KEY, "session-1")).toBe(
      transcriptFilePath("session-1", transcriptsDirOf(getDefaultDataDir())),
    );
  });
});

// ---------------------------------------------------------------------------
// Rotation (D4) — 압축이 더 이상 jsonl 줄을 지우지 않으므로 크기 상한이
// 파일 증가를 제어하는 유일한 장치가 됐다.
// ---------------------------------------------------------------------------

describe("JsonlTranscriptWriter — rotation (D4)", () => {
  it("TC-2.5: 크기 임계를 넘으면 .1로 밀리고 본체는 새로 시작한다", async () => {
    const sessionsDir = makeTmpSessionsDir();
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({
      dataDir: sessionsDir,
      logger,
      debugEnabled: false,
      maxBytes: 200,
    });

    const filePath = transcriptFilePath("rot-1", transcriptsDirOf(sessionsDir));
    for (let i = 0; i < 12; i++) {
      writer.append(KEY, "rot-1", {
        role: "user",
        text: `message ${i} ${"x".repeat(40)}`,
        runId: "r1",
        at: "2026-01-01T00:00:00.000Z",
      });
    }
    await flush(writer);

    expect(fs.existsSync(`${filePath}.1`)).toBe(true);
    // 본체는 rotation 이후 줄만 갖는다 — 전량이 한 파일에 쌓이지 않는다
    expect(readLines(filePath).length).toBeLessThan(12);
    // rotation 사실이 관측 가능해야 한다 (조용히 넘어가지 않음)
    expect(logger.snapshot().some((e) => e.event === "transcript.rotated")).toBe(true);
  });

  it("TC-2.5b: 임계 미달이면 rotation하지 않는다", async () => {
    const sessionsDir = makeTmpSessionsDir();
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({
      dataDir: sessionsDir,
      logger,
      debugEnabled: false,
      maxBytes: 10 * 1024 * 1024,
    });

    const filePath = transcriptFilePath("rot-2", transcriptsDirOf(sessionsDir));
    for (let i = 0; i < 5; i++) {
      writer.append(KEY, "rot-2", { role: "user", text: `m${i}`, runId: "r1", at: "2026-01-01T00:00:00.000Z" });
    }
    await flush(writer);

    expect(fs.existsSync(`${filePath}.1`)).toBe(false);
    expect(readLines(filePath)).toHaveLength(5);
  });

  it("TC-2.8: 세션마다 파일이 독립적으로 rotation된다", async () => {
    const sessionsDir = makeTmpSessionsDir();
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({
      dataDir: sessionsDir,
      logger,
      debugEnabled: false,
      maxBytes: 200,
    });

    // busy 세션만 임계를 넘긴다
    for (let i = 0; i < 12; i++) {
      writer.append(KEY, "busy", {
        role: "user",
        text: `m${i} ${"x".repeat(40)}`,
        runId: "r1",
        at: "2026-01-01T00:00:00.000Z",
      });
    }
    writer.append(KEY, "quiet", { role: "user", text: "hi", runId: "r1", at: "2026-01-01T00:00:00.000Z" });
    await flush(writer);

    const busyPath = transcriptFilePath("busy", transcriptsDirOf(sessionsDir));
    const quietPath = transcriptFilePath("quiet", transcriptsDirOf(sessionsDir));
    expect(fs.existsSync(`${busyPath}.1`)).toBe(true);
    expect(fs.existsSync(`${quietPath}.1`)).toBe(false);
    expect(readLines(quietPath)).toHaveLength(1);
  });
});

describe("JsonlTranscriptWriter — 프로젝트별 위치 (WM-02)", () => {
  const at = "2026-01-01T00:00:00.000Z";
  const dirOf = (dataDir: string, project: string): string => dataLayout(dataDir).projectState(project).transcriptsDir;

  it("K4-1 세션 키의 프로젝트 폴더에 쓴다 — 다른 프로젝트 폴더와 데이터 폴더 바로 아래에는 쓰지 않는다", async () => {
    const dataDir = makeTmpSessionsDir();
    const writer = new JsonlTranscriptWriter({ dataDir, logger: new InMemoryStructuredLogger(), debugEnabled: false });
    writer.append("project:p1:cli", "s-1", { role: "user", text: "p1", runId: "r", at });
    writer.append("project:p2:cli", "s-2", { role: "user", text: "p2", runId: "r", at });
    await flush(writer);

    expect(fs.readdirSync(dirOf(dataDir, "p1"))).toEqual(["s-1.jsonl"]);
    expect(fs.readdirSync(dirOf(dataDir, "p2"))).toEqual(["s-2.jsonl"]);
    expect(fs.readdirSync(dataDir).filter((f) => f.endsWith(".jsonl"))).toEqual([]);
  });

  it("K4-2 같은 세션 키에서 세션 ID가 바뀌면(/clear) 새 파일이 같은 프로젝트 아래 생기고 옛 파일은 남는다", async () => {
    const dataDir = makeTmpSessionsDir();
    const writer = new JsonlTranscriptWriter({ dataDir, logger: new InMemoryStructuredLogger(), debugEnabled: false });
    writer.append("project:p1:cli", "old", { role: "user", text: "a", runId: "r", at });
    writer.append("project:p1:cli", "new", { role: "user", text: "b", runId: "r", at });
    await flush(writer);
    expect(fs.readdirSync(dirOf(dataDir, "p1")).sort()).toEqual(["new.jsonl", "old.jsonl"]);
  });

  it("K4-3 서로 다른 프로젝트의 같은 세션 ID는 서로 덮어쓰지 않는다", async () => {
    const dataDir = makeTmpSessionsDir();
    const writer = new JsonlTranscriptWriter({ dataDir, logger: new InMemoryStructuredLogger(), debugEnabled: false });
    writer.append("project:p1:cli", "same", { role: "user", text: "from-p1", runId: "r", at });
    writer.append("project:p2:cli", "same", { role: "user", text: "from-p2", runId: "r", at });
    await flush(writer);
    expect(readLines(path.join(dirOf(dataDir, "p1"), "same.jsonl"))).toHaveLength(1);
    expect(fs.readFileSync(path.join(dirOf(dataDir, "p1"), "same.jsonl"), "utf8")).toContain("from-p1");
    expect(fs.readFileSync(path.join(dirOf(dataDir, "p2"), "same.jsonl"), "utf8")).toContain("from-p2");
  });

  it("K4-4 프로젝트를 알 수 없는 세션 키는 기본 프로젝트 폴더로 간다", async () => {
    const dataDir = makeTmpSessionsDir();
    const writer = new JsonlTranscriptWriter({ dataDir, logger: new InMemoryStructuredLogger(), debugEnabled: false });
    writer.append("legacy-key", "s-x", { role: "user", text: "x", runId: "r", at });
    await flush(writer);
    const fallback = dirOf(dataDir, projectIdOfSessionKey("legacy-key"));
    expect(writer.resolvePath("legacy-key", "s-x")).toBe(path.join(fallback, "s-x.jsonl"));
    expect(fs.existsSync(path.join(fallback, "s-x.jsonl"))).toBe(true);
  });

  it("K4-5 세션 ID에 경로 구분자가 있으면 쓰지 않고 경고를 남긴다 — sessions/ 밖으로 나가지 않는다", async () => {
    const dataDir = makeTmpSessionsDir();
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: false });
    expect(() => writer.append("project:p1:cli", "../../escape", { role: "user", text: "x", runId: "r", at })).not.toThrow();
    await flush(writer);
    expect(logger.snapshot().some((e) => e.event === "transcript.write.failed")).toBe(true);
    expect(fs.readdirSync(dataDir)).toEqual([]);
  });
});

describe("JsonlTranscriptWriter — settle (대기 중인 줄 기다리기)", () => {
  it("TW-1 기다리지 않고 쓴 줄이 돌아온 시점에 파일에 있다", async () => {
    const dataDir = makeTmpSessionsDir();
    const writer = new JsonlTranscriptWriter({ dataDir, logger: new InMemoryStructuredLogger(), debugEnabled: false });
    writer.append(KEY, "settle-1", { role: "user", text: "first", runId: "r1", at: "2026-01-01T00:00:00.000Z" });
    writer.append(KEY, "settle-1", { role: "assistant", text: "second", runId: "r1", at: "2026-01-01T00:00:01.000Z" });
    const filePath = transcriptFilePath("settle-1", transcriptsDirOf(dataDir));
    expect(fs.existsSync(filePath)).toBe(false);

    await writer.settle();

    expect(readLines(filePath).map((line) => (line as { text: string }).text)).toEqual(["first", "second"]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("TW-2 쓴 것이 없는 기록기는 바로 끝난다", async () => {
    const dataDir = makeTmpSessionsDir();
    const writer = new JsonlTranscriptWriter({ dataDir, logger: new InMemoryStructuredLogger(), debugEnabled: false });
    await expect(writer.settle()).resolves.toBeUndefined();
    expect(fs.readdirSync(dataDir)).toEqual([]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});

describe("JsonlTranscriptWriter.load — 재시작 뒤 기록 재적재 (T-129)", () => {
  const AT = "2026-10-19T00:00:00.000Z";
  const sample: TranscriptEntry[] = [
    { role: "user", text: "안녕", runId: "r1", at: AT },
    { role: "tool", toolName: "read", input: { path: "a.txt" }, result: "내용", runId: "r1", model: "m", at: AT },
    { role: "assistant", text: "응", runId: "r1", model: "m", at: AT },
  ];

  function setup(): { dataDir: string; logger: InMemoryStructuredLogger; writer: JsonlTranscriptWriter; file: string } {
    const dataDir = makeTmpSessionsDir();
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: true });
    return { dataDir, logger, writer, file: transcriptFilePath("s1", transcriptsDirOf(dataDir)) };
  }
  const loadEvents = (logger: InMemoryStructuredLogger) =>
    logger.snapshot().filter((entry) => entry.event.startsWith("transcript.load."));
  const writeRaw = (file: string, lines: string[]): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines.join("\n"));
  };

  it("W-1: 파일이 없으면 [] 이고 warn·파일·폴더를 만들지 않는다", () => {
    const { logger, writer, file } = setup();
    expect(writer.load(KEY, "s1").entries).toEqual([]);
    expect(loadEvents(logger)).toEqual([]);
    expect(fs.existsSync(path.dirname(file))).toBe(false);
  });

  it("W-2·O-3: append 한 user·tool·assistant 줄이 순서대로 왕복하고 load 이벤트가 없다", async () => {
    const { logger, writer } = setup();
    for (const entry of sample) writer.append(KEY, "s1", entry);
    await flush(writer);
    expect(writer.load(KEY, "s1").entries).toEqual(sample);
    expect(loadEvents(logger)).toEqual([]);
  });

  it("W-3·O-1: 깨진 JSON 줄은 건너뛰고 skipped warn 을 한 번(건수 2) 남긴다", () => {
    const { logger, writer, file } = setup();
    writeRaw(file, [JSON.stringify(sample[0]), "{broken", JSON.stringify(sample[2]), "not json"]);
    expect(writer.load(KEY, "s1").entries).toEqual([sample[0], sample[2]]);
    const events = loadEvents(logger);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ level: "warn", event: "transcript.load.bad_lines", skipped: 2 });
  });

  it("W-4: 스키마 불일치 줄도 같은 warn 에 합산된다", () => {
    const { logger, writer, file } = setup();
    writeRaw(file, ["{broken", JSON.stringify({ role: "system", text: "x", runId: "r" }), JSON.stringify(sample[0])]);
    expect(writer.load(KEY, "s1").entries).toEqual([sample[0]]);
    const events = loadEvents(logger);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: "transcript.load.bad_lines", skipped: 2 });
  });

  it("W-5: debug_prompt 줄은 조용히 건너뛴다", async () => {
    const { logger, writer } = setup();
    writer.append(KEY, "s1", sample[0]!);
    writer.appendDebugPrompt(KEY, "s1", debugPayload);
    writer.append(KEY, "s1", sample[2]!);
    await flush(writer);
    expect(writer.load(KEY, "s1").entries).toEqual([sample[0], sample[2]]);
    expect(loadEvents(logger)).toEqual([]);
  });

  it("T-1150: 옛 모양(message·transcript)과 새 모양(sent) debug_prompt 줄이 섞여도 대화 기록만 읽힌다", () => {
    const { logger, writer, file } = setup();
    writeRaw(file, [
      JSON.stringify(sample[0]),
      JSON.stringify({ type: "debug_prompt", runId: "r", attempt: 1, model: "m", provider: "p", message: "hi", transcript: [], at: "x" }),
      JSON.stringify({ type: "debug_prompt", ...debugPayload }),
      JSON.stringify(sample[2]),
    ]);
    expect(writer.load(KEY, "s1").entries).toEqual([sample[0], sample[2]]);
    expect(loadEvents(logger)).toEqual([]);
  });

  it("W-6: 빈 파일·끝 줄바꿈·빈 줄은 warn 없이 처리된다", () => {
    const { logger, writer, file } = setup();
    writeRaw(file, [""]);
    expect(writer.load(KEY, "s1").entries).toEqual([]);
    writeRaw(file, [JSON.stringify(sample[0]), "", "   ", JSON.stringify(sample[2]), ""]);
    expect(writer.load(KEY, "s1").entries).toEqual([sample[0], sample[2]]);
    expect(loadEvents(logger)).toEqual([]);
  });

  it("W-7: 회전 백업 .1 은 읽지 않고 현재 파일만 읽는다", () => {
    const { writer, file } = setup();
    writeRaw(`${file}.1`, [JSON.stringify(sample[0])]);
    writeRaw(file, [JSON.stringify(sample[2])]);
    expect(writer.load(KEY, "s1").entries).toEqual([sample[2]]);
  });

  it("W-8·O-2: 읽기 오류는 throw 없이 [] 와 failed warn 한 번", () => {
    const { logger, writer, file } = setup();
    fs.mkdirSync(file, { recursive: true });
    expect(writer.load(KEY, "s1").entries).toEqual([]);
    const events = loadEvents(logger);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ level: "warn", event: "transcript.load.failed", sessionId: "s1" });
  });

  it("W-9: NoopTranscriptWriter.load 는 [] 다", () => {
    expect(new NoopTranscriptWriter().load().entries).toEqual([]);
  });

  it("W-10: PM-10 다른 프로젝트의 같은 sessionId 기록은 읽히지 않는다", async () => {
    const { writer } = setup();
    writer.append("project:other:cli", "s1", sample[0]!);
    await flush(writer);
    expect(writer.load(KEY, "s1").entries).toEqual([]);
    expect(writer.load("project:other:cli", "s1").entries).toEqual([sample[0]]);
  });

  describe("줄 판 (T-1737)", () => {
    const newerLine = JSON.stringify({ v: 2, role: "user", text: "미래", runId: "r9", at: AT });

    it("T-1737 W1 더 새 줄은 기록에서 빠지고 대화는 이어진다", async () => {
      const { writer, file } = setup();
      // A trailing empty line ends the file with a newline, so the append starts a line of its own.
      writeRaw(file, [JSON.stringify(sample[0]), newerLine, JSON.stringify(sample[2]), ""]);
      expect(writer.load(KEY, "s1").entries).toEqual([sample[0], sample[2]]);
      writer.append(KEY, "s1", sample[1]!);
      await flush(writer);
      expect(writer.load(KEY, "s1").entries).toEqual([sample[0], sample[2], sample[1]]);
    });

    it("T-1737 W2 더 새 줄은 newer_lines 로 알리고 bad_lines 에 섞지 않는다", () => {
      const { logger, writer, file } = setup();
      writeRaw(file, [JSON.stringify(sample[0]), newerLine]);
      writer.load(KEY, "s1");
      expect(loadEvents(logger)).toEqual([
        expect.objectContaining({ level: "warn", event: "transcript.load.newer_lines", sessionId: "s1", count: 1 }),
      ]);
    });

    it("T-1737 W3 깨진 줄과 더 새 줄은 따로 센다", () => {
      const { logger, writer, file } = setup();
      writeRaw(file, [JSON.stringify(sample[0]), "{torn", newerLine]);
      writer.load(KEY, "s1");
      const events = loadEvents(logger);
      expect(events.find((e) => e.event === "transcript.load.bad_lines")).toMatchObject({ skipped: 1 });
      expect(events.find((e) => e.event === "transcript.load.newer_lines")).toMatchObject({ count: 1 });
      expect(events).toHaveLength(2);
    });

    it("T-1737 W5 v 없는 지금 파일은 그대로 읽고 고쳐 쓰지 않는다", () => {
      const { logger, writer, file } = setup();
      writeRaw(file, sample.map((entry) => JSON.stringify(entry)));
      const before = fs.readFileSync(file, "utf8");
      expect(writer.load(KEY, "s1").entries).toEqual(sample);
      expect(loadEvents(logger)).toEqual([]);
      expect(fs.readFileSync(file, "utf8")).toBe(before);
    });

    it("T-1737 W-all loadAll 도 더 새 줄을 빼고 newer_lines 로 알린다", async () => {
      const { logger, writer, file } = setup();
      writeRaw(file, [JSON.stringify(sample[0]), newerLine]);
      expect(await writer.loadAll(KEY, "s1")).toEqual([sample[0]]);
      expect(loadEvents(logger).map((e) => e.event)).toEqual(["transcript.load.newer_lines"]);
    });
  });

  describe("읽기 결과의 더 새 줄 수 (T-1752)", () => {
    const newerLine = JSON.stringify({ v: 2, role: "user", text: "미래", runId: "r9", at: AT });

    it("T-1752 NL-1 load 는 남긴 기록과 건너뛴 더 새 줄 수를 함께 돌려주고 로그 경고도 그대로 낸다", () => {
      const { logger, writer, file } = setup();
      writeRaw(file, [JSON.stringify(sample[0]), newerLine, JSON.stringify(sample[2])]);
      expect(writer.load(KEY, "s1")).toEqual({ entries: [sample[0], sample[2]], newerLines: 1 });
      expect(loadEvents(logger)).toEqual([
        expect.objectContaining({ level: "warn", event: "transcript.load.newer_lines", sessionId: "s1", count: 1 }),
      ]);
    });

    it("T-1752 NL-2 깨진 줄만 있으면 newerLines 는 0 이고 bad_lines 만 난다", () => {
      const { logger, writer, file } = setup();
      writeRaw(file, [JSON.stringify(sample[0]), "{torn"]);
      expect(writer.load(KEY, "s1")).toEqual({ entries: [sample[0]], newerLines: 0 });
      expect(loadEvents(logger).map((e) => e.event)).toEqual(["transcript.load.bad_lines"]);
    });

    it("T-1752 NL-5 파일이 없거나 Noop 이면 { entries: [], newerLines: 0 }", () => {
      const { writer } = setup();
      expect(writer.load(KEY, "s1")).toEqual({ entries: [], newerLines: 0 });
      expect(new NoopTranscriptWriter().load()).toEqual({ entries: [], newerLines: 0 });
    });

    it("T-1752 NL-6 loadAll 의 반환 모양은 그대로 — 기록 배열만", async () => {
      const { writer, file } = setup();
      writeRaw(file, [JSON.stringify(sample[0]), newerLine]);
      expect(await writer.loadAll(KEY, "s1")).toEqual([sample[0]]);
    });
  });
});

describe("JsonlTranscriptWriter.loadAll — 백업까지 포함한 대화 전체 (T-1152)", () => {
  const textOf = (i: number): string => `message ${i} ${"x".repeat(40)}`;
  const userLine = (i: number): TranscriptEntry => ({ role: "user", text: textOf(i), runId: "r1", at: "2026-01-01T00:00:00.000Z" });

  it("W1 백업이 없으면 본체 줄만, 자르지 않은 원본으로 돌려준다", async () => {
    const dataDir = makeTmpSessionsDir();
    const writer = new JsonlTranscriptWriter({ dataDir, logger: new InMemoryStructuredLogger(), debugEnabled: false });
    writer.append(KEY, "all-1", userLine(0));
    writer.append(KEY, "all-1", { role: "tool", toolName: "bash", input: { c: 1 }, result: "r".repeat(5000), runId: "r1" });
    await flush(writer);
    const entries = await writer.loadAll(KEY, "all-1");
    expect(entries).toHaveLength(2);
    expect(entries[1]).toMatchObject({ role: "tool", result: "r".repeat(5000) });
  });

  it("W2 회전 뒤에도 쓴 순서 그대로 — 가장 오래된 백업부터", async () => {
    const dataDir = makeTmpSessionsDir();
    const writer = new JsonlTranscriptWriter({
      dataDir,
      logger: new InMemoryStructuredLogger(),
      debugEnabled: false,
      maxBytes: 200,
    });
    for (let i = 0; i < 8; i++) writer.append(KEY, "all-2", userLine(i));
    await flush(writer);
    const filePath = transcriptFilePath("all-2", transcriptsDirOf(dataDir));
    expect(fs.existsSync(`${filePath}.2`)).toBe(true);
    const entries = await writer.loadAll(KEY, "all-2");
    expect(entries.map((e) => (e.role === "user" ? e.text : e.role))).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map(textOf));
  });

  it("W3 debug_prompt 줄은 빠진다", async () => {
    const dataDir = makeTmpSessionsDir();
    const writer = new JsonlTranscriptWriter({ dataDir, logger: new InMemoryStructuredLogger(), debugEnabled: true });
    writer.append(KEY, "all-3", userLine(0));
    writer.appendDebugPrompt(KEY, "all-3", debugPayload);
    writer.append(KEY, "all-3", userLine(1));
    await flush(writer);
    expect(readLines(transcriptFilePath("all-3", transcriptsDirOf(dataDir)))).toHaveLength(3);
    const entries = await writer.loadAll(KEY, "all-3");
    expect(entries).toEqual([userLine(0), userLine(1)]);
  });

  it("W4 파일이 없으면 빈 목록 — throw 없음", async () => {
    const writer = new JsonlTranscriptWriter({ dataDir: makeTmpSessionsDir(), logger: new InMemoryStructuredLogger(), debugEnabled: false });
    await expect(writer.loadAll(KEY, "none")).resolves.toEqual([]);
  });

  it("W5 깨진 줄은 건너뛰고 warn 한 번", async () => {
    const dataDir = makeTmpSessionsDir();
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: false });
    writer.append(KEY, "all-5", userLine(0));
    await flush(writer);
    fs.appendFileSync(transcriptFilePath("all-5", transcriptsDirOf(dataDir)), "{torn\n");
    const entries = await writer.loadAll(KEY, "all-5");
    expect(entries).toEqual([userLine(0)]);
    expect(logger.snapshot().filter((e) => e.event === "transcript.load.bad_lines")).toHaveLength(1);
  });

  it("W5b 본체와 백업의 깨진 줄은 합쳐 bad_lines 한 번(skipped 2), 옛 이름 transcript.load.skipped 는 없다 (T-1546)", async () => {
    const dataDir = makeTmpSessionsDir();
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: false });
    writer.append(KEY, "all-5b", userLine(0));
    await flush(writer);
    const main = transcriptFilePath("all-5b", transcriptsDirOf(dataDir));
    fs.writeFileSync(`${main}.1`, `{torn-backup\n${JSON.stringify(userLine(1))}\n`);
    fs.appendFileSync(main, "{torn\n");
    expect(await writer.loadAll(KEY, "all-5b")).toEqual([userLine(1), userLine(0)]);
    const warns = logger.snapshot().filter((e) => e.event === "transcript.load.bad_lines");
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ level: "warn", sessionId: "all-5b", skipped: 2 });
    expect(logger.snapshot().map((e) => e.event)).not.toContain("transcript.load.skipped");
  });

  it("W6 다른 sessionId 의 내용은 섞이지 않는다", async () => {
    const dataDir = makeTmpSessionsDir();
    const writer = new JsonlTranscriptWriter({ dataDir, logger: new InMemoryStructuredLogger(), debugEnabled: false });
    writer.append(KEY, "all-6a", userLine(0));
    writer.append(KEY, "all-6b", userLine(1));
    await flush(writer);
    expect(await writer.loadAll(KEY, "all-6a")).toEqual([userLine(0)]);
  });
});

describe("JsonlTranscriptWriter — 도구 줄 callNo 칸 (T-1225)", () => {
  const oldTool: TranscriptEntry = { role: "tool", toolName: "read", input: { path: "a" }, result: "old", runId: "r-old", at: "2026-01-01T00:00:00.000Z" };
  const newTool: TranscriptEntry = { role: "tool", toolName: "read", input: { path: "b" }, result: "new", runId: "r-new", callNo: 2, at: "2026-01-01T00:00:01.000Z" };

  it("W-CN 옛 줄(callNo 없음)과 새 줄이 섞인 파일을 load·loadAll 하면 두 줄이 순서대로 돌아오고 건너뛴 줄이 없다", async () => {
    const dataDir = makeTmpSessionsDir();
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: false });
    writer.append(KEY, "cn-1", oldTool);
    writer.append(KEY, "cn-1", newTool);
    await flush(writer);
    expect(writer.load(KEY, "cn-1").entries).toEqual([oldTool, newTool]);
    expect(await writer.loadAll(KEY, "cn-1")).toEqual([oldTool, newTool]);
    expect(logger.snapshot().map((e) => e.event)).not.toContain("transcript.load.bad_lines");
  });
});

describe("JsonlTranscriptWriter — 백업을 버리지 않는 회전과 시드까지 거슬러 읽기 (T-1541)", () => {
  const AT = "2026-11-26T00:00:00.000Z";
  const u = (text: string, runId = "r1"): TranscriptEntry => ({ role: "user", text, runId, at: AT });
  const a = (text: string, runId = "r1"): TranscriptEntry => ({ role: "assistant", text, runId, at: AT });
  const seedPair = (n: number): TranscriptEntry[] => [u(`seed-${n}`, `compact-${n}`), a(`summary-${n}`, `compact-${n}`)];

  function setup(maxBytes?: number) {
    const dataDir = makeTmpSessionsDir();
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: false, maxBytes });
    return { dataDir, logger, writer, file: transcriptFilePath("s1", transcriptsDirOf(dataDir)) };
  }
  const put = (file: string, entries: TranscriptEntry[], extra: string[] = []): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, [...entries.map((entry) => JSON.stringify(entry)), ...extra].map((line) => `${line}\n`).join(""));
  };
  const snapshot = (dir: string): Record<string, string> =>
    Object.fromEntries(fs.readdirSync(dir).map((name) => [name, fs.readFileSync(path.join(dir, name), "utf8")]));
  const texts = (entries: TranscriptEntry[]): string[] => entries.map((entry) => ("text" in entry ? String(entry.text) : entry.role));
  const loadEvents = (logger: InMemoryStructuredLogger) =>
    logger.snapshot().filter((entry) => entry.event.startsWith("transcript.load."));

  describe("load (L)", () => {
    it("L-1 백업이 없고 본체에 시드가 있으면 본체 전체", () => {
      const { writer, file } = setup();
      put(file, [u("q0"), ...seedPair(1), u("q1")]);
      expect(texts(writer.load(KEY, "s1").entries)).toEqual(["q0", "seed-1", "summary-1", "q1"]);
    });

    it("L-2 시드가 .1 에 있으면 .1 과 본체를 순서대로 돌려주고 .2 는 읽지 않는다", () => {
      const { writer, file } = setup();
      put(`${file}.2`, [u("old")]);
      put(`${file}.1`, [u("before"), ...seedPair(1), u("after")]);
      put(file, [u("now")]);
      expect(texts(writer.load(KEY, "s1").entries)).toEqual(["before", "seed-1", "summary-1", "after", "now"]);
    });

    it("L-3 시드 짝이 .1 끝과 본체 첫 줄에 걸쳐 있어도 찾는다", () => {
      const { writer, file } = setup();
      const [seedUser, seedAssistant] = seedPair(1);
      put(`${file}.2`, [u("old")]);
      put(`${file}.1`, [u("before"), seedUser!]);
      put(file, [seedAssistant!, u("now")]);
      expect(texts(writer.load(KEY, "s1").entries)).toEqual(["before", "seed-1", "summary-1", "now"]);
    });

    it("L-4 시드가 .3 에만 있으면 .3·.2·.1·본체 순서로", () => {
      const { writer, file } = setup();
      put(`${file}.4`, [u("oldest")]);
      put(`${file}.3`, [u("b3"), ...seedPair(1)]);
      put(`${file}.2`, [u("b2")]);
      put(`${file}.1`, [u("b1")]);
      put(file, [u("now")]);
      expect(texts(writer.load(KEY, "s1").entries)).toEqual(["b3", "seed-1", "summary-1", "b2", "b1", "now"]);
    });

    it("L-5 시드가 어디에도 없으면 본체만 — 백업 줄은 섞이지 않는다", () => {
      const { writer, file, logger } = setup();
      put(`${file}.3`, [u("b3")], ["{torn"]);
      put(`${file}.2`, [u("b2")]);
      put(`${file}.1`, [u("b1")]);
      put(file, [u("now")]);
      expect(texts(writer.load(KEY, "s1").entries)).toEqual(["now"]);
      // Lines that are not loaded are not reported as skipped either.
      expect(loadEvents(logger)).toEqual([]);
    });

    it("L-6 본체에 시드가 있으면 백업을 읽지 않는다 — 읽을 수 없는 백업이 있어도 성공", () => {
      const { writer, file, logger } = setup();
      put(`${file}.1`, [u("b1")]);
      fs.chmodSync(`${file}.1`, 0o000);
      put(file, [...seedPair(1), u("now")]);
      try {
        expect(texts(writer.load(KEY, "s1").entries)).toEqual(["seed-1", "summary-1", "now"]);
        expect(loadEvents(logger)).toEqual([]);
      } finally {
        fs.chmodSync(`${file}.1`, 0o600);
      }
    });

    it("L-7 본체가 없으면 .1 부터 거슬러 읽고(시드가 있을 때), 아무 파일도 없으면 []", () => {
      const { writer, file } = setup();
      expect(writer.load(KEY, "s1").entries).toEqual([]);
      put(`${file}.1`, [...seedPair(1), u("b1")]);
      expect(texts(writer.load(KEY, "s1").entries)).toEqual(["seed-1", "summary-1", "b1"]);
    });

    it("L-8 거슬러 읽은 백업의 깨진 줄은 건너뛰고 본체 것과 합쳐 bad_lines 한 번", () => {
      const { writer, file, logger } = setup();
      put(`${file}.1`, [...seedPair(1)], ["{torn-backup"]);
      put(file, [u("now")], ["{torn"]);
      expect(texts(writer.load(KEY, "s1").entries)).toEqual(["seed-1", "summary-1", "now"]);
      const events = loadEvents(logger);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ level: "warn", event: "transcript.load.bad_lines", skipped: 2 });
    });

    it("L-9 load 는 동기로 값을 돌려준다", () => {
      const { writer, file } = setup();
      put(`${file}.1`, [...seedPair(1)]);
      const result = writer.load(KEY, "s1");
      expect(Array.isArray(result.entries)).toBe(true);
      expect(result).not.toBeInstanceOf(Promise);
    });
  });

  describe("줄 판 (T-1737)", () => {
    it("T-1737 W4 거슬러 읽은 백업과 본체의 더 새 줄은 합쳐 newer_lines 한 번(count 2)", () => {
      const { writer, file, logger } = setup();
      const newer = JSON.stringify({ v: 2, role: "user", text: "future", runId: "r9" });
      put(`${file}.1`, [...seedPair(1)], [newer]);
      put(file, [u("now")], [newer]);
      expect(texts(writer.load(KEY, "s1").entries)).toEqual(["seed-1", "summary-1", "now"]);
      expect(loadEvents(logger)).toEqual([
        expect.objectContaining({ level: "warn", event: "transcript.load.newer_lines", count: 2 }),
      ]);
    });

    it("T-1752 NL-3 거슬러 읽은 백업의 더 새 줄도 newerLines 에 든다 — 로그 count 와 같은 값", () => {
      const { writer, file, logger } = setup();
      const newer = JSON.stringify({ v: 2, role: "user", text: "future", runId: "r9" });
      put(`${file}.1`, [...seedPair(1)], [newer]);
      put(file, [u("now")], [newer]);
      expect(writer.load(KEY, "s1").newerLines).toBe(2);
      expect(loadEvents(logger)).toEqual([expect.objectContaining({ event: "transcript.load.newer_lines", count: 2 })]);
    });

    it("T-1752 NL-4 거슬러 읽기를 그만두고 본체만 남기면 newerLines 도 본체의 수만", () => {
      const { writer, file } = setup();
      const newer = JSON.stringify({ v: 2, role: "user", text: "future", runId: "r9" });
      put(`${file}.1`, [u("b1")], [newer, newer]);
      put(`${file}.2`, [...seedPair(1)]);
      put(file, [u("now")], [newer]);
      const unreadable = failFsCalls(fs, "readFileSync", (p) => p === `${file}.2`);
      try {
        const read = writer.load(KEY, "s1");
        expect(texts(read.entries)).toEqual(["now"]);
        expect(read.newerLines).toBe(1);
      } finally {
        unreadable.restore();
      }
    });

    it("T-1752 NL-4b 시드가 어디에도 없어 본체만 남겨도 백업의 더 새 줄은 세지 않는다", () => {
      const { writer, file } = setup();
      const newer = JSON.stringify({ v: 2, role: "user", text: "future", runId: "r9" });
      put(`${file}.1`, [u("b1")], [newer, newer]);
      put(file, [u("now")]);
      expect(writer.load(KEY, "s1")).toMatchObject({ newerLines: 0 });
    });
  });

  describe("회전 (G)", () => {
    const line = (i: number): TranscriptEntry => u(`line ${i} ${"x".repeat(40)}`);

    it("G-1·G-2 다섯 번 넘게 회전해도 백업이 하나도 지워지지 않고 loadAll 이 모든 줄을 순서대로 돌려준다", async () => {
      const { writer, file } = setup(200);
      for (let i = 0; i < 14; i++) writer.append(KEY, "s1", line(i));
      await flush(writer);
      for (let n = 1; n <= 5; n++) expect(fs.existsSync(`${file}.${n}`)).toBe(true);
      const all = await writer.loadAll(KEY, "s1");
      expect(texts(all)).toEqual(Array.from({ length: 14 }, (_, i) => texts([line(i)])[0]));
    });

    it("G-3 대화 기록 기록기에는 백업 수 옵션이 없다", () => {
      const dataDir = makeTmpSessionsDir();
      // @ts-expect-error -- the transcript has no backup cap to set (T-1541).
      const writer = new JsonlTranscriptWriter({ dataDir, logger: new InMemoryStructuredLogger(), debugEnabled: false, maxBackups: 1 });
      expect(writer).toBeInstanceOf(JsonlTranscriptWriter);
    });

    it("G-5 회전은 여전히 info 의 transcript.rotated 로 남는다", async () => {
      const { writer, logger } = setup(200);
      for (let i = 0; i < 6; i++) writer.append(KEY, "s1", line(i));
      await flush(writer);
      const rotated = logger.snapshot().filter((entry) => entry.event === "transcript.rotated");
      expect(rotated.length).toBeGreaterThan(0);
      expect(rotated.every((entry) => entry.level === "info")).toBe(true);
    });
  });

  describe("loadAll (A)", () => {
    it("A-1 백업이 열두 개여도 모두, 오래된 것부터", async () => {
      const { writer, file } = setup();
      for (let n = 1; n <= 12; n++) put(`${file}.${n}`, [u(`b${n}`)]);
      put(file, [u("now")]);
      const expected = [...Array.from({ length: 12 }, (_, i) => `b${12 - i}`), "now"];
      expect(texts(await writer.loadAll(KEY, "s1"))).toEqual(expected);
    });

    it("A-2 빈 번호가 있으면 있는 것만, 번호 큰 것부터", async () => {
      const { writer, file } = setup();
      put(`${file}.3`, [u("b3")]);
      put(`${file}.1`, [u("b1")]);
      put(file, [u("now")]);
      expect(texts(await writer.loadAll(KEY, "s1"))).toEqual(["b3", "b1", "now"]);
    });

    it("A-3 백업이 없으면 본체만", async () => {
      const { writer, file } = setup();
      put(file, [u("now")]);
      expect(texts(await writer.loadAll(KEY, "s1"))).toEqual(["now"]);
    });
  });

  describe("옛 설치에서 이어진다 (H)", () => {
    it("H-1 백업 없는 옛 기록·본체에 시드 — 본체 전체를 읽고 파일을 새로 만들지 않는다", () => {
      const { writer, file } = setup();
      put(file, [u("q0"), ...seedPair(1), u("q1")]);
      const before = snapshot(path.dirname(file));
      expect(texts(writer.load(KEY, "s1").entries)).toEqual(["q0", "seed-1", "summary-1", "q1"]);
      expect(snapshot(path.dirname(file))).toEqual(before);
    });

    it("H-2 백업 없는 옛 기록·시드 없음 — 본체 전체", () => {
      const { writer, file } = setup();
      put(file, [u("q0"), a("a0")]);
      expect(texts(writer.load(KEY, "s1").entries)).toEqual(["q0", "a0"]);
    });

    it("H-2b 옛 .1·.2 가 있고 시드가 없으면 본체만, 백업은 바이트 그대로", () => {
      const { writer, file } = setup();
      put(`${file}.2`, [u("b2")]);
      put(`${file}.1`, [u("b1")]);
      put(file, [u("now")]);
      const before = snapshot(path.dirname(file));
      expect(texts(writer.load(KEY, "s1").entries)).toEqual(["now"]);
      expect(snapshot(path.dirname(file))).toEqual(before);
    });

    it("H-3 옛 .1 에 시드 — .1 과 본체를 읽고 .2 는 읽지 않으며 파일은 바뀌지 않는다", () => {
      const { writer, file } = setup();
      put(`${file}.2`, [u("b2")]);
      put(`${file}.1`, [u("b1"), ...seedPair(1)]);
      put(file, [u("now")]);
      const before = snapshot(path.dirname(file));
      expect(texts(writer.load(KEY, "s1").entries)).toEqual(["b1", "seed-1", "summary-1", "now"]);
      expect(snapshot(path.dirname(file))).toEqual(before);
    });

    it("H-4 옛 .1·.2 가 있어도 시드가 본체에 있으면 옛 코드와 같은 본체만", () => {
      const { writer, file } = setup();
      put(`${file}.2`, [...seedPair(1)]);
      put(`${file}.1`, [u("b1")]);
      put(file, [...seedPair(2), u("now")]);
      expect(texts(writer.load(KEY, "s1").entries)).toEqual(["seed-2", "summary-2", "now"]);
    });

    it("H-5·H-6 옛 .1·.2 설치에서 회전하면 옛 .2 가 .3 으로 남고 loadAll 이 옛 .2 첫 줄부터 전부 읽는다", async () => {
      const { writer, file } = setup(100);
      put(`${file}.2`, [u("old-2")]);
      put(`${file}.1`, [u("old-1")]);
      put(file, [u(`old-main ${"x".repeat(120)}`)]);
      const before = snapshot(path.dirname(file));
      writer.append(KEY, "s1", u("new"));
      await flush(writer);
      const after = snapshot(path.dirname(file));
      const base = path.basename(file);
      expect(after[`${base}.1`]).toBe(before[base]);
      expect(after[`${base}.2`]).toBe(before[`${base}.1`]);
      expect(after[`${base}.3`]).toBe(before[`${base}.2`]);
      expect(texts(await writer.loadAll(KEY, "s1"))).toEqual(["old-2", "old-1", `old-main ${"x".repeat(120)}`, "new"]);
    });

    it("H-7 본체 없이 옛 .1·.2 만 있으면 첫 쓰기는 본체를 새로 만들고 백업을 건드리지 않는다", async () => {
      const { writer, file } = setup();
      put(`${file}.2`, [u("b2")]);
      put(`${file}.1`, [u("b1")]);
      const before = snapshot(path.dirname(file));
      expect(writer.load(KEY, "s1").entries).toEqual([]);
      writer.append(KEY, "s1", u("new"));
      await flush(writer);
      const after = snapshot(path.dirname(file));
      const base = path.basename(file);
      expect(after[`${base}.1`]).toBe(before[`${base}.1`]);
      expect(after[`${base}.2`]).toBe(before[`${base}.2`]);
      expect(texts(writer.load(KEY, "s1").entries)).toEqual(["new"]);
    });
  });
});

describe("JsonlTranscriptWriter — 낮은 판 줄을 읽을 때 올린다 (T-1755)", () => {
  const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
  const u = (text: string, runId = "r1"): TranscriptEntry => ({ role: "user", text, runId });
  const a = (text: string, runId = "r1"): TranscriptEntry => ({ role: "assistant", text, runId });

  /** 1판은 글을 `body` 에, 2판은 `text` 에 둔다. 지금 파서는 1판 모양을 거절한다. `body: "boom"` 이면 단계가 던진다. */
  function setup() {
    const dataDir = makeTmpSessionsDir();
    const logger = new InMemoryStructuredLogger();
    const stepped: unknown[] = [];
    const lineFormat = jsonLineFormat<TranscriptEntry>({
      version: 2,
      steps: {
        1: (raw) => {
          stepped.push(raw);
          if (!isObject(raw) || "type" in raw) return raw;
          if (raw.body === "boom") throw new Error("SECRET-LINE");
          const { body, ...rest } = raw;
          return { ...rest, v: 2, text: body };
        },
      },
      parse: (value) => {
        if (!isObject(value)) return parseTranscriptEntry(value);
        if ("type" in value) return IGNORE_LINE;
        const { v: _v, ...entry } = value;
        return parseTranscriptEntry(entry);
      },
    });
    const writer = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: false, lineFormat });
    const file = transcriptFilePath("s1", transcriptsDirOf(dataDir));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    return { logger, writer, file, stepped };
  }
  const v1 = (entry: TranscriptEntry): string => {
    const { text, ...rest } = entry as Extract<TranscriptEntry, { role: "user" }>;
    return JSON.stringify({ ...rest, body: text });
  };
  const v2 = (entry: TranscriptEntry): string => JSON.stringify({ v: 2, ...entry });
  const boom = v1(u("boom"));
  const seed = [v1(u("seed", "compact-1")), v1(a("summary", "compact-1"))];
  const put = (file: string, lines: string[]): void => fs.writeFileSync(file, lines.map((line) => `${line}\n`).join(""));
  const snapshot = (dir: string): Record<string, string> =>
    Object.fromEntries(fs.readdirSync(dir).map((name) => [name, fs.readFileSync(path.join(dir, name), "utf8")]));
  const loadEvents = (logger: InMemoryStructuredLogger) =>
    logger.snapshot().filter((entry) => entry.event.startsWith("transcript.load."));
  const olderOnce = (count: number) => [
    expect.objectContaining({ level: "warn", event: "transcript.load.older_lines", sessionId: "s1", count }),
  ];

  it("T-1755 TW1 load·loadAll 은 올려 읽고 못 올린 줄을 older_lines 로 한 번씩 알린다", async () => {
    const first = setup();
    put(first.file, [v1(u("one")), v2(u("two")), boom]);
    expect(first.writer.load(KEY, "s1").entries).toEqual([u("one"), u("two")]);
    expect(loadEvents(first.logger)).toEqual(olderOnce(1));

    const second = setup();
    put(second.file, [v1(u("one")), v2(u("two")), boom]);
    expect(await second.writer.loadAll(KEY, "s1")).toEqual([u("one"), u("two")]);
    expect(loadEvents(second.logger)).toEqual(olderOnce(1));
  });

  it("T-1755 TW2 올린 값에서 시드를 찾아 거슬러 읽고 older_lines 는 합쳐 한 번(count 2)", () => {
    const { writer, file, logger } = setup();
    put(`${file}.1`, [...seed, boom]);
    put(file, [v1(u("now")), boom]);
    expect(writer.load(KEY, "s1").entries).toEqual([u("seed", "compact-1"), a("summary", "compact-1"), u("now")]);
    expect(loadEvents(logger)).toEqual(olderOnce(2));
  });

  it("T-1755 TW3 시드가 없어 본체만 남기면 백업의 못 올린 줄은 세지 않는다", () => {
    const { writer, file, logger } = setup();
    put(`${file}.1`, [boom]);
    put(file, [v1(u("now"))]);
    expect(writer.load(KEY, "s1").entries).toEqual([u("now")]);
    expect(loadEvents(logger)).toEqual([]);
  });

  it("T-1755 TW4 읽을 수 없는 백업에서 그만두면 본체의 못 올린 줄만 센다", () => {
    const { writer, file, logger } = setup();
    put(`${file}.2`, seed);
    put(`${file}.1`, [boom, boom]);
    put(file, [v1(u("now")), boom]);
    const unreadable = failFsCalls(fs, "readFileSync", (p) => p === `${file}.2`);
    try {
      expect(writer.load(KEY, "s1").entries).toEqual([u("now")]);
      expect(loadEvents(logger).filter((e) => e.event === "transcript.load.older_lines")).toEqual(olderOnce(1));
    } finally {
      unreadable.restore();
    }
  });

  it("T-1755 TW5 newerLines 에는 더 새 줄만 들고 세 경고는 따로 한 번씩 난다", () => {
    const { writer, file, logger } = setup();
    put(file, [boom, JSON.stringify({ v: 3 }), "{torn", boom]);
    expect(writer.load(KEY, "s1")).toEqual({ entries: [], newerLines: 1 });
    const events = loadEvents(logger);
    expect(events).toHaveLength(3);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: "transcript.load.bad_lines", skipped: 1 }),
        expect.objectContaining({ event: "transcript.load.newer_lines", count: 1 }),
        expect.objectContaining({ event: "transcript.load.older_lines", count: 2 }),
      ]),
    );
  });

  it("T-1755 TW6 debug_prompt 줄도 단계를 거치고 기록과 경고에는 나타나지 않는다", () => {
    const { writer, file, logger, stepped } = setup();
    const debug = { type: "debug_prompt", ...debugPayload };
    put(file, [JSON.stringify(debug), v1(u("one"))]);
    expect(writer.load(KEY, "s1").entries).toEqual([u("one")]);
    expect(stepped).toContainEqual(debug);
    expect(loadEvents(logger)).toEqual([]);
  });

  it("T-1755 OL1 단계의 오류 문장은 로그에 없다", () => {
    const { writer, file, logger } = setup();
    put(file, [boom]);
    writer.load(KEY, "s1");
    expect(loadEvents(logger)).toEqual(olderOnce(1));
    expect(JSON.stringify(logger.snapshot())).not.toContain("SECRET-LINE");
  });

  it("T-1755 BY1 load·loadAll 은 파일과 폴더를 바꾸지 않는다", async () => {
    const { writer, file } = setup();
    put(`${file}.1`, [...seed, boom]);
    put(file, [v1(u("now")), boom]);
    const before = snapshot(path.dirname(file));
    expect(writer.load(KEY, "s1").entries).toHaveLength(3);
    expect(await writer.loadAll(KEY, "s1")).toHaveLength(3);
    expect(snapshot(path.dirname(file))).toEqual(before);
  });

  it("T-1755 WV1 쓰는 줄(debug_prompt 포함)의 판은 형식의 판과 같다", async () => {
    const dataDir = makeTmpSessionsDir();
    const writer = new JsonlTranscriptWriter({ dataDir, logger: new InMemoryStructuredLogger(), debugEnabled: true });
    writer.append(KEY, "s1", u("q"));
    writer.append(KEY, "s1", a("r"));
    writer.appendDebugPrompt(KEY, "s1", debugPayload);
    await flush(writer);
    const lines = readLines(transcriptFilePath("s1", transcriptsDirOf(dataDir))).filter(isObject);
    expect(lines).toHaveLength(3);
    expect(lines.filter((line) => line.type === "debug_prompt")).toHaveLength(1);
    for (const line of lines) expect(line.v ?? 1).toBe(TRANSCRIPT_LINES.version);
  });
});

describe("JsonlTranscriptWriter.loadWhole — 온전히 읽었는가 (T-2259 W1)", () => {
  const entry: TranscriptEntry = { role: "user", text: "hi", runId: "r1", at: "2026-01-01T00:00:00.000Z" };
  const setup = () => {
    const dataDir = makeTmpSessionsDir();
    const writer = new JsonlTranscriptWriter({ dataDir, logger: new InMemoryStructuredLogger(), debugEnabled: false });
    const file = transcriptFilePath("whole", transcriptsDirOf(dataDir));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    return { writer, file };
  };

  it("기록이 없거나 온전하면 complete", async () => {
    const { writer, file } = setup();
    expect(await writer.loadWhole(KEY, "whole")).toEqual({ entries: [], complete: true });
    fs.writeFileSync(file, `${JSON.stringify(entry)}\n`);
    expect(await writer.loadWhole(KEY, "whole")).toEqual({ entries: [entry], complete: true });
  });

  it("깨진 줄이 있으면 나머지를 주되 complete 가 아니다", async () => {
    const { writer, file } = setup();
    fs.writeFileSync(file, `${JSON.stringify(entry)}\n{torn\n`);
    expect(await writer.loadWhole(KEY, "whole")).toEqual({ entries: [entry], complete: false });
  });

  it("파일을 못 읽으면 complete 가 아니다", async () => {
    const { writer, file } = setup();
    fs.mkdirSync(file);
    expect(await writer.loadWhole(KEY, "whole")).toEqual({ entries: [], complete: false });
  });
});

describe("JsonlTranscriptWriter — 긴 디버그 프롬프트의 키 (T-2301)", () => {
  it("DP1·DP2 1만 자 뒤에 키가 든 줄만 버리고, 키 없는 긴 줄은 적는다", async () => {
    /** 지어낸 키. 조각을 이어 만든다. */
    const key = "sk" + "-" + "a".repeat(24);
    const dataDir = makeTmpSessionsDir();
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: true, credentialScanner: new CredentialMonitor() });
    const prompt = (text: string): DebugPromptPayload => ({ ...debugPayload, sent: { kind: "prompt", systemPrompt: undefined, prompt: text } });
    const clean = "평범한 프롬프트 줄입니다. ".repeat(2_100);
    expect(clean.length).toBeGreaterThan(30_000);

    writer.appendDebugPrompt(KEY, "long-debug", prompt(`${"x".repeat(11_799)} ${key} 끝`));
    writer.appendDebugPrompt(KEY, "long-debug", prompt(clean));
    await flush(writer);

    const lines = readLines(transcriptFilePath("long-debug", transcriptsDirOf(dataDir)));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ type: "debug_prompt", sent: { prompt: clean } });
    expect(logger.snapshot().filter((e) => e.event === "transcript.debug.credential_detected")).toHaveLength(1);
    expect(JSON.stringify(logger.snapshot())).not.toContain(key);
  });
});

describe("JsonlTranscriptWriter — 직접 친 글 칸 (T-2289)", () => {
  it("Y3 칸이 있는 줄과 없는 줄이 섞인 기록이 쓴 그대로 읽힌다", async () => {
    const dataDir = makeTmpSessionsDir();
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: false });
    const at = "2026-12-25T00:00:00.000Z";
    const lines: TranscriptEntry[] = [
      { role: "user", text: "친 글", runId: "r1", at, channel: "telegram", typed: true },
      { role: "user", text: "옛 글", runId: "r2", at, channel: "telegram" },
      { role: "user", text: "모르는 글", runId: "r3", at },
      { role: "user", text: "CLI 글", runId: "r4", at, channel: "cli" },
    ];
    for (const line of lines) writer.append(KEY, "typed", line);
    await flush(writer);
    const again = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: false });
    expect(again.load(KEY, "typed").entries).toStrictEqual(lines);
    expect(logger.snapshot().filter((e) => e.event === "transcript.load.bad_lines")).toHaveLength(0);
  });
});
