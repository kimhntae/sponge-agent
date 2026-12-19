import os from "node:os";
import path from "node:path";
import { resolveCommand } from "../../src/platform/process/resolve-command.js";

const PATH_DIRS = [...new Set((process.env["PATH"] ?? "").split(path.delimiter).filter(Boolean))];

/**
 * 테스트가 띄우는 명령의 절대 경로. PATH에서 처음 발견되는 것이라 이름으로 띄울 때와 같은 바이너리다. 없으면 이름 그대로다
 * (실행 시 오류로 드러난다).
 *
 * 왜 이름으로 띄우지 않나: node는 이름으로 띄운 명령을 PATH 항목마다 실행을 시도하며 찾고, macOS는 빗나간 시도마다 보안 검사를
 * 붙인다. 검사는 기계 전체가 한 줄로 서서 받으므로 `git`·`ps` 를 몰아 부르면 다른 테스트의 node 기동까지 수십 초 묶인다(T-1965).
 * `test/tooling/spawn-by-name.test.ts` 가 이름으로 띄우는 호출을 막는다.
 *
 * 상대 항목은 빼고 찾는다: `pnpm exec`(=`pnpm vitest`)가 PATH 맨 앞에 `./node_modules/.bin` 을 넣는데, `resolveCommand` 는 상대 항목을
 * 먼저 만나면 이름을 그대로 준다. 테스트가 띄우는 도구는 거기 없으므로 건너뛰어도 같은 바이너리다.
 */
export function resolveBin(tool: string): string {
  return resolveCommand(tool, PATH_DIRS.filter((d) => path.isAbsolute(d)).join(path.delimiter));
}

/** 자주 쓰는 명령 — 파일을 불러올 때 한 번 찾는다. */
export const BIN = { git: resolveBin("git"), bash: resolveBin("bash"), node: resolveBin("node") };

/**
 * 자식 프로세스에 넘기는 PATH — 스크립트가 안에서 띄우는 `git`도 같은 탐색 비용을 내므로 항목을 줄인다.
 * 순서는 원래 PATH 그대로라 같은 바이너리가 잡힌다: `BIN`이 발견된 디렉토리만 남기고, 스크립트가 쓰는
 * 기본 도구(`awk`·`sed`·`sort`)를 위해 `/usr/bin`·`/bin`을 끝에 보장한다.
 */
function trimmedPath(): string {
  const keep = new Set(Object.values(BIN).map((bin) => path.dirname(bin)));
  const ordered = PATH_DIRS.filter((d) => keep.has(d));
  for (const d of ["/usr/bin", "/bin"]) if (!ordered.includes(d)) ordered.push(d);
  return ordered.join(path.delimiter);
}

/** 사용자·시스템 git 설정과 격리된 환경 — 작성자는 고정, 전역 설정은 읽지 않는다. */
export const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  PATH: trimmedPath(),
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
  HOME: os.tmpdir(),
};
