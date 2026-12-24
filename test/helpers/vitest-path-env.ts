/**
 * 테스트 프로세스의 `PATH` 에서 상대 항목을 절대 경로로 바꾼다. 설정마다 `import "./test/helpers/vitest-path-env.js";` 한 줄이면
 * vitest 를 어떻게 부르든 워커와 테스트가 띄우는 자식 프로세스가 고친 값을 물려받는다.
 *
 * 왜: `pnpm exec`(= `pnpm vitest`)는 PATH 맨 앞에 `./node_modules/.bin` 을 넣는다(`pnpm run` 은 절대 경로로 넣는다). 제품의
 * `resolveCommand` 는 상대 항목을 먼저 만나면 이름을 그대로 돌려주므로 Gateway 가 기동하며 부르는 `git` 이 이름으로 뜨고, node 는
 * PATH 항목마다 실행을 시도한다. macOS 는 시도마다 보안 검사(syspolicyd)를 붙이고 기계 전체가 한 줄로 받는다 — e2e 네 파일에
 * 검사가 70건에서 2,143건으로 늘고, 그 줄 뒤에 선 Gateway 는 시작도 못 한 채 기동 대기 한도를 넘겼다(T-2194, 앞선 일은 T-1965).
 *
 * 지우지 않고 바꾸는 이유: vitest 를 부른 폴더에서 찾던 것과 같은 폴더, 같은 순서로 남는다.
 */
import path from "node:path";

/** `searchPath` 의 상대 항목을 `cwd` 기준 절대 경로로. 빈 항목은 `cwd` 다(OS 의 뜻 그대로). 절대 항목은 글자 그대로 둔다. */
export function absolutePathEntries(searchPath: string, cwd: string): string {
  return searchPath
    .split(path.delimiter)
    .map((entry) => (path.isAbsolute(entry) ? entry : path.resolve(cwd, entry)))
    .join(path.delimiter);
}

const inherited = process.env["PATH"];
if (inherited !== undefined) process.env["PATH"] = absolutePathEntries(inherited, process.cwd());
