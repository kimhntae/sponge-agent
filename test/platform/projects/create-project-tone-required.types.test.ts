/**
 * test/platform/projects/create-project-tone-required.types.test.ts
 *
 * **tone 을 빠뜨린 프로젝트 생성은 컴파일되지 않는다**를 타입 수준에서 고정한다. 기본 말투는
 * `core/projects/project-seed-text.ts` 한 곳이고, 아래 층에는 폴백이 없다.
 *
 * 선례 `owner-command-service-removal-required.types.test.ts` 와 같은 양방향 게이트다:
 * - 필수가 유지되면 → `@ts-expect-error` 가 오류를 삼켜 `pnpm typecheck:test` 가 통과한다
 * - 누가 다시 옵셔널로 되돌리면 → 삼킬 오류가 없어져 "Unused '@ts-expect-error'" 로 typecheck 가 실패한다
 *
 * 아래 함수들은 **실행되지 않는다.**
 */
import { describe, it } from "vitest";
import type { ProjectStore } from "../../../src/platform/projects/store.js";
import type { renderProjectMd } from "../../../src/platform/projects/templates.js";

type CreateParams = Parameters<ProjectStore["createProject"]>[0];
type RenderParams = Parameters<typeof renderProjectMd>[0];

function _createWithoutTone(): CreateParams {
  // @ts-expect-error tone 은 필수다 — 없으면 말투를 정하지 않은 생성이 컴파일을 통과한다
  return { name: "daily" };
}

function _renderWithoutTone(): RenderParams {
  // @ts-expect-error tone 은 필수다 — 템플릿은 기본 말투를 고르지 않는다
  return { name: "daily" };
}

function _withTone(): [CreateParams, RenderParams] {
  return [
    { name: "daily", tone: "t" },
    { name: "daily", tone: "t" },
  ];
}

void _createWithoutTone;
void _renderWithoutTone;
void _withTone;

describe("프로젝트 생성 — tone 필수", () => {
  it("타입 게이트는 이 파일의 @ts-expect-error 가 맡는다 (pnpm typecheck:test)", () => {
  });
});
