/** T-2398 — 받은 파일의 안내는 그 턴의 모든 시도에만 붙고, 기록과 다음 턴에는 표시만 남는다. */
import { toolNamingFor } from "../../../src/core/mcp/tool-name.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { CompactionManager } from "../../../src/app/compaction/compaction-manager.js";
import type { AttemptInput } from "../../../src/contracts/execution.js";
import type { ReceivedFile } from "../../../src/contracts/sessions/received-file.js";
import { emptyOrigins, foldOrigins } from "../../../src/core/security/web-address-origins.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { receivedFileNote } from "../../../src/core/sessions/received-file-note.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { JsonlTranscriptWriter } from "../../../src/platform/transcript/writer.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

const KEY = "project:main:files";
const FILE: ReceivedFile = { id: "2026-12-28-a1b2c3d4e5f60718", name: "report.pdf", type: "application/pdf", size: 123_456, shownAsPicture: false };

function setup(answers: (string | Error)[]) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "received-run-"));
  onTestFinished(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const logger = new InMemoryStructuredLogger();
  const transcriptWriter = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: false });
  const runtime = new SpongeAgentRuntime({
    sessionStore: new InMemorySessionStore(),
    locale: "ko",
    logger,
    transcriptWriter,
    compactionManager: new CompactionManager({ strategy: { summarise: async () => [{ role: "assistant", content: "요약" }] } }),
  });
  const seen: AttemptInput[] = [];
  const run = async (message: string, receivedFile?: ReceivedFile, models = ["m"]) => {
    const { runId } = runtime.run({
      sessionKey: KEY,
      message,
      models,
      maxAttempts: models.length,
      typed: true,
      ...(receivedFile ? { receivedFile } : {}),
      runAttempt: async (input) => {
        seen.push(input);
        const answer = answers.shift()!;
        if (answer instanceof Error) throw answer;
        return { assistantText: answer };
      },
    });
    expect((await runtime.wait(runId)).status).toBe("complete");
  };
  const lines = () => runtime.getSessionTranscript(normalizeStoreSessionKey(KEY));
  const onDisk = async () => {
    await transcriptWriter.settle();
    return fs.readdirSync(dataDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => fs.readFileSync(path.join(e.parentPath, e.name), "utf8")).join("\n");
  };
  return { seen, run, lines, onDisk };
}
const times = (text: string, part: string) => text.split(part).length - 1;

describe("런타임 — 받은 파일 (T-2398)", () => {
  it("R1 대체 모델과 압축 뒤 재시도에도 안내가 한 번씩 있다", async () => {
    const note = receivedFileNote(FILE);
    const failed = setup([new Error("provider overloaded"), "답"]);
    await failed.run("[파일 1개] 봐", FILE, ["a", "b"]);
    expect(failed.seen.map((input) => times(input.turn, note))).toEqual([1, 1]);

    const full = setup(["답", new Error("context length exceeded"), "답"]);
    await full.run(`이전 말 ${"가".repeat(4000)}`);
    await full.run("[파일 1개] 봐", FILE);
    expect(full.seen.slice(1).map((input) => times(input.turn, note))).toEqual([1, 1]);
  });

  it("R2 기록에는 표시와 캡션만 남는다", async () => {
    const t = setup(["답"]);
    await t.run("[파일 1개] 봐", FILE);
    expect(t.lines()[0]).toMatchObject({ role: "user", text: "[파일 1개] 봐" });
    const disk = await t.onDisk();
    expect(disk).toContain("[파일 1개] 봐");
    for (const part of ["report.pdf", "System note", "121 KB", "123456"]) expect(disk).not.toContain(part);
  });

  it("R3·R4 이름 속 주소는 사용자가 준 주소가 아니고, 캡션의 주소는 준 주소다", async () => {
    const t = setup(["답", "답"]);
    for (const name of ["https___evil.example.pdf", "see https://evil.example/x.pdf"]) {
      await t.run("[파일 1개] https://ok.example/a 와 비교해줘", { ...FILE, name });
    }
    const origins = emptyOrigins();
    for (const line of t.lines()) foldOrigins(origins, line, () => false);
    expect(JSON.stringify(t.lines())).not.toContain("evil.example");
    expect([...origins.given].join()).not.toContain("evil.example");
    expect(origins.given).toContain("https://ok.example/a");
  });

  it("R5 다음 턴에는 표시만 있다", async () => {
    const t = setup(["답", "답"]);
    await t.run("[파일 1개] 봐", FILE);
    await t.run("그다음은?");
    const next = JSON.stringify([t.seen[1]!.history, t.seen[1]!.turn]);
    expect(next).toContain("[파일 1개] 봐");
    expect(next).not.toContain("report.pdf");
    expect(next).not.toContain("System note");
  });

  it("T-2409 RT1 종류와 상관없이 사용자 줄에 id 하나가 남고, 이름은 없다", async () => {
    const pdf = { ...FILE, pdf: { day: "2026-12-28", name: "report.pdf" } };
    for (const file of [FILE, pdf, { ...FILE, type: "application/zip" }, { ...FILE, type: "image/png", shownAsPicture: true }]) {
      const t = setup(["답"]);
      await t.run("[파일 1개] 봐", file);
      expect(t.lines()[0]).toMatchObject({ role: "user", files: [{ id: FILE.id }] });
      const disk = await t.onDisk();
      expect(times(disk, FILE.id)).toBe(1);
      for (const part of ["report.pdf", "received-files"]) expect(disk).not.toContain(part);
    }
  });

  it("T-2409 RT2 받은 파일이 없는 턴에는 files 가 없다", async () => {
    const t = setup(["답"]);
    await t.run("[파일 1개, 받지 못함] 봐");
    expect(t.lines()[0]).not.toHaveProperty("files");
  });

  it("T-2409 RT3 이름짓기가 다른 대체 모델은 자기 도구 이름으로 안내를 받는다", async () => {
    const t = setup([new Error("provider overloaded"), "답"]);
    await t.run("[파일 1개] 봐", FILE, ["model-a", "cc-haiku"]);
    const notes = t.seen.map((input) => receivedFileNote(FILE, toolNamingFor(input.provider)));
    expect(notes[0]).not.toBe(notes[1]);
    expect(t.seen.map((input, i) => times(input.turn, notes[i]!))).toEqual([1, 1]);
    expect(t.seen.map((input) => times(input.turn, FILE.id))).toEqual([1, 1]);
  });
});
