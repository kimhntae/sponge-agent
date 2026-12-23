import { defineConfig } from "vitest/config";
import "./test/helpers/vitest-path-env.js";
import "./test/helpers/vitest-secret-env.js";

/**
 * 실제 launchd 시험(`pnpm test:launchd`) — 배포할 때 공개 저장소의 macOS 러너에서만 돈다(`.github/workflows/launchd.yml`).
 * 다른 곳에서 부르면 `test/launchd/disposable-runner.ts` 가 시작 전에 실패시킨다. `pnpm test`·`pnpm test:e2e` 에는 들지 않는다 —
 * 파일 이름이 `.test.ts` 가 아니다.
 */
export default defineConfig({
  test: {
    include: ["test/launchd/**/*.launchd.ts"],
    pool: "forks",
    // 서비스 라벨이 계정에 하나라 차례로만 돈다.
    maxWorkers: 1,
    fileParallelism: false,
    retry: 0,
    // 가장 긴 시험은 launchd 의 60초 간격을 네 번 기다린다.
    testTimeout: 480_000,
    hookTimeout: 180_000,
    env: { TSX_DISABLE_CACHE: "1" },
    setupFiles: ["test/setup.ts"],
    reporters: ["verbose"],
  },
});
