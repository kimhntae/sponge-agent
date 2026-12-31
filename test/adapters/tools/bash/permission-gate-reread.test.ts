/**
 * 공백이 든 `${…}` 를 지우거나 옮기는 명령이 실행기·레지스트리·게이트를 거쳐 어떻게 끝나는지 (T-2303). 셸은 대역이다.
 * 전에는 삭제 대상 읽기가 끝없이 재귀해, 모델이 판정 대신 `Maximum call stack size exceeded` 를 받았다.
 * 못 읽는 대상은 `rm $X` 와 같다(한계 L3). 밖을 실제로 막는 것은 커널이다 — `removal-reread-kernel.test.ts`.
 */
import { afterEach, describe, expect, it } from "vitest";
import { executeToolCall } from "../../../../src/adapters/providers/_common/tool-executor.js";
import { createBashTool } from "../../../../src/adapters/tools/bash/persistent-registry.js";
import type { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { BashPermissionGate } from "../../../../src/adapters/tools/bash/permission-gate.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { APPROVAL_DENY_REASON } from "../../../../src/contracts/security/approval.js";
import type { ToolDenial } from "../../../../src/contracts/tools/registry.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";

describe("bash 게이트 — 공백이 든 ${…} 삭제·이동 (T-2303)", () => {
  let f: SharedZoneFixture;
  afterEach(() => f?.cleanup());

  /** 새 픽스처 위의 실제 게이트·레지스트리와 대역 셸. `refused` 면 셸이 커널이 막은 것처럼 답한다. */
  function setup(trust: "live-owner" | "deferred-owner", refused = false) {
    f?.cleanup();
    f = makeSharedZoneFixture();
    const boundary = f.boundary({ trust });
    const shellRuns: string[] = [];
    const asked: string[] = [];
    const logger = new InMemoryStructuredLogger();
    const shell = async (cmd: string) => {
      shellRuns.push(cmd);
      return refused
        ? { stdout: "", stderr: "Operation not permitted", exitCode: 1, cwd: f.projectDir }
        : { stdout: "ran", stderr: "", exitCode: 0, cwd: f.projectDir };
    };
    const manager = {
      getOrCreate: () => ({ cwd: f.projectDir, execute: shell }),
      consumeBoundaryRestart: () => false,
      consumeWithdrawnRestart: () => false,
      consumeEndedRestart: () => false,
      consumeClosedRestart: () => false,
      runOnce: async (_k: unknown, cmd: string) => shell(cmd),
    } as unknown as PersistentShellManager;
    const ctx: ChannelContext = {
      channelId: f.sessionKey,
      channelType: "cli",
      sessionKey: f.sessionKey,
      isOwner: trust === "live-owner",
      workspaceRoot: f.projectDir,
      sandbox: boundary.spec,
      pathGrants: boundary.grants,
      requestPathApproval: async (request) => {
        asked.push(...request.accesses.map((a) => `${a.mode} ${a.path}`));
        return { granted: false, reason: "denied" };
      },
    };
    const registry = new CompositeToolRegistry([createBashTool({
      manager,
      permissionGate: new BashPermissionGate({ homeDir: f.homeDir }),
      workingDir: f.projectDir,
      sessionKey: f.sessionKey,
      getSessionKernel: () => ({ backend: "macos-seatbelt", spec: boundary.spec }),
      getChannelContext: () => ctx,
      logger,
    })]);
    return { registry, logger, shellRuns, asked };
  }

  async function run(given: string | ((fixture: SharedZoneFixture) => string), refused = false) {
    const { registry, logger, shellRuns, asked } = setup("live-owner", refused);
    const command = typeof given === "string" ? given : given(f);
    const outcome = await executeToolCall(
      { id: "1", name: "bash", input: { command } },
      {
        runId: "r", sessionId: "s", attempt: 1, provider: "anthropic", model: "m", history: [], turn: "t",
        sessionKey: normalizeStoreSessionKey(f.sessionKey), abortSignal: new AbortController().signal, workingDir: f.projectDir,
      } as never,
      new AbortController().signal,
      { toolRegistry: registry, toolPolicy: allowAllPolicy(), logger, model: "m" } as never,
    );
    return { command, outcome, shellRuns, asked };
  }

  /** 무엇을 물었고 셸이 몇 번 돌았나. */
  const verdict = async (command: string) => {
    const r = await run(command);
    return { asked: r.asked, ran: r.shellRuns.length };
  };

  it.each(['rm "${x:-a b}"', "rm ${a b}", "mv ${x:-/a b} /tmp/y"])("G1 %s — 모델에 내부 오류가 가지 않는다", async (command) => {
    const { outcome } = await run(command);
    expect(outcome.text).not.toMatch(/Maximum call stack|Tool execution error/);
  });

  it.each(['rm "${x:-a b}"', "rm ${a b}", "rm -rf ${x:-/outside b}", "rm $X", "rm ${x:-/a}"])(
    "PM-12 G2 못 읽는 대상 %s 는 묻지 않고 실행된다 (한계 L3)",
    async (command) => {
      const r = await run(command);
      expect(r.shellRuns).toEqual([command]);
      expect(r.asked).toEqual([]);
    },
  );

  it("PM-05 G3 못 읽는 대상 옆의 밖 경로는 묻는다", async () => {
    expect(await verdict("rm -rf ${a b} /outside")).toEqual({ asked: ["write /outside"], ran: 0 });
    const moved = await verdict("mv ${x:-/a b} /outside/y");
    expect(moved).toEqual({ asked: ["write /outside/y"], ran: 0 });
    expect(moved).toEqual(await verdict("mv $X /outside/y"));
    expect(await verdict("mv ${x:-/a b} /tmp/y")).toEqual(await verdict("mv $X /tmp/y"));
  });

  /** 봉인된 상태 파일을 지우는 세 모양 — 못 읽는 대상이 옆에 없거나, 변수이거나, 공백이 든 `${…}` 이거나. */
  const SEALED = ["rm ", "rm $X ", "rm ${a b} "];

  // 실제 실행에서 봉인 규칙은 커널이 막는다(T-1109). 봉인이 지켜지는 증거는 `removal-reread-kernel.test.ts` K6 이다.
  it("PM-06 PM-12 G4 옆의 봉인 경로는 묻지 않고 커널에 맡기고, 거부 안내가 붙는다", async () => {
    const texts: string[] = [];
    for (const lead of SEALED) {
      const r = await run((fixture) => `${lead}${fixture.stateFile}`, true);
      expect(r.asked, lead).toEqual([]);
      expect(r.shellRuns, lead).toEqual([r.command]);
      expect(r.outcome.text, lead).toContain(APPROVAL_DENY_REASON.hard);
      texts.push(r.outcome.text.replaceAll(r.command, "<명령>").replaceAll(f.tmp, "<폴더>"));
    }
    expect(new Set(texts).size).toBe(1);
  });

  it("PM-06 PM-12 G5 예약 사전 점검은 옆의 봉인 경로를 묻지 않고 거부한다", async () => {
    const texts: string[] = [];
    for (const lead of SEALED) {
      const { registry, shellRuns, asked } = setup("deferred-owner");
      const denials: ToolDenial[] = [];
      const command = `${lead}${f.stateFile}`;
      const result = await registry.executeProbe("bash", { command }, new AbortController().signal, {
        onDenied: (denial) => denials.push(denial),
      });
      expect(denials, lead).toEqual([{ layer: "bash-permission", rule: "read-denied" }]);
      expect(asked, lead).toEqual([]);
      expect(shellRuns, lead).toEqual([]);
      texts.push(String(result).replaceAll(command, "<명령>").replaceAll(f.tmp, "<폴더>"));
    }
    expect(new Set(texts).size).toBe(1);

    const { registry, shellRuns } = setup("deferred-owner");
    await registry.executeTool("bash", { command: "ls" }, new AbortController().signal);
    expect(shellRuns).toEqual(["ls"]);
  });
});
