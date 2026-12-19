import path from "node:path";

/** unit 설정 폴더 기준으로, 바뀌면 `vitest --changed` 가 전체를 돌아야 하는 파일. 대부분 아무 테스트도 import 하지 않는다. */
const UNIT_RERUN_FILES = ["vitest.*.config.ts", "pnpm-lock.yaml", "package.json", "test/helpers/vitest-*.ts"];

/**
 * `forceRerunTriggers` 에 더할 패턴 — Vitest 기본값은 담지 않는다(합치는 것은 설정이다). `test/setup.ts` 는 Vitest 가 `setupFiles`
 * 를 스스로 더하므로 여기 없다.
 *
 * 패턴을 `root` 의 절대경로에 붙이는 이유: Vitest 는 바뀐 파일의 절대경로를 picomatch 기본 옵션(`dot: false`)에 대므로, 두 별표로
 * 시작하는 상대 패턴은 점 폴더(`.claude/worktrees/…`) 아래에서 오류 없이 맞지 않는다. 글자로 적은 경로는 맞는다 — 그래서 `root`
 * 의 glob 특수 문자는 무력화한다.
 */
export function unitRerunTriggers(root: string): string[] {
  const literal = root.replace(/[\\*?[\]{}()!+@|^$]/g, "\\$&");
  return UNIT_RERUN_FILES.map((file) => path.posix.join(literal, file));
}
