/** 승인 조립이 만든 셸 관리자가 받은 `git` 폴더를 쓴다 (T-2331 WR-2·WR-4). 셸은 가짜 `git` 의 자리만 묻고 실행하지 않는다. */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { assembleApprovals } from "../../../../src/entrypoints/gateway/assembly/approvals.js";
import { createLateBound } from "../../../../src/entrypoints/gateway/assembly/late-bound.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { describeKernel, machineKernel } from "../../../helpers/kernel-backend.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";

describeKernel("개발 도구 값 → 조립된 셸 (T-2331)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  async function gitSeenWith(gitDir: string | null): Promise<string> {
    const { shellManager } = assembleApprovals(
      {
        logger: new InMemoryStructuredLogger(),
        gatewayWorkingDir: f.projectDir,
        projectStore: {} as never,
        webGrantStore: {} as never,
        channels: { get: () => undefined } as never,
        developerTools: { cacheFile: null, gitDir },
      },
      { gateway: createLateBound() as never, sessionExecutor: createLateBound() as never },
    );
    try {
      const out = await shellManager.runOnce(machineKernel(f.boundary().spec), "command -v git; echo \"$PATH\"", {
        cwd: f.projectDir,
        timeoutMs: 10_000,
        signal: new AbortController().signal,
        env: { PATH: "/usr/bin:/bin" },
      });
      return out.stdout;
    } finally {
      await shellManager.disposeAll();
    }
  }

  it("WR-2 건넨 폴더의 git 이 잡힌다", async () => {
    const gitDir = path.join(f.tmp, "git-core");
    fs.mkdirSync(gitDir);
    fs.writeFileSync(path.join(gitDir, "git"), "#!/bin/sh\n", { mode: 0o755 });
    expect(await gitSeenWith(gitDir)).toBe(`${gitDir}/git\n${gitDir}:/usr/bin:/bin\n`);
  });

  it("WR-4 폴더가 없으면 PATH 는 그대로다", async () => {
    expect((await gitSeenWith(null)).trimEnd().split("\n").at(-1)).toBe("/usr/bin:/bin");
  });
});
