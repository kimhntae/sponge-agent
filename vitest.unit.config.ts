import { configDefaults, defineConfig } from "vitest/config";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "./test/helpers/vitest-path-env.js";
import "./test/helpers/vitest-secret-env.js";
import { unitRerunTriggers } from "./test/helpers/vitest-rerun-triggers.js";
import { cappedDefaultWorkers, vitestWorkers } from "./test/helpers/vitest-workers.js";

/**
 * 느린 도구 스크립트 테스트 목록 — 원본은 `vitest.tooling.config.ts` 의 `TOOLING_SCRIPT_TESTS`. 공개 저장소로 내보낸 트리에는 그 설정도
 * `test/tooling` 도 없으므로(내보내기 허용 목록이 뺀다) 있을 때만 읽는다.
 * import 하지 않고 글자로 읽는다 — vitest 는 설정을 묶으며 동적 import 의 문자열 경로까지 풀어서, 파일이 없는 공개 트리에서는
 * 조건과 상관없이 설정 로드가 멈춘다. 로컬 CI(`ci-local.sh` 의 `tooling_tests`)도 같은 방식으로 읽는다.
 * 파일이 있는데 목록을 못 찾으면 느린 테스트가 `pnpm test` 에 조용히 섞이므로 멈춘다.
 */
function toolingScriptTests(): string[] {
  const file = "vitest.tooling.config.ts";
  if (!fs.existsSync(file)) return [];
  const block = /TOOLING_SCRIPT_TESTS = \[([^\]]*)\]/.exec(fs.readFileSync(file, "utf8"))?.[1];
  const tests = block?.match(/test\/tooling\/[^"]+\.test\.ts/g) ?? [];
  if (tests.length === 0) throw new Error(`${file} 에서 TOOLING_SCRIPT_TESTS 목록을 읽지 못했다`);
  return tests;
}

const TOOLING_SCRIPT_TESTS = toolingScriptTests();

// 기본값은 tooling 설정과 같은 상한, `SPONGE_VITEST_WORKERS` 가 있으면 그 값(test/helpers/vitest-workers.ts).
const maxWorkers = vitestWorkers(process.env.SPONGE_VITEST_WORKERS, cappedDefaultWorkers(os.cpus().length, process.env.CI));

const E2E = ["src/**/*.e2e.test.ts", "test/**/*.e2e.test.ts", "test/e2e/**/*.test.ts"];

/**
 * 모듈 레지스트리를 건드리는 테스트 파일 — 이 파일들만 파일마다 새 프로세스에서 돈다.
 *
 * 나머지는 워커 안에서 모듈을 공유한다(shared 프로젝트의 `isolate: false`). 파일마다 프로세스를 띄우고 모듈 그래프를 다시 읽는
 * 비용이 테스트 실행 자체보다 커서다. 대신 `vi.mock`은 워커의 모듈 캐시에 남아 뒤따르는 파일을 오염시키므로
 * (또는 앞 파일이 읽어 둔 실제 모듈 때문에 mock이 먹지 않으므로) 그런 파일은 소스를 읽어 자동으로 가른다 —
 * 목록을 손으로 두면 새 `vi.mock`이 조용히 순서 의존 실패를 만든다.
 */
const MODULE_MOCK = /\bvi\.(mock|doMock|resetModules|importActual|importMock)\(/;

function findModuleMockTests(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) walk(rel);
      else if (entry.name.endsWith(".test.ts") && MODULE_MOCK.test(fs.readFileSync(rel, "utf8"))) out.push(rel);
    }
  };
  for (const root of ["src", "test"]) walk(root);
  return out;
}

const isolatedTests = findModuleMockTests();

export default defineConfig({
  test: {
    // 격리 여부는 프로젝트마다 `isolate`로 정한다(Vitest 4 — 3의 `poolOptions.<pool>.isolate`는 없어졌고 무시된다).
    // 두 프로젝트는 같은 풀을 쓴다. 풀을 갈랐던 것은 Vitest 3에서 격리를 풀 단위로만 정할 수 있어서였다.
    pool: "forks",
    maxWorkers,
    testTimeout: 30_000,
    // Processes the tests spawn (`bin/sponge.js` runs `node --import tsx`) must not read or write the shared tsx transform cache:
    // tsx lists the whole cache directory at start-up and scans it for every module, so a cache grown by many worktrees slows every spawn.
    env: { TSX_DISABLE_CACHE: "1" },
    setupFiles: ["test/setup.ts"],
    unstubEnvs: true,
    unstubGlobals: true,
    // 이 중 하나가 바뀌면 `--changed` 도 전체를 돈다(로컬 CI·구현 단계 명령). 선택기는 프로젝트가 아니라 루트의 이 값을 읽는다.
    forceRerunTriggers: [...configDefaults.forceRerunTriggers, ...unitRerunTriggers(import.meta.dirname)],
    projects: [
      {
        extends: true,
        test: {
          name: "shared",
          include: ["src/**/*.test.ts", "test/**/*.test.ts"],
          exclude: [...E2E, ...TOOLING_SCRIPT_TESTS, ...isolatedTests],
          isolate: false,
        },
      },
      {
        extends: true,
        test: {
          name: "isolated",
          include: isolatedTests,
          exclude: [...E2E, ...TOOLING_SCRIPT_TESTS],
          isolate: true,
        },
      },
    ],
    coverage: {
      provider: "v8",
      reportsDirectory: ".coverage/unit",
      include: ["src/**/*.ts"],
      exclude: [
        "src/**/*.test.ts",
        "src/**/*.e2e.test.ts",
        "src/entrypoints/**/*",
      ],
      thresholds: {
        lines: 70,
        functions: 70,
        branches: 55,
        statements: 70,
      },
    },
  },
});
