/**
 * T-1776 — 조립(`assembleState`)이 구조 점검에 준 객체와 내보낸 `declaredMoves` 가 같은 객체다.
 * 확인과 `move_file` 이 그것을 받는지는 `test/tooling/entrypoints/gateway/assembly/session-executor.test.ts` 와 e2e 가 본다.
 */
import fs from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assembleState } from "../../../../src/entrypoints/gateway/assembly/state.js";
import { getDefaultConfigPath } from "../../../../src/platform/config/default-paths.js";
import { assembleFoundationRecorded } from "../../../helpers/log-sink.js";
import { cleanupDirAsync, makeTempDirAsync } from "../../../helpers/temp-dir.js";

describe("assembleState — 구조 점검이 옮긴 것을 알리는 객체 (T-1776)", () => {
  const saved = { data: process.env["SPONGE_DATA_DIR"], cwd: process.env["SPONGE_WORKING_DIR"] };
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDirAsync("sponge-declared-moves-wiring-");
    process.env["SPONGE_DATA_DIR"] = path.join(dir, "data");
    process.env["SPONGE_WORKING_DIR"] = path.join(dir, "work");
    await mkdir(path.dirname(getDefaultConfigPath()), { recursive: true });
  });
  afterEach(async () => {
    if (saved.data === undefined) delete process.env["SPONGE_DATA_DIR"];
    else process.env["SPONGE_DATA_DIR"] = saved.data;
    if (saved.cwd === undefined) delete process.env["SPONGE_WORKING_DIR"];
    else process.env["SPONGE_WORKING_DIR"] = saved.cwd;
    await cleanupDirAsync(dir);
  });

  it("AT-A1 조립된 구조 점검의 적용과 되돌리기가 내보낸 객체의 확인에 쌓인다", async () => {
    const foundation = await assembleFoundationRecorded({ exit: () => undefined, stderr: () => undefined, osLocale: { env: {}, platform: "linux" } });
    const state = await assembleState({
      dataLayoutPaths: foundation.dataLayoutPaths,
      logger: foundation.logger,
      spongeConfig: foundation.spongeConfig,
      injectionScan: foundation.injectionScan,
      hookRegistry: foundation.hookRegistry,
      credentialMonitor: foundation.credentialMonitor,
      globalToolRules: foundation.globalToolRules,
      locale: foundation.locale,
      // Only a run calls the runtime's profile closures; this test runs none.
      profilesAccessor: {} as never,
      installRoot: undefined,
    });
    expect(state.projectStore.createProject({ name: "alpha", tone: "concise and natural." }).ok).toBe(true);
    const source = path.join(state.projectStore.projectDir("alpha"), "docs", "old.md");
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, "old\n");
    const { size, mtimeMs } = fs.statSync(source);
    const written = state.structureReviewStore.writeProposal("alpha", {
      version: 1,
      createdAt: "2026-11-30T00:00:00.000Z",
      shownAt: "2026-11-30T00:00:00.000Z",
      ops: [{ kind: "archive", path: "docs/old.md", reason: "old", source: { kind: "file", size, mtimeMs }, dependsOn: [] }],
    });
    expect(written).toBe(true);

    const watch = state.declaredMoves.begin("alpha");
    state.structureReviewService.apply("alpha");
    const dest = state.structureReviewStore.readApplied("alpha")?.ops[0]?.dest;
    expect(dest).toMatch(/^archive\/.+\/docs\/old\.md$/);
    state.structureReviewService.undo("alpha");
    const told = watch.moves();
    watch.end();

    expect(told.slice(0, 4)).toEqual([
      { kind: "out", path: "docs/old.md", covers: "self" },
      { kind: "in", path: dest },
      { kind: "out", path: dest, covers: "self" },
      { kind: "in", path: "docs/old.md" },
    ]);
    expect(fs.readFileSync(source, "utf8")).toBe("old\n");
  });
});
