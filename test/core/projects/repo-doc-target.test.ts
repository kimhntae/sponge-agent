import { describe, it, expect } from "vitest";
import { detectRepoDocTargetPath } from "../../../src/core/projects/write-guard.js";
import { detectRepoDocTarget } from "../../../src/core/security/project-path-command.js";

describe("detectRepoDocTarget", () => {
  it("저장소 루트 CLAUDE.md를 잡는다", () => {
    expect(detectRepoDocTargetPath("/home/me/repo/CLAUDE.md")).toEqual({ file: "CLAUDE.md" });
  });

  it("AGENTS.md도 잡는다 (같은 폴더의 다른 코딩 도구가 읽는 두 번째 후보)", () => {
    expect(detectRepoDocTargetPath("/home/me/repo/AGENTS.md")).toEqual({ file: "AGENTS.md" });
  });

  it("Windows 경로 구분자에서도 잡는다", () => {
    expect(detectRepoDocTargetPath("C:\\repo\\CLAUDE.md")).toEqual({ file: "CLAUDE.md" });
  });

  it("대소문자를 가리지 않는다", () => {
    expect(detectRepoDocTargetPath("/repo/claude.md")).toEqual({ file: "CLAUDE.md" });
  });

  it("명령 문자열 안에서도 잡는다 (bash 경로)", () => {
    expect(detectRepoDocTarget('cat > /repo/CLAUDE.md <<EOF')).toEqual({ file: "CLAUDE.md" });
  });

  it("하위 디렉토리의 CLAUDE.md도 잡는다 (의도된 과잉 매칭 — fail-closed 방향)", () => {
    expect(detectRepoDocTargetPath("/repo/packages/web/CLAUDE.md")).toEqual({ file: "CLAUDE.md" });
  });

  it("이름이 비슷하지만 다른 파일은 잡지 않는다", () => {
    expect(detectRepoDocTargetPath("/repo/CLAUDE.md.bak")).toBeNull();
    expect(detectRepoDocTargetPath("/repo/MY-CLAUDE.md")).toBeNull();
    expect(detectRepoDocTargetPath("/repo/CLAUDE.txt")).toBeNull();
  });

  it("무관한 경로는 null", () => {
    expect(detectRepoDocTargetPath("/repo/src/index.ts")).toBeNull();
    expect(detectRepoDocTargetPath("README.md")).toBeNull();
  });
});
