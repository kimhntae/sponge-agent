import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  transcriptFilePath,
  assertPlainSessionId,
} from "../../../../src/platform/config/sessions/transcript-paths.js";

// ---------------------------------------------------------------------------
// 세션 경로 안전성 — session ID 는 sessions 디렉터리 밖을 가리킬 수 없다.
// ---------------------------------------------------------------------------
describe("세션 경로 안전성", () => {
  const dir = path.resolve("/tmp/sponge/projects/daily/sessions");
  const insideDir = (p: string): boolean => p.startsWith(dir + path.sep);

  // 경로 구분자나 절대 경로가 섞인 ID 는 파일 이름이 아니라 경로가 된다.
  const REJECTED_IDS = ["", "../etc/passwd", "a/b", "a\\b", "/absolute", "a/../b", "\\\\server\\share"];

  it.each(REJECTED_IDS)("P-01 거부: session ID %j", (id) => {
    expect(() => assertPlainSessionId(id)).toThrow(/Session id must be a plain name/);
  });

  it.each(["sess-1", "abc123", "sess_1.v2"])("P-02 허용: session ID %j", (id) => {
    expect(() => assertPlainSessionId(id)).not.toThrow();
  });

  it("P-03 topic 은 인코딩돼 파일 이름 안에 머문다", () => {
    expect(transcriptFilePath("sess-1", dir, "topic/a+b")).toBe(
      path.resolve(dir, "sess-1-topic-topic%2Fa%2Bb.jsonl"),
    );
  });

  it("P-04 topic 이 없으면 <id>.jsonl", () => {
    expect(transcriptFilePath("sess-1", dir)).toBe(path.resolve(dir, "sess-1.jsonl"));
  });

  it.each(REJECTED_IDS)("P-05 거부된 ID %j 로는 transcript 경로가 디렉터리 밖으로 나가지 않는다", (id) => {
    let resolved: string | undefined;
    try {
      resolved = transcriptFilePath(id, dir);
    } catch (err: unknown) {
      expect(String(err)).toMatch(/Session id must be a plain name/);
      return;
    }
    expect(insideDir(resolved)).toBe(true);
  });
});
