import { describe, expect, it, vi } from "vitest";
import { createManagedFileRestore } from "../../../src/app/projects/managed-file-restore.js";

function setup() {
  const replaceFile = vi.fn();
  const rewriteProjectFile = vi.fn();
  const restore = createManagedFileRestore({
    store: { rewriteProjectFile },
    writer: { replaceFile },
  });
  return { restore, replaceFile, rewriteProjectFile };
}

describe("createManagedFileRestore", () => {
  it.each(["memory.md", "todo.md"] as const)("RS1 %s 는 writer.replaceFile 로 가고 store 는 부르지 않는다", (file) => {
    const { restore, replaceFile, rewriteProjectFile } = setup();
    restore("p1", file, "old", "rollback-restore");
    expect(replaceFile).toHaveBeenCalledTimes(1);
    expect(replaceFile).toHaveBeenCalledWith("p1", file, "old", "rollback-restore");
    expect(rewriteProjectFile).not.toHaveBeenCalled();
  });

  it.each(["PROJECT.md", "STRUCTURE.md"] as const)(
    "RS2 %s 는 store.rewriteProjectFile 로 가고 writer 는 부르지 않는다",
    (file) => {
      const { restore, replaceFile, rewriteProjectFile } = setup();
      restore("p1", file, "old", "write-guard-restore");
      expect(rewriteProjectFile).toHaveBeenCalledTimes(1);
      expect(rewriteProjectFile).toHaveBeenCalledWith("p1", file, "old");
      expect(replaceFile).not.toHaveBeenCalled();
    },
  );

  it("T-1741 M1 뼈대 확인의 호출자 skeleton-restore 도 개인 층은 writer 로 간다", () => {
    const { restore, replaceFile, rewriteProjectFile } = setup();
    restore("p1", "memory.md", "back", "skeleton-restore");
    expect(replaceFile).toHaveBeenCalledWith("p1", "memory.md", "back", "skeleton-restore");
    expect(rewriteProjectFile).not.toHaveBeenCalled();
  });

  it("RS3 호출자 값은 그대로 writer 에 전달된다", () => {
    const { restore, replaceFile } = setup();
    restore("p1", "memory.md", "x", "write-guard-restore");
    expect(replaceFile.mock.calls[0]?.[3]).toBe("write-guard-restore");
  });
});
