import { describe, expect, it } from "vitest";
import { createBashTool } from "../../../../src/adapters/tools/bash/persistent-registry.js";
import type { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import type { PermissionGate } from "../../../../src/contracts/permission/types.js";
import type { SkeletonGuard } from "../../../../src/contracts/projects/skeleton-guard.js";
import { allowAllGate } from "../../../helpers/allow-all-gate.js";
import { fakeKernel } from "../../../helpers/fake-kernel.js";
import { StopUnconfirmedError } from "../../../../src/adapters/tools/bash/shared.js";
import { SandboxRefusedError } from "../../../../src/platform/sandbox/spawn-sandboxed.js";

/**
 * bash 도구가 명령 뒤 뼈대 확인(T-1741)을 명령의 모든 끝에서 부르는지 — 정상·0 아닌 종료·한 번 승인·중단·실행 오류.
 * 셸은 가짜 매니저로 대신한다(이 파일이 보는 것은 도구의 갈래뿐이다).
 */
type Output = { stdout: string; stderr: string; exitCode: number; cwd: string };
type Behavior = "ok" | "fail" | "abort" | "error" | "abort-unconfirmed" | "timeout" | "timeout-unconfirmed";

const LINE = "[Notice: skeleton put back]";
const LEFT = "[a process started in this shell could not be confirmed ended and may still be running]";

function fakeManager(behavior: Behavior): PersistentShellManager {
  const produce = async (): Promise<Output> => {
    if (behavior === "abort") throw new DOMException("aborted", "AbortError");
    if (behavior === "error") throw new Error("shell broke");
    const timedOut = new Error("bash command timed out after 9ms");
    if (behavior === "timeout") throw timedOut;
    if (behavior === "timeout-unconfirmed") throw new StopUnconfirmedError(timedOut);
    if (behavior === "abort-unconfirmed") throw new StopUnconfirmedError(new DOMException("aborted", "AbortError"));
    return { stdout: "out", stderr: "", exitCode: behavior === "fail" ? 1 : 0, cwd: "/home" };
  };
  const manager = {
    getOrCreate: () => ({ cwd: "/home", execute: produce }),
    consumeBoundaryRestart: () => false,
    consumeWithdrawnRestart: () => false,
    consumeEndedRestart: () => false,
    consumeClosedRestart: () => false,
    runOnce: produce,
  };
  // The test stands in for the shell manager with the three members the tool calls.
  return manager as unknown as PersistentShellManager;
}

function recordingGuard(line: string) {
  const calls = { before: 0, after: 0 };
  const guard: SkeletonGuard = {
    beforeCommand: () => {
      calls.before += 1;
      return {
        afterCommand: () => {
          calls.after += 1;
          return line;
        },
      };
    },
  };
  return { guard, calls };
}

async function run(options: {
  behavior?: Behavior;
  gate?: PermissionGate;
  guard?: SkeletonGuard;
  listTopLevelFiles?: () => readonly string[];
}): Promise<string> {
  const registry = new CompositeToolRegistry([
    createBashTool({
      manager: fakeManager(options.behavior ?? "ok"),
      workingDir: "/home",
      permissionGate: options.gate ?? allowAllGate(),
      getSessionKernel: () => fakeKernel({ writePaths: ["/home"] }),
      ...(options.guard ? { skeletonGuard: options.guard } : {}),
      ...(options.listTopLevelFiles ? { listTopLevelFiles: options.listTopLevelFiles } : {}),
    }),
  ]);
  return String(await registry.executeTool("bash", { command: "rm memory.md" }, new AbortController().signal));
}

describe("bash 도구 — 명령 뒤 뼈대 확인의 갈래", () => {
  it("B1 정상 종료 — 앞뒤 1회씩, 줄은 낯선 파일 알림 뒤 맨 끝", async () => {
    const { guard, calls } = recordingGuard(LINE);
    let listed = 0;
    const output = await run({ guard, listTopLevelFiles: () => (listed++ === 0 ? [] : ["stray.txt"]) });
    expect(calls).toEqual({ before: 1, after: 1 });
    expect(output.endsWith(`\n${LINE}`)).toBe(true);
    expect(output.indexOf("stray.txt")).toBeGreaterThan(-1);
    expect(output.indexOf("stray.txt")).toBeLessThan(output.indexOf(LINE));
  });

  it("B2 0 아닌 종료도 같다", async () => {
    const { guard, calls } = recordingGuard(LINE);
    const output = await run({ behavior: "fail", guard });
    expect(calls).toEqual({ before: 1, after: 1 });
    expect(output.endsWith(`\n${LINE}`)).toBe(true);
  });

  it("B3 한 번 승인 실행도 같다", async () => {
    const { guard, calls } = recordingGuard(LINE);
    const gate: PermissionGate = { checkTool: async () => ({ verdict: "allow", oneShotWritePaths: ["/tmp/once"] }) };
    const output = await run({ guard, gate });
    expect(calls).toEqual({ before: 1, after: 1 });
    expect(output.endsWith(`\n${LINE}`)).toBe(true);
  });

  it("B4 중단돼도 확인하고 줄을 붙인다", async () => {
    const { guard, calls } = recordingGuard(LINE);
    const output = await run({ behavior: "abort", guard });
    expect(calls.after).toBe(1);
    expect(output).toBe(`[ABORTED]\n${LINE}`);
  });

  it("B5 실행 오류 갈래도 확인하고 줄을 붙인다", async () => {
    const { guard, calls } = recordingGuard(LINE);
    const output = await run({ behavior: "error", guard });
    expect(calls.after).toBe(1);
    expect(output.startsWith("[EXECUTION ERROR:")).toBe(true);
    expect(output.endsWith(`\n${LINE}`)).toBe(true);
  });

  it("B6 게이트가 거부하면 지점도 잡지 않는다", async () => {
    const { guard, calls } = recordingGuard(LINE);
    const gate: PermissionGate = { checkTool: async () => ({ verdict: "deny", reason: "no" }) };
    const output = await run({ guard, gate });
    expect(calls).toEqual({ before: 0, after: 0 });
    expect(output).not.toContain(LINE);
  });

  it("B7 guard 가 빈 문자열이면 결과가 guard 없을 때와 바이트 단위로 같다", async () => {
    for (const behavior of ["ok", "fail", "abort", "error"] as const) {
      const { guard } = recordingGuard("");
      expect(await run({ behavior, guard }), behavior).toBe(await run({ behavior }));
    }
  });

  it("B8 옵션이 없으면 기존 결과 그대로", async () => {
    expect(await run({})).not.toContain("[Notice:");
  });

  /** 받은 runId 를 적는 guard 와, 채널 정보를 넣은 bash 도구(T-1769). */
  function runWithContext(getChannelContext: (() => ChannelContext) | undefined, gate: PermissionGate = allowAllGate()) {
    const received: (string | undefined)[] = [];
    const tool = createBashTool({
      manager: fakeManager("ok"),
      workingDir: "/home",
      permissionGate: gate,
      getSessionKernel: () => fakeKernel({ writePaths: ["/home"] }),
      skeletonGuard: {
        beforeCommand: (runId) => {
          received.push(runId);
          return { afterCommand: () => "" };
        },
      },
      ...(getChannelContext ? { getChannelContext } : {}),
    });
    const done = new CompositeToolRegistry([tool]).executeTool("bash", { command: "ls" }, new AbortController().signal);
    return { received, done };
  }

  const context = (runId?: string): ChannelContext => ({
    channelId: "c",
    channelType: "cli",
    sessionKey: "c",
    isOwner: true,
    ...(runId === undefined ? {} : { runId }),
  });

  it("B9 T-1769 채널 정보의 runId 를 넘긴다 — 한 번 승인도 같고, 없으면 undefined 로 그대로 돈다", async () => {
    const once: PermissionGate = { checkTool: async () => ({ verdict: "allow", oneShotWritePaths: ["/tmp/once"] }) };
    for (const gate of [allowAllGate(), once]) {
      const { received, done } = runWithContext(() => context("run-A"), gate);
      expect(String(await done)).toContain("out");
      expect(received).toEqual(["run-A"]);
    }
    for (const getContext of [undefined, () => context()]) {
      const { received, done } = runWithContext(getContext);
      expect(String(await done)).toContain("out");
      expect(received).toEqual([undefined]);
    }
  });

  it("B10 T-1769 게이트를 기다리는 동안 runId 가 바뀌어도 게이트가 판정한 runId 를 넘긴다", async () => {
    let runId = "run-A";
    let allow: () => void = () => undefined;
    const waiting = new Promise<void>((resolve) => {
      allow = resolve;
    });
    const gate: PermissionGate = {
      checkTool: async () => {
        await waiting;
        return { verdict: "allow" };
      },
    };
    const { received, done } = runWithContext(() => context(runId), gate);
    await new Promise((resolve) => setImmediate(resolve));
    runId = "run-B";
    expect(received).toEqual([]);
    allow();
    await done;
    expect(received).toEqual(["run-A"]);
  });
});

describe("bash 도구 — 멈춘 결과의 문구 (PM-34)", () => {
  it("PM-34 R1 끝난 것을 확인했으면 덧붙는 줄이 없다", async () => {
    expect(await run({ behavior: "abort" })).toBe("[ABORTED]");
    expect(await run({ behavior: "timeout" })).toBe("[EXECUTION ERROR: bash command timed out after 9ms]");
  });

  it("PM-34 R2 확인하지 못했으면 원래 문구 뒤에 그렇게 적는다", async () => {
    expect(await run({ behavior: "abort-unconfirmed" })).toBe(`[ABORTED]\n${LEFT}`);
    expect(await run({ behavior: "timeout-unconfirmed" })).toBe(`[EXECUTION ERROR: bash command timed out after 9ms]\n${LEFT}`);
  });

  it("PM-34 R4 확인하지 못한 멈춤에 뼈대 줄이 겹치면 남은 것 알림이 먼저다", async () => {
    const output = await run({ behavior: "abort-unconfirmed", guard: recordingGuard(LINE).guard });
    expect(output).toBe(`[ABORTED]\n${LEFT}\n${LINE}`);
  });
});

/** 셸이 새로 떴다는 줄은 출력을 돌려주는 첫 결과의 맨 앞에 한 번 붙는다 (T-2363). */
describe("bash 도구 — 셸이 새로 떴다는 줄", () => {
  const CLOSED =
    "[shell restarted — the previous shell was closed after being unused, so cwd and environment variables were reset]";
  const ENDED =
    "[shell restarted — the previous shell ended (stopped, timed out, or exited), so cwd and environment variables were reset]";
  const BOUNDARY = "[shell restarted — the access boundary changed";
  const BOUNDARY_LINE =
    "[shell restarted — the access boundary changed, so cwd and environment variables were reset and background processes started in the old shell were ended]";
  const WITHDRAWN =
    "[shell restarted — a skill was turned off and its environment variables were taken out, so cwd and environment variables were reset and background processes started in the old shell were ended]";
  const STRAY = "stray.txt";
  const ONCE: PermissionGate = { checkTool: async () => ({ verdict: "allow", oneShotWritePaths: ["/tmp/once"] }) };
  const DENY: PermissionGate = { checkTool: async () => ({ verdict: "deny", reason: "no" }) };
  const abort = new DOMException("aborted", "AbortError");
  const restarts = (output: string): string[] => output.split("\n").filter((line) => line.startsWith("[shell restarted —"));

  /** 명령마다 결과(또는 던질 것)와 게이트를 정한다. 알림은 한 번 꺼내면 비는 진짜 모양이다. */
  function tool(pending: { ended?: boolean; closed?: boolean; boundary?: boolean; withdrawn?: boolean }, guard?: SkeletonGuard) {
    let failure: Error | undefined;
    let gate = allowAllGate();
    let listed = 0;
    const produce = async (): Promise<Output> => {
      if (failure) throw failure;
      return { stdout: "out", stderr: "", exitCode: 0, cwd: "/home" };
    };
    const take = (key: "ended" | "closed" | "boundary" | "withdrawn") => () => {
      const had = pending[key] === true;
      pending[key] = false;
      return had;
    };
    const manager = {
      getOrCreate: () => ({ cwd: "/home", execute: produce }),
      consumeBoundaryRestart: take("boundary"),
      consumeWithdrawnRestart: take("withdrawn"),
      consumeEndedRestart: take("ended"),
      consumeClosedRestart: take("closed"),
      runOnce: produce,
    } as unknown as PersistentShellManager;
    const registry = new CompositeToolRegistry([
      createBashTool({
        manager,
        workingDir: "/home",
        permissionGate: { checkTool: (...args) => gate.checkTool(...args) },
        getSessionKernel: () => fakeKernel({ writePaths: ["/home"] }),
        listTopLevelFiles: () => (listed++ === 0 ? [] : [STRAY]),
        ...(guard ? { skeletonGuard: guard } : {}),
      }),
    ]);
    return async (next: { failure?: Error; gate?: PermissionGate } = {}): Promise<string> => {
      failure = next.failure;
      gate = next.gate ?? allowAllGate();
      return String(await registry.executeTool("bash", { command: "ls" }, new AbortController().signal));
    };
  }

  it("N1 끝난 셸 뒤의 첫 결과 — 맨 앞에 한 줄, 출력·낯선 파일·뼈대 줄이 뒤를 잇고 다음 결과에는 없다", async () => {
    const call = tool({ ended: true }, recordingGuard(LINE).guard);
    const output = await call();
    expect(output.split("\n")[0]).toBe(ENDED);
    const order = [ENDED, "stdout:", STRAY, LINE].map((part) => output.indexOf(part));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order).not.toContain(-1);
    expect(output.endsWith(`\n${LINE}`)).toBe(true);
    expect(restarts(output)).toHaveLength(1);
    expect(restarts(await call())).toEqual([]);
  });

  it("N3 한 번 승인 명령이면 그 줄보다 먼저다", async () => {
    const lines = (await tool({ ended: true })({ gate: ONCE })).split("\n");
    expect(lines[0]).toBe(ENDED);
    expect(lines[1]).toMatch(/^\[approved once/);
  });

  it("N4 경계 알림과 겹치면 경계 줄 하나이고 둘 다 지워진다", async () => {
    const call = tool({ ended: true, boundary: true });
    const first = restarts(await call());
    expect(first).toHaveLength(1);
    expect(first[0]!.startsWith(BOUNDARY)).toBe(true);
    expect(restarts(await call())).toEqual([]);
  });

  it("N7 거둔 셸 뒤의 첫 결과 — 맨 앞에 거둔 줄 하나", async () => {
    const call = tool({ closed: true }, recordingGuard(LINE).guard);
    const output = await call();
    expect(output.split("\n")[0]).toBe(CLOSED);
    const order = [CLOSED, "stdout:", STRAY, LINE].map((part) => output.indexOf(part));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order).not.toContain(-1);
    expect(output.endsWith(`\n${LINE}`)).toBe(true);
    expect(restarts(output)).toHaveLength(1);
    expect(restarts(await call())).toEqual([]);
  });

  it("N8 거둔 줄도 한 번 승인 줄보다 먼저다", async () => {
    const lines = (await tool({ closed: true })({ gate: ONCE })).split("\n");
    expect(lines[0]).toBe(CLOSED);
    expect(lines[1]).toMatch(/^\[approved once/);
  });

  it("N9 경계 알림과 겹치면 경계 줄 하나이고 거둔 쪽도 지워진다", async () => {
    const call = tool({ closed: true, boundary: true });
    const first = restarts(await call());
    expect(first).toHaveLength(1);
    expect(first[0]!.startsWith(BOUNDARY)).toBe(true);
    expect(restarts(await call())).toEqual([]);
  });

  it("N11 키를 거둬 다시 뜬 뒤의 첫 결과 — 맨 앞에 그 사유 한 줄, 다음 결과에는 없다", async () => {
    const call = tool({ withdrawn: true }, recordingGuard(LINE).guard);
    const output = await call();
    expect(output.split("\n")[0]).toBe(WITHDRAWN);
    const order = [WITHDRAWN, "stdout:", STRAY, LINE].map((part) => output.indexOf(part));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order).not.toContain(-1);
    expect(restarts(output)).toHaveLength(1);
    expect(restarts(await call())).toEqual([]);
  });

  it("N12 경계가 바뀐 줄은 배경 프로세스가 끝났다고 말한다", async () => {
    expect((await tool({ boundary: true })()).split("\n")[0]).toBe(BOUNDARY_LINE);
  });

  it.each([{ ended: true }, { closed: true }])("N13 거둔 키의 줄이 %o 와 겹치면 그 줄 하나이고 둘 다 지워진다", async (other) => {
    const call = tool({ withdrawn: true, ...other });
    expect(restarts(await call())).toEqual([WITHDRAWN]);
    expect(restarts(await call())).toEqual([]);
  });

  it("N14 거둔 키의 줄도 한 번 승인 줄보다 먼저다", async () => {
    const lines = (await tool({ withdrawn: true })({ gate: ONCE })).split("\n");
    expect(lines[0]).toBe(WITHDRAWN);
    expect(lines[1]).toMatch(/^\[approved once/);
  });

  const failures: Record<string, { next: { failure?: Error; gate?: PermissionGate }; output: string | RegExp }> = {
    중단: { next: { failure: abort }, output: /^\[ABORTED\]$/ },
    "시간 초과": { next: { failure: new Error("bash command timed out after 9ms") }, output: /^\[EXECUTION ERROR: / },
    "확인 못 한 중단": { next: { failure: new StopUnconfirmedError(abort) }, output: `[ABORTED]\n${LEFT}` },
    "셸 오류": { next: { failure: new Error("shell broke") }, output: /^\[EXECUTION ERROR: / },
    "게이트 거부": { next: { gate: DENY }, output: /^\[DENIED by permission mode: / },
    "커널 거절": { next: { failure: new SandboxRefusedError({ reason: "bypass" }) }, output: /^\[DENIED by the shell sandbox: / },
  };
  it.each(Object.keys(failures))("N5·N6·N10·N15 %s 로 끝난 결과는 알림을 싣지도 삼키지도 않는다", async (name) => {
    const { next, output } = failures[name]!;
    for (const [pending, line] of [[{ ended: true }, ENDED], [{ closed: true }, CLOSED], [{ boundary: true }, BOUNDARY], [{ withdrawn: true }, WITHDRAWN]] as const) {
      const call = tool({ ...pending });
      const failed = await call(next);
      if (typeof output === "string") expect(failed).toBe(output);
      else expect(failed).toMatch(output);
      expect(restarts(failed)).toEqual([]);
      const after = await call();
      expect(after.startsWith(line)).toBe(true);
      expect(restarts(after)).toHaveLength(1);
    }
  });
});
