/**
 * test/helpers/project-removal.ts
 *
 * `OwnerCommandService` 의 `removeProject` 는 필수다(T-547 D6) — 서비스에는 자기 삭제 경로가 없다.
 * 테스트 조립이 넘길 대역 두 가지:
 *
 * - `noopRemoval` — 아무것도 하지 않는 빈 구현. 삭제까지 가지 않는 테스트(또는 폴더가 그대로 남는지 보는 테스트)용.
 * - `storeRemoval(store)` — 저장소의 `deleteProject`(폴더 이동만)로 위임한다. 예전 "removeProject 없음" 분기와
 *   같은 동작이라, 그 분기에 기대던 테스트가 기대값 그대로 돈다. busy 검사·프로세스 내 정리는 없다 —
 *   그것은 운영 구현(`app/projects/project-removal.ts`)의 몫이고 그 테스트가 따로 본다.
 */
import type { ProjectRemoval } from "../../src/contracts/commands/owner-commands.js";

export const noopRemoval: ProjectRemoval = async () => ({ ok: true });

export function storeRemoval(store: {
  deleteProject(name: string): { ok: true; archivedTo?: string } | { ok: false; reason: string };
}): ProjectRemoval {
  return async (name) => {
    const result = store.deleteProject(name);
    return result.ok ? result : { ok: false, kind: "failed", reason: result.reason };
  };
}
