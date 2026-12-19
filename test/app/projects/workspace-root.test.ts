import { describe, it, expect } from "vitest";
import {
  resolveWorkspaceRoot,
  resolveSessionWorkingDir,
  type WorkspaceRootSource,
} from "../../../src/app/projects/workspace-root.js";

const projects: WorkspaceRootSource = {
  projectDir: (name) => `/home/u/.sponge/projects/${name}`,
};

/**
 * project-fs-boundary D-A1 — 집은 프로젝트 디렉토리 하나다. 코드 프로젝트의 `repoPath`와
 * CLI를 켠 위치는 더 이상 루트·시작 위치를 바꾸지 않는다.
 */
describe("resolveWorkspaceRoot", () => {
  it("T-A31 세션 프로젝트의 디렉토리가 워크스페이스 루트", () => {
    expect(resolveWorkspaceRoot({ sessionKey: "project:daily:cli:main", projects })).toBe(
      "/home/u/.sponge/projects/daily",
    );
  });

  /** 채널이 달라도 같은 프로젝트면 같은 집이다. */
  it("켠 위치·채널과 무관하게 같은 루트를 낸다", () => {
    const a = resolveWorkspaceRoot({ sessionKey: "project:daily:cli:main", projects });
    const b = resolveWorkspaceRoot({ sessionKey: "project:daily:telegram:main", projects });
    expect(a).toBe(b);
  });
});

describe("resolveSessionWorkingDir", () => {
  const root = "/home/u/.sponge/projects/daily";

  it("T-A32 루트 안에서 켰어도 루트에서 시작한다 (하위 폴더 예외 폐지)", () => {
    expect(resolveSessionWorkingDir({ sessionCwd: `${root}/memory`, workspaceRoot: root })).toBe(root);
  });

  it("루트 밖에서 켰어도 루트에서 시작한다", () => {
    expect(resolveSessionWorkingDir({ sessionCwd: "/Users/me/Downloads", workspaceRoot: root })).toBe(
      root,
    );
  });

  it("cwd가 없는 세션(Telegram)은 루트에서 시작한다", () => {
    expect(resolveSessionWorkingDir({ sessionCwd: undefined, workspaceRoot: root })).toBe(root);
  });

  /** 경계를 모르는 조립 경로(테스트·CLI 단독)는 세션 cwd로 폴백한다. */
  it("T-A33 워크스페이스 루트를 모르면 세션 cwd를 그대로 쓴다", () => {
    expect(
      resolveSessionWorkingDir({ sessionCwd: "/Users/me/Downloads", workspaceRoot: undefined }),
    ).toBe("/Users/me/Downloads");
  });
});
