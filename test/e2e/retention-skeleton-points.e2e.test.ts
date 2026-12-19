/**
 * 보존 정리가 끝난 세션의 복구 지점을 치운다(T-1749) — 실제 Gateway 조립 e2e.
 *
 * 살아 있는 세션 목록은 잡의 재료보다 뒤에 만들어지는 세션 실행기에서 셀로 읽는다. 셀이 비면 잡은 경고만 남기고
 * 아무것도 치우지 않으므로, 이 배선이 빠진 것은 단위 테스트로 안 보인다. 실행 기록이 없는 첫 기동은 놓친 회차를
 * 바로 돌리므로, 이전 기동의 세션이 남긴 지점이 그 회차에서 사라지는지 본다.
 */
import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { getDefaultDataDir } from "../../src/platform/config/default-paths.js";
import { skeletonPointFolderName } from "../../src/platform/projects/skeleton-restore-point.js";
import { ProjectStore } from "../../src/platform/projects/store.js";
import { boot } from "../helpers/gateway-boot.js";

it("SKP-32 기동 직후의 보존 정리가 이전 기동의 세션이 남긴 복구 지점을 지운다", async () => {
  let point = "";
  const app = await boot(
    {},
    {
      prepare: () => {
        const dataDir = getDefaultDataDir();
        expect(new ProjectStore({ dataDir }).createProject({ name: "alpha", tone: "concise and natural." }).ok).toBe(true);
        const points = dataLayout(dataDir).projectState("alpha").skeletonRestoreDir;
        point = path.join(points, skeletonPointFolderName("project:alpha:cli:earlier"));
        fs.mkdirSync(point, { recursive: true });
        fs.writeFileSync(path.join(point, "memory.md"), "m");
      },
    },
  );
  try {
    const events = (name: string) => app.logs().filter((entry) => entry.event === name);
    await vi.waitFor(
      () => expect(events("system_jobs.run.completed").filter((e) => e["job"] === "state-retention")).toHaveLength(1),
      { timeout: 10_000 },
    );
    expect(fs.existsSync(point)).toBe(false);
    expect(events("system_jobs.retention.removed").filter((e) => e["rule"] === "skeleton-points")).toEqual([
      expect.objectContaining({ projectId: "alpha", count: 1 }),
    ]);
    expect(events("system_jobs.retention.scope_failed")).toEqual([]);
  } finally {
    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
    app.cleanup();
  }
});
