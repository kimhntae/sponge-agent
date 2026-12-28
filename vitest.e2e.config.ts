import { defineConfig } from "vitest/config";
import "./test/helpers/vitest-path-env.js";
import "./test/helpers/vitest-secret-env.js";
import { vitestWorkers } from "./test/helpers/vitest-workers.js";

export default defineConfig({
  test: {
    include: ["src/**/*.e2e.test.ts", "test/**/*.e2e.test.ts", "test/e2e/**/*.test.ts"],
    // vm 컨텍스트에서 돌아 Node 내장(`fs` 등)이 던지는 오류는 `instanceof Error`가 아니다 — 오류 종류는 `.code`로 판정한다.
    pool: "vmForks",
    // 로컬 4 · CI 2. 동시 기동 경쟁(SL-3)을 별도 파일로 뺀 뒤 로컬 전체 실행이 워커 4 에서 212~218초, 2 에서 265~301초였다
    // (2026-12-02, 12코어 macOS·AC 전원, 번갈아 각 3회, 시작 1분 부하 3.2~3.6). 그 전에는 가장 긴 파일 하나가 전체 시간을 정해
    // 2·4·6 이 같았다(2026-11-26). CI 기계에서는 재지 않아 2 그대로다. `SPONGE_VITEST_WORKERS` 가 있으면 그 값.
    maxWorkers: vitestWorkers(process.env.SPONGE_VITEST_WORKERS, process.env.CI ? 2 : 4),
    // vmForks 는 끝난 파일의 vm 컨텍스트를 놓지 않아 워커 힙이 파일마다 약 44MB 씩 쌓인다(2026-12-28 실측). 파일이 끝났을 때 힙이 이 값 이상이면
    // 워커를 새로 띄운다. 기본값(총 메모리 ÷ 워커 수)은 Node 힙 한도(CI 약 2GB)보다 커서 교체 전에 OOM 이 났다. 1GB 는 그 한도의 절반이고
    // CI 워커 2 를 곱해도 약 2GB 라 러너 메모리(힙 한도로 미루어 약 8GB) 안에 든다.
    vmMemoryLimit: "1GB",
    testTimeout: 120_000,
    // Processes the tests spawn (`bin/sponge.js` runs `node --import tsx`) must not read or write the shared tsx transform cache:
    // tsx lists the whole cache directory at start-up and scans it for every module, so a cache grown by many worktrees slows every spawn.
    env: { TSX_DISABLE_CACHE: "1" },
    setupFiles: ["test/setup.ts"],
    unstubEnvs: true,
    unstubGlobals: true,
    // ink 를 이 풀에서 불러오게 하는 우회(T-1684). ink 의 의존 `cli-boxes` 가 `import … from './boxes.json' with {type: 'json'}` 을
    // 쓰는데, vitest 4.1.12 의 vm 실행기(`dist/chunks/vm.*.js` 의 `EsmExecutor.loadEsModule`)는 외부 패키지의 `.json` 을
    // `context` 없이 `SyntheticModule` 로 만든다 — 메인 컨텍스트 모듈이라 vm 안의 ink 가 링크할 때
    // `Linked modules must use the same context` 로 실패한다. 둘 다 vite 가 변환하면 JSON 이 vite 의 ESM 이 돼 그 경로를 타지 않는다
    // (`cli-boxes` 만 넣으면 외부로 도는 ink 가 부르는 쪽은 그대로라 안 풀린다).
    // 회수 조건: vitest 의 그 `SyntheticModule` 이 `context` 를 받으면(같은 파일의 코어·CJS 모듈처럼) 이 줄을 지운다 —
    // `test/e2e/cli-repl-assembly.e2e.test.ts` 의 Ink 프레임 케이스가 지운 뒤에도 통과하는지로 확인한다.
    server: { deps: { inline: ["ink", "cli-boxes"] } },
  },
});
