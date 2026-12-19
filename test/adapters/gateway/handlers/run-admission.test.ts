/**
 * T-423 — 지운 프로젝트의 세션 키로 온 실행 요청은 run 없이 거부된다 (design §5 C1~C3).
 */
import { describe, expect, it, vi } from "vitest";
import { deletedProjectRefusal } from "../../../../src/adapters/gateway/handlers/run-admission.js";
import type { ProjectDeletedBlockedPayload } from "../../../../src/contracts/gateway/payloads.js";

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn().mockReturnThis() };
}

const HANGUL = /[ㄱ-ㆎ가-힣]/;

describe("T-423 deletedProjectRefusal", () => {
  it("C1 미등록 프로젝트의 세션 키 → 거부 응답과 gateway.run.project_deleted 로그", () => {
    const logger = makeLogger();
    const isProjectRegistered = vi.fn((id: string) => id !== "news");
    const result = deletedProjectRefusal("project:news:cli:main", { isProjectRegistered, locale: "ko" }, logger as never);

    const expected: Pick<ProjectDeletedBlockedPayload, "ok" | "reason" | "projectId"> = {
      ok: false,
      reason: "project-deleted",
      projectId: "news",
    };
    expect(result).toMatchObject(expected);
    expect(result?.text).toContain("news");
    expect(result?.text).toContain("/project use");
    expect(isProjectRegistered).toHaveBeenCalledWith("news");
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "gateway.run.project_deleted",
      expect.objectContaining({ projectId: "news" }),
    );
  });

  it("C1 대소문자·공백이 다른 키도 저장될 키로 읽어 거부한다", () => {
    const logger = makeLogger();
    const result = deletedProjectRefusal(
      "  Project:News:cli:main ",
      { isProjectRegistered: () => false, locale: "ko" },
      logger as never,
    );
    expect(result).toMatchObject({ reason: "project-deleted", projectId: "news" });
  });

  it("C2 ① 등록된 프로젝트 → 통과, 로그 없음", () => {
    const logger = makeLogger();
    const result = deletedProjectRefusal(
      "project:news:cli:main",
      { isProjectRegistered: () => true, locale: "ko" },
      logger as never,
    );
    expect(result).toBeUndefined();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("C2 ② 판정 주입 없음 → 통과, 로그 없음", () => {
    const logger = makeLogger();
    expect(deletedProjectRefusal("project:news:cli:main", undefined, logger as never)).toBeUndefined();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("C2 ③ 프로젝트 키로 읽히지 않는 키 → 판정하지 않고 통과", () => {
    const logger = makeLogger();
    const isProjectRegistered = vi.fn(() => false);
    for (const key of ["s1", "cli:main", "project:news", "project: :a", undefined]) {
      expect(deletedProjectRefusal(key, { isProjectRegistered, locale: "ko" }, logger as never)).toBeUndefined();
    }
    expect(isProjectRegistered).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("C3 문구는 설정 언어를 따른다 — ko·en 모두 이름이 들어가고 en 에는 한글이 없다", () => {
    const logger = makeLogger();
    const ko = deletedProjectRefusal("project:news:main", { isProjectRegistered: () => false, locale: "ko" }, logger as never);
    const en = deletedProjectRefusal("project:news:main", { isProjectRegistered: () => false, locale: "en" }, logger as never);
    expect(ko?.text).toContain("news");
    expect(ko?.text).toMatch(HANGUL);
    expect(en?.text).toContain("news");
    expect(en?.text).toContain("/project use");
    expect(en?.text).not.toMatch(HANGUL);
    expect(en?.text).not.toBe(ko?.text);
  });
});
