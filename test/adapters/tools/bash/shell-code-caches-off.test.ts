/**
 * 에이전트 셸에서 끄는 코드 캐시 변수 넷 (T-2345·T-2368, 명세 PM-23). 커널 안의 값은 `temp-code-cache-kernel.test.ts` K-5·K-9 가 본다.
 */
import { mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { childProcessEnv } from "../../../../src/platform/config/env.js";
import { fakeKernel, passThroughSpawner } from "../../../helpers/fake-kernel.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";

const PROBE = `printf '%s\\n' "$TSX_DISABLE_CACHE" "$NODE_DISABLE_COMPILE_CACHE" "$DISABLE_V8_COMPILE_CACHE" "$JITI_FS_CACHE"`;

describe("에이전트 셸의 코드 캐시 끄기", () => {
  let root: string;
  let mgr: PersistentShellManager;
  beforeEach(() => {
    root = realpathSync.native(makeTempDir("sponge-cc-off-"));
  });
  afterEach(async () => {
    await mgr.disposeAll();
    cleanupDir(root);
  });

  const run = async (usable: boolean, command: string): Promise<string> => {
    const own = path.join(root, "own");
    if (usable) mkdirSync(own);
    mgr = new PersistentShellManager({
      workingDir: root,
      agentTemp: { ensure: () => (usable ? own : null), remove: async () => cleanupDir(own) },
      spawnSandboxed: passThroughSpawner(),
    });
    const shell = mgr.getOrCreate("s", { kernel: fakeKernel(), env: { HOME: root, PATH: "/usr/bin:/bin" } });
    return (await shell.execute(command, 10_000, new AbortController().signal)).stdout;
  };

  for (const usable of [true, false]) {
    it(`PM-23 M-8 전용 폴더를 쓸 수 ${usable ? "있을" : "없을"} 때 영속 셸에서 네 변수가 모두 꺼짐 값이다`, async () => {
      expect(await run(usable, PROBE)).toBe("1\n1\n1\nfalse\n");
    });
  }

  it("PM-35 M-9 셸 관리자를 거치지 않는 자식의 환경에는 새 두 변수를 더하지 않는다", async () => {
    await run(true, "true");
    const env = childProcessEnv();
    expect(env).not.toHaveProperty("DISABLE_V8_COMPILE_CACHE");
    expect(env).not.toHaveProperty("JITI_FS_CACHE");
  });
});
