/**
 * bash 레지스트리의 사전 점검 실행(`executeProbe`) — 경로 판정만 돌고 셸은 돌지 않는다.
 * run 20261025_cron-check-bash-gate §5 CB-14~CB-18 (D1·D2, 명세 PM-25).
 */
import { afterEach, describe, expect, it } from "vitest";
import { createBashTool } from "../../../../src/adapters/tools/bash/persistent-registry.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import type { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { BashPermissionGate } from "../../../../src/adapters/tools/bash/permission-gate.js";
import { PROBE_RESULT } from "../../../../src/adapters/tools/probe-result.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import type { ToolDenial } from "../../../../src/contracts/tools/registry.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";

const signal = new AbortController().signal;

describe("PersistentBashToolRegistry — executeProbe (CB-14~CB-18)", () => {
  let f: SharedZoneFixture;
  afterEach(() => f?.cleanup());

  /** 대역 매니저 — 영속 셸·한 번짜리 실행 호출을 센다. 경계는 실제 해석기가 예약 실행 축으로 만든다. */
  function harness() {
    f = makeSharedZoneFixture();
    const boundary = f.boundary({ trust: "deferred-owner" });
    const kernel: KernelSandbox = { backend: "macos-seatbelt", spec: boundary.spec };
    const shellRuns: string[] = [];
    const onceRuns: string[] = [];
    let created = 0;
    const logger = new InMemoryStructuredLogger();
    const manager = {
      getOrCreate: () => {
        created += 1;
        return {
          cwd: f.projectDir,
          execute: async (command: string) => {
            shellRuns.push(command);
            return { stdout: "ran", stderr: "", exitCode: 0, cwd: f.projectDir };
          },
        };
      },
      consumeBoundaryRestart: () => false,
      consumeWithdrawnRestart: () => false,
      consumeEndedRestart: () => false,
      consumeClosedRestart: () => false,
      runOnce: async (_k: KernelSandbox, command: string) => {
        onceRuns.push(command);
        return { stdout: "once", stderr: "", exitCode: 0, cwd: f.projectDir };
      },
    } as unknown as PersistentShellManager;
    const ctx: ChannelContext = {
      channelId: f.sessionKey,
      channelType: "cli",
      sessionKey: f.sessionKey,
      isOwner: false,
      workspaceRoot: f.projectDir,
      sandbox: boundary.spec,
      pathGrants: boundary.grants,
    };
    const registry = new CompositeToolRegistry([createBashTool({
      manager,
      permissionGate: new BashPermissionGate({ homeDir: f.homeDir }),
      workingDir: f.projectDir,
      sessionKey: f.sessionKey,
      getSessionKernel: () => kernel,
      getChannelContext: () => ctx,
      logger,
    })]);
    const denials: ToolDenial[] = [];
    const hooks = { onDenied: (d: ToolDenial) => denials.push(d) };
    return { registry, shellRuns, onceRuns, logger, denials, hooks, created: () => created };
  }

  it("PM-25 CB-14 거부되는 명령 — 프로브는 거부하고 셸은 0회·bash.exec.start 0건", async () => {
    const h = harness();
    const input = { command: `echo hi >> ${f.projectDir}/PROJECT.md` };
    const probe = await h.registry.executeProbe("bash", input, signal);
    expect(String(probe).startsWith("[DENIED by permission mode:")).toBe(true);
    expect(h.shellRuns).toEqual([]);
    expect(h.onceRuns).toEqual([]);
    expect(h.created()).toBe(0);
    expect(h.logger.snapshot().filter((e) => e.event === "bash.exec.start")).toEqual([]);
  });

  // T-1109 (user decisions 2·6, 2026-11-08): the pre-check keeps the refusal, the real run leaves the
  // instruction-file write to the kernel, which refuses it (`deferred-kernel` DK tests).
  it("PM-25 CB-14b 같은 명령의 실제 실행은 게이트가 커널에 맡겨 셸로 간다 — 점검만 거부한다", async () => {
    const h = harness();
    const input = { command: `echo hi >> ${f.projectDir}/PROJECT.md` };
    const real = await h.registry.executeTool("bash", input, signal, h.hooks);
    expect(String(real)).toContain("ran");
    expect(h.shellRuns).toEqual([input.command]);
    expect(h.denials).toEqual([]);
  });

  it("PM-25 CB-15 bash executeProbe 는 실행과 같은 write-instruction 거부 — onDenied 정확히 1회", async () => {
    const h = harness();
    await h.registry.executeProbe("bash", { command: `echo hi >> ${f.projectDir}/PROJECT.md` }, signal, h.hooks);
    expect(h.denials).toEqual([{ layer: "bash-permission", rule: "write-instruction" }]);
  });

  it("CB-16 집 안 일반 파일 쓰기 — PROBE_RESULT 표식, onDenied 0회, 셸 0회", async () => {
    const h = harness();
    const result = await h.registry.executeProbe("bash", { command: `echo hi >> ${f.projectDir}/notes.txt` }, signal, h.hooks);
    expect(result).toBe(PROBE_RESULT);
    expect(h.denials).toEqual([]);
    expect(h.shellRuns).toEqual([]);
    expect(h.created()).toBe(0);
  });

  it("CB-18 평소 executeTool — 거부는 기존 문장+onDenied 1회·셸 0회, 허용은 셸 1회·onDenied 0회, hooks 없어도 결과 같다", async () => {
    const h = harness();
    // An outside path with no approval surface stays refused by the real run's gate (the instruction-file write
    // this case used is left to the kernel since T-1109 — CB-14b).
    const denied = { command: `cat ${f.tmp}/outside.txt` };
    const allowed = { command: "echo hi" };

    const deniedWith = await h.registry.executeTool("bash", denied, signal, h.hooks);
    expect(String(deniedWith).startsWith("[DENIED by permission mode:")).toBe(true);
    expect(h.denials).toEqual([{ layer: "bash-permission", rule: "outside" }]);
    expect(h.shellRuns).toEqual([]);
    const deniedWithout = await h.registry.executeTool("bash", denied, signal);
    expect(deniedWithout).toBe(deniedWith);

    const allowedWith = await h.registry.executeTool("bash", allowed, signal, h.hooks);
    expect(h.shellRuns).toEqual(["echo hi"]);
    expect(h.denials).toHaveLength(1);
    const allowedWithout = await h.registry.executeTool("bash", allowed, signal);
    expect(allowedWithout).toBe(allowedWith);
    expect(h.shellRuns).toEqual(["echo hi", "echo hi"]);
  });
});

/**
 * 점검이 셸 위치를 따라가 상대 쓰기 대상을 같은 게이트에 넘긴다 — run 20261026_cron-check-relative-write §5
 * R1~R10 (T-189 D2·D3·D4·D6). 실제 run(`executeTool`) 의 게이트 입력은 그대로다.
 */
describe("PersistentBashToolRegistry — 점검의 상대 쓰기 대상 (CB-19~CB-28)", () => {
  let f: SharedZoneFixture;
  afterEach(() => f?.cleanup());

  function harness(options: { work?: boolean; spyGate?: boolean } = {}) {
    f = makeSharedZoneFixture();
    const boundary = f.boundary({ trust: "deferred-owner" });
    const kernel: KernelSandbox = { backend: "macos-seatbelt", spec: boundary.spec };
    const workingDir = options.work ? `${f.projectDir}/work` : f.projectDir;
    const shellRuns: string[] = [];
    const logger = new InMemoryStructuredLogger();
    const manager = {
      getOrCreate: () => ({
        cwd: workingDir,
        execute: async (command: string) => {
          shellRuns.push(command);
          return { stdout: "ran", stderr: "", exitCode: 0, cwd: workingDir };
        },
      }),
      consumeBoundaryRestart: () => false,
      consumeWithdrawnRestart: () => false,
      consumeEndedRestart: () => false,
      consumeClosedRestart: () => false,
      runOnce: async () => ({ stdout: "once", stderr: "", exitCode: 0, cwd: workingDir }),
    } as unknown as PersistentShellManager;
    let runId: string | undefined = "run-A";
    const ctx = (): ChannelContext => ({
      channelId: f.sessionKey,
      channelType: "cli",
      sessionKey: f.sessionKey,
      isOwner: false,
      workspaceRoot: f.projectDir,
      sandbox: boundary.spec,
      pathGrants: boundary.grants,
      ...(runId === undefined ? {} : { runId }),
    });
    const realGate = new BashPermissionGate({ homeDir: f.homeDir });
    const gateInputs: unknown[] = [];
    const permissionGate = options.spyGate
      ? {
          checkTool: async (...args: Parameters<BashPermissionGate["checkTool"]>) => {
            gateInputs.push(args[1]);
            return realGate.checkTool(...args);
          },
        }
      : realGate;
    const registry = new CompositeToolRegistry([createBashTool({
      manager,
      permissionGate,
      workingDir,
      sessionKey: f.sessionKey,
      getSessionKernel: () => kernel,
      getChannelContext: ctx,
      logger,
    })]);
    const denials: ToolDenial[] = [];
    const hooks = { onDenied: (d: ToolDenial) => denials.push(d) };
    const probe = (command: string) => registry.executeProbe("bash", { command }, signal, hooks);
    const setRunId = (id: string | undefined): void => {
      runId = id;
    };
    return { registry, probe, denials, hooks, shellRuns, logger, gateInputs, setRunId };
  }

  it("PM-15 PM-25 CB-19 상대 printf >> memory.md 는 실제 판정과 같은 write-personal 로 막힌다(T-197) — 셸 0회·bash.exec.start 0건", async () => {
    const h = harness();
    const result = await h.probe("printf x >> memory.md");
    expect(String(result).startsWith("[DENIED by permission mode:")).toBe(true);
    expect(h.denials).toEqual([{ layer: "bash-permission", rule: "write-personal" }]);
    expect(h.shellRuns).toEqual([]);
    expect(h.logger.snapshot().filter((e) => e.event === "bash.exec.start")).toEqual([]);
  });

  it("PM-25 CB-20 cd <집> && echo hi >> PROJECT.md — 시작 위치와 달라도 write-instruction", async () => {
    const h = harness({ work: true });
    await h.probe(`cd ${f.projectDir} && echo hi >> PROJECT.md`);
    expect(h.denials).toEqual([{ layer: "bash-permission", rule: "write-instruction" }]);
  });

  it("CB-21 같은 점검 run 의 앞선 호출의 cd 를 따라간다", async () => {
    const h = harness({ work: true });
    await h.probe(`cd ${f.projectDir}`);
    await h.probe("printf x >> memory.md");
    expect(h.denials).toEqual([{ layer: "bash-permission", rule: "write-personal" }]);
  });

  it("CB-21 대조 — 앞선 cd 가 없으면 시작 위치(<집>/work) 기준이라 거부 없음", async () => {
    const h = harness({ work: true });
    await h.probe("printf x >> memory.md");
    expect(h.denials).toEqual([]);
  });

  it("CB-22 run id 가 바뀌면 시작 위치에서 다시 — 앞선 run 의 cd 가 다음 run 을 바꾸지 않는다", async () => {
    const h = harness({ work: true });
    await h.probe(`cd ${f.projectDir}`);
    h.setRunId("run-B");
    await h.probe("printf x >> memory.md");
    expect(h.denials).toEqual([]);
  });

  it("CB-25 run id 가 없으면 호출 사이를 잇지 않는다", async () => {
    const h = harness({ work: true });
    h.setRunId(undefined);
    await h.probe(`cd ${f.projectDir}`);
    await h.probe("printf x >> memory.md");
    expect(h.denials).toEqual([]);
  });

  it("CB-24 따라가지 못한 cd 뒤에는 풀지 않고, 리터럴 절대경로 cd 로 되찾는다", async () => {
    const h = harness();
    await h.probe('cd "$D"');
    await h.probe("printf x >> memory.md");
    expect(h.denials).toEqual([]);
    await h.probe(`cd ${f.projectDir} && printf x >> memory.md`);
    expect(h.denials).toEqual([{ layer: "bash-permission", rule: "write-personal" }]);
  });

  it("CB-27 executeTool 은 대상을 넘기지 않고, 점검 위치에도 닿지 않는다", async () => {
    const h = harness({ work: true, spyGate: true });
    await h.registry.executeTool("bash", { command: `cd ${f.projectDir}` }, signal, h.hooks);
    await h.registry.executeTool("bash", { command: "printf x >> memory.md" }, signal, h.hooks);
    expect(h.gateInputs).toEqual([
      { command: `cd ${f.projectDir}`, leaveToKernel: "macos-seatbelt" },
      { command: "printf x >> memory.md", leaveToKernel: "macos-seatbelt" },
    ]);
    await h.probe("printf x >> memory.md");
    expect(h.denials).toEqual([]);
  });

  it("PM-25 CB-23 집 안 일반 파일 상대 쓰기 — PROBE_RESULT 표식, onDenied 0, 셸 0", async () => {
    const h = harness();
    expect(await h.probe("echo a >> notes.md")).toBe(PROBE_RESULT);
    expect(h.denials).toEqual([]);
    expect(h.shellRuns).toEqual([]);
  });

  it("CB-28 모델 입력의 probeWriteTargets 는 게이트에 닿지 않는다", async () => {
    const h = harness({ spyGate: true });
    const input = { command: "true", probeWriteTargets: [`${f.projectDir}/memory.md`] };
    await h.registry.executeTool("bash", input, signal, h.hooks);
    await h.registry.executeProbe("bash", input, signal, h.hooks);
    // The real run's input carries only what the registry sets (T-1109 `leaveToKernel`); the pre-check none.
    expect(h.gateInputs).toEqual([{ command: "true", leaveToKernel: "macos-seatbelt" }, { command: "true" }]);
    expect(h.denials).toEqual([]);
  });

  it("PM-12 CB-26 점검의 상대 경로 읽기는 풀지 않는다 — onDenied 0", async () => {
    const h = harness();
    await h.probe("cat memory.md");
    await h.probe("cat ../news/x");
    expect(h.denials).toEqual([]);
  });

  // T-1258 §5 P1: the pre-check and the real run narrow the input with the same contract parser.
  it("P1 틀린 입력 — executeTool·executeProbe 둘 다 invalidInputText 문장의 TypeError, 셸 0회", async () => {
    const h = harness();
    for (const run of [
      () => h.registry.executeTool("bash", { command: 1 }, signal),
      () => h.registry.executeProbe("bash", { command: 1 }, signal),
    ]) {
      const err = await run().then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(TypeError);
      expect(String((err as Error).message)).toMatch(/^bash: invalid input — \/command: /);
    }
    expect(h.shellRuns).toEqual([]);
  });
});
