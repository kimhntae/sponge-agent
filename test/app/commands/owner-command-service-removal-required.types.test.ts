/**
 * test/app/commands/owner-command-service-removal-required.types.test.ts
 *
 * **`removeProject` 를 빠뜨린 소유자 명령 서비스 조립은 컴파일되지 않는다**를 타입 수준에서 고정한다(T-547 D6, TY-6).
 * 서비스에는 자기 삭제 경로가 없다 — 조립 실수 하나로 busy 검사·프로세스 내 정리 없이 지우는 길이 열리지 않게.
 *
 * 선례 `session-executor-sandbox-required.types.test.ts` 와 같은 양방향 게이트다:
 * - 필수가 유지되면 → `@ts-expect-error` 가 오류를 삼켜 `pnpm typecheck:test` 가 통과한다
 * - 누가 다시 옵셔널로 되돌리면 → 삼킬 오류가 없어져 "Unused '@ts-expect-error'" 로 typecheck 가 실패한다
 * - 양성 케이스: cron 저장소 3종(D7)은 선택값으로 남는다 — 빠뜨려도 컴파일된다. 누가 필수로 올리면 그 줄이 오류가 된다
 *
 * 아래 값들은 **실행되지 않는다.** 타입만 보면 되고, 그래서 런타임 값은 `as never` 로 비운다.
 */
import { describe, it } from "vitest";
import type { OwnerCommandServiceOptions } from "../../../src/app/commands/owner-command-service.js";
import type { createCronScheduler } from "../../../src/app/bootstrap/cron.js";

type CronSchedulerParams = Parameters<typeof createCronScheduler>[0];

const stub = (): never => undefined as never;

function _ty6_withoutRemoveProject(): OwnerCommandServiceOptions {
  // @ts-expect-error TY-6 removeProject 는 필수다 — 없으면 busy 검사 없이 지우는 조립이 컴파일을 통과한다
  return stub() as Omit<OwnerCommandServiceOptions, "removeProject">;
}

function _ty6b_withRemoveProject(): OwnerCommandServiceOptions {
  return { locale: "ko", removeProject: async () => ({ ok: true }) };
}

function _ty6c_cronStoresStayOptional(): CronSchedulerParams {
  return stub() as Omit<CronSchedulerParams, "jobStore" | "watchStore" | "lastRunStore">;
}

void _ty6_withoutRemoveProject;
void _ty6b_withRemoveProject;
void _ty6c_cronStoresStayOptional;

describe("소유자 명령 서비스 — removeProject 필수 (TY-6)", () => {
  it("TY-6 타입 게이트는 이 파일의 @ts-expect-error 가 맡는다 (pnpm typecheck:test)", () => {
  });
});
