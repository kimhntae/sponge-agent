import { describe, expect, it } from "vitest";
import type { PathAccess } from "../../../src/contracts/security/path-access.js";

/**
 * 경로 선언의 타입 계약 (T-1771 MA). 여기의 실패는 `pnpm typecheck` 에서만 난다 — `@ts-expect-error` 가 남아돌면 오류다.
 */
describe("PathAccess 타입", () => {
  it("MA-1 쓰기는 content 나 movedFile 가운데 정확히 하나를 낸다", () => {
    const content: PathAccess = { path: "/a", mode: "write", content: "x" };
    const movedFile: PathAccess = { path: "/a", mode: "write", movedFile: true };
    // @ts-expect-error neither
    const neither: PathAccess = { path: "/a", mode: "write" };
    // @ts-expect-error both
    const both: PathAccess = { path: "/a", mode: "write", content: "x", movedFile: true };
    // @ts-expect-error only `true` is a value
    const notMoved: PathAccess = { path: "/a", mode: "write", movedFile: false };
    expect([content, movedFile, neither, both, notMoved]).toHaveLength(5);
  });

  it("MA-2 moved 는 삭제 선언에만 있다", () => {
    const moved: PathAccess = { path: "/a", mode: "delete", moved: true };
    // @ts-expect-error a read is not a move
    const read: PathAccess = { path: "/a", mode: "read", moved: true };
    // @ts-expect-error a write is not a moved source
    const write: PathAccess = { path: "/a", mode: "write", content: "x", moved: true };
    expect([moved, read, write]).toHaveLength(3);
  });
});
