import { describe, expect, it } from "vitest";
import { createBashTool } from "../../../../src/adapters/tools/bash/persistent-registry.js";
import type { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import type { PermissionGate } from "../../../../src/contracts/permission/types.js";
import type { SkeletonGuard } from "../../../../src/contracts/projects/skeleton-guard.js";
import { allowAllGate } from "../../../helpers/allow-all-gate.js";
import { fakeKernel } from "../../../helpers/fake-kernel.js";

/**
 * bash 도구가 명령 뒤 뼈대 확인(T-1741)을 명령의 모든 끝에서 부르는지 — 정상·0 아닌 종료·한 번 승인·중단·실행 오류.
 * 셸은 가짜 매니저로 대신한다(이 파일이 보는 것은 도구의 갈래뿐이다).
 */
type Output = { stdout: string; stderr: string; exitCode: number; cwd: string };
type Behavior = "ok" | "fail" | "abort" | "error";

const LINE = "[Notice: skeleton put back]";

function fakeManager(behavior: Behavior): PersistentShellManager {
  const produce = async (): Promise<Output> => {
    if (behavior === "abort") throw new DOMException("aborted", "AbortError");
    if (behavior === "error") throw new Error("shell broke");
    return { stdout: "out", stderr: "", exitCode: behavior === "fail" ? 1 : 0, cwd: "/home" };
  };
  const manager = {
    getOrCreate: () => ({ cwd: "/home", execute: produce }),
    consumeBoundaryRestart: () => false,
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
