/**
 * removeTempFile — 임시 파일 정리 (원칙 3). `executor.test.ts`는 fs를 모킹하므로 실제 fs로 따로 검증한다.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { removeTempFile } from "../../../../src/adapters/providers/claudecode/child-files.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";

describe("removeTempFile", () => {
  it("이미 없으면(ENOENT) 정상이라 경고하지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    await removeTempFile(join(tmpdir(), `sponge-nope-${Date.now()}`), logger);
    expect(logger.snapshot()).toEqual([]);
  });

  it("그 밖의 실패는 삼키지 않고 경고로 남긴다 (디렉토리는 unlink할 수 없다)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sponge-tmpfile-"));
    const logger = new InMemoryStructuredLogger();
    try {
      await removeTempFile(dir, logger);
      expect(logger.snapshot().find((e) => e.event === "claudecode.tmpfile_cleanup_failed")).toMatchObject({
        level: "warn",
        path: dir,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("로거가 없어도 던지지 않는다", async () => {
    await expect(removeTempFile(join(tmpdir(), `sponge-nope-${Date.now()}`))).resolves.toBeUndefined();
  });
});
