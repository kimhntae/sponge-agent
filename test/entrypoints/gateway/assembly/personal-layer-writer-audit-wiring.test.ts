/**
 * T-073 T9 — 조립(`assembleState`)이 만든 PersonalLayerWriter 에 logger 가 배선돼 있다.
 *
 * 테스트가 writer 를 직접 만들면 `state.ts` 에서 logger 인자가 빠져도 통과한다. 그래서 조립 결과의 writer 로
 * 교체하고, 조립 logger 에 `component: "personal-layer"` 가 붙은 감사 이벤트가 남는지 본다.
 */
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assembleFoundationRecorded } from "../../../helpers/log-sink.js";
import { assembleState } from "../../../../src/entrypoints/gateway/assembly/state.js";
import { getDefaultConfigPath } from "../../../../src/platform/config/default-paths.js";
import { cleanupDirAsync, makeTempDirAsync } from "../../../helpers/temp-dir.js";

describe("assembleState — 개인층 교체 감사 로그 배선 (T9)", () => {
  const saved = { data: process.env["SPONGE_DATA_DIR"], cwd: process.env["SPONGE_WORKING_DIR"] };
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDirAsync("sponge-personal-audit-wiring-");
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

  it("조립이 만든 writer 로 교체하면 조립 logger 에 personal-layer 컴포넌트의 감사 이벤트가 남는다", async () => {
    const foundation = await assembleFoundationRecorded({ exit: () => undefined, stderr: () => undefined, osLocale: { env: {}, platform: "linux" } });
    const state = await assembleState(
      {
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
      },
    );
    expect(state.projectStore.createProject({ name: "alpha", tone: "concise and natural." }).ok).toBe(true);

    state.personalLayerWriter.replaceFile("alpha", "memory.md", "배선 확인", "distillation");

    const events = foundation.logs().filter((e) => e.event === "project.personal_layer.replaced");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      component: "personal-layer",
      projectId: "alpha",
      file: "memory.md",
      caller: "distillation",
      bytes: Buffer.byteLength("배선 확인", "utf8"),
    });
  });
});
