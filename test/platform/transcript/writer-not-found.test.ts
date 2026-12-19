/**
 * `JsonlTranscriptWriter.load` 의 "파일 없음" 판정이 `instanceof Error` 에 기대지 않는다 (T-554 J8).
 *
 * e2e(`vmForks`)에서는 Node `fs` 오류가 다른 realm 의 `Error` 라 `instanceof Error` 가 false 다.
 * 그 모양을 `instanceof Error` 가 아닌 `{ code }` 객체로 흉내 낸다. `vi.mock` 이 모듈을 갈아 끼우므로
 * writer.test.ts 와 파일을 나눴다.
 */
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JsonlTranscriptWriter } from "../../../src/platform/transcript/writer.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const failure = vi.hoisted(() => ({ value: undefined as unknown }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
    if (failure.value !== undefined) throw failure.value;
    return actual.readFileSync(...args);
  }) as typeof actual.readFileSync;
  return { ...actual, default: { ...actual, readFileSync }, readFileSync };
});

afterEach(() => {
  failure.value = undefined;
});

function setup() {
  const logger = new InMemoryStructuredLogger();
  const dataDir = path.join(os.tmpdir(), "sponge-t554-writer-not-found");
  const writer = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: false });
  const loadEvents = () => logger.snapshot().filter((entry) => entry.event.startsWith("transcript.load."));
  return { writer, loadEvents };
}

describe("JsonlTranscriptWriter.load — realm 밖 오류 (T-554 J8)", () => {
  it("T13 instanceof Error 가 아닌 { code: ENOENT } 도 '파일 없음' — [] 이고 warn 이 없다", () => {
    const { writer, loadEvents } = setup();
    const foreign = { code: "ENOENT", message: "no such file" };
    expect(foreign instanceof Error).toBe(false);
    failure.value = foreign;
    expect(writer.load("project:main:cli", "s1").entries).toEqual([]);
    expect(loadEvents()).toEqual([]);
  });

  it("T13 다른 코드(EACCES)는 지금처럼 읽기 실패 — [] 이지만 load.failed warn 을 남긴다", () => {
    const { writer, loadEvents } = setup();
    failure.value = { code: "EACCES", message: "permission denied" };
    expect(writer.load("project:main:cli", "s1").entries).toEqual([]);
    expect(loadEvents().map((entry) => entry.event)).toEqual(["transcript.load.failed"]);
  });
});
