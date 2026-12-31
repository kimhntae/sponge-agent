/**
 * 저장소의 `src/` 를 통째로 복사하는 단 하나의 자리 (T-2411). `test/tooling/src-tree-copy.test.ts` 가 이 파일 밖의 전체 복사를 막는다.
 *
 * `src/` 는 약 980 파일이다. 테스트마다 복사하고 끝에 지우면 부하에서 정리 훅이 시간을 넘긴다 — 복사본 하나를 `beforeAll` 에서 만들어
 * 같이 쓰고, 테스트가 고친 파일만 끝나면 되돌린다(`test/tooling/page-extractor-launch.test.ts`).
 */
import { cpSync } from "node:fs";
import path from "node:path";

const SRC = path.resolve(import.meta.dirname, "../../src");

/** `src/` 를 `dir/src` 로 복사한다. */
export function copySrcTree(dir: string): void {
  cpSync(SRC, path.join(dir, "src"), { recursive: true });
}
