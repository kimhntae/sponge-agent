/**
 * 정식 표기 변환이 undefined 를 주는 갈래(정규식과 맵이 어긋난 날)는 조용히 null 이 아니라 던진다 — fail-open 금지 (D2).
 * `vi.mock` 을 쓰므로 별도 파일이다.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../src/core/projects/file-contracts.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../src/core/projects/file-contracts.js")>();
  return { ...original, canonicalManagedFileName: () => undefined };
});

import {
  detectManagedFileTargetPath,
} from "../../../src/core/projects/write-guard.js";
import {
  detectManagedFileTarget,
} from "../../../src/core/security/project-path-command.js";

describe("정식 표기 변환 실패는 던진다", () => {
  it("MC-12 두 감지 함수 모두 null 이 아니라 예외", () => {
    expect(() => detectManagedFileTarget("echo x > projects/x/todo.md")).toThrow();
    expect(() => detectManagedFileTargetPath("/home/u/.sponge/projects/x/todo.md")).toThrow();
  });
});
