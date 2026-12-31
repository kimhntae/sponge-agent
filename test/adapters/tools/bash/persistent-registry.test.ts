import { describe, it, expect, afterEach, afterAll, beforeEach, vi } from "vitest";
import { tmpdir } from "node:os";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createBashTool } from "../../../../src/adapters/tools/bash/persistent-registry.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { BashPermissionGate } from "../../../../src/adapters/tools/bash/permission-gate.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";
import type { PermissionGate } from "../../../../src/contracts/permission/types.js";
import { allowAllGate } from "../../../helpers/allow-all-gate.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { fakeKernel, passThroughSpawner } from "../../../helpers/fake-kernel.js";
import { gatedSpawner } from "../../../helpers/gated-spawner.js";

const signal = new AbortController().signal;
/** The workspace the "gate owns the boundary" describe below creates — RF-3 checks this exact path was removed. */
let createdWorkspace: string | undefined;

describe("PersistentBashToolRegistry", () => {
  let mgr: PersistentShellManager;

  afterEach(async () => {
    await mgr?.disposeAll();
  });

  function makeRegistry(opts?: { permissionGate?: BashPermissionGate; sessionKey?: string }) {
    mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: tmpdir() });
    return new CompositeToolRegistry([createBashTool({
      manager: mgr,
      workingDir: tmpdir(),
      permissionGate: opts?.permissionGate ?? allowAllGate(),
      getSessionKernel: () => fakeKernel(),
      sessionKey: opts?.sessionKey,
    })]);
  }

  it("T3-1: lists the bash tool", async () => {
    const reg = makeRegistry();
    const tools = await reg.listTools();
    expect(tools).toHaveLength(1);
    expect(tools[0]!.name).toBe("bash");
  });

  it("T3-2: returns formatted output", async () => {
    const reg = makeRegistry();
    const result = (await reg.executeTool("bash", { command: "echo hi" }, signal)) as string;
    expect(result).toContain("stdout:");
    expect(result).toContain("hi");
    expect(result).toContain("exit code: 0");
    expect(result).toContain("cwd:");
  });

  it("T3-3: denies via permission gate (H2 regression)", async () => {
    // 등급 입력(sandbox·pathGrants)이 없는 세션 — 게이트는 판정 근거가 없어 묻지 않고 거부한다(PM-11).
    const gate = new BashPermissionGate({});
    const reg = makeRegistry({ permissionGate: gate });
    const result = await reg.executeTool("bash", { command: "rm -rf foo" }, signal);
    expect(result).toContain("[DENIED by permission mode:");
  });

  it("T3-5: returns [ABORTED] when aborted (H4 regression)", async () => {
    const reg = makeRegistry();
    const ac = new AbortController();
    const p = reg.executeTool("bash", { command: "sleep 30" }, ac.signal);
    setTimeout(() => ac.abort(), 200);
    expect(await p).toBe("[ABORTED]");
  });

  it("PM-34 R3 뼈대 확인은 끝을 확인한 뒤에 돈다 — 그 사이 지워진 것도 본다", async () => {
    const gate = gatedSpawner();
    mgr = new PersistentShellManager({ spawnSandboxed: gate.spawner, workingDir: tmpdir() });
    let removed = false;
    const reg = new CompositeToolRegistry([createBashTool({
      manager: mgr,
      workingDir: tmpdir(),
      permissionGate: allowAllGate(),
      getSessionKernel: () => fakeKernel(),
      skeletonGuard: { beforeCommand: () => ({ afterCommand: () => (removed ? "[put back]" : "") }) },
    })]);
    const ac = new AbortController();
    const started = join(mkdtempSync(join(tmpdir(), "sponge-r3-")), "started");
    const p = reg.executeTool("bash", { command: `touch '${started}'; sleep 20` }, ac.signal);
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), 5_000);
    rmSync(join(started, ".."), { recursive: true, force: true });
    ac.abort();
    await vi.waitFor(() => expect(gate.ends).toHaveLength(1));
    removed = true;
    gate.ends[0]!.release(true);
    expect(await p).toBe("[ABORTED]\n[put back]");
  });

  it("T3-6: throws on invalid input", async () => {
    const reg = makeRegistry();
    await expect(reg.executeTool("bash", {}, signal)).rejects.toThrow(TypeError);
  });

  it("T3-7: throws on unknown tool", async () => {
    const reg = makeRegistry();
    await expect(reg.executeTool("nope", { command: "ls" }, signal)).rejects.toThrow();
  });

  it("T3-8: routes to the manager with the configured sessionKey", async () => {
    const reg = makeRegistry({ sessionKey: "s1" });
    const spy = vi.spyOn(mgr, "getOrCreate");
    await reg.executeTool("bash", { command: "echo x" }, signal);
    expect(spy).toHaveBeenCalledWith("s1", { workingDir: tmpdir(), env: expect.any(Object), clearSecretsAfterStartup: expect.any(Array), kernel: fakeKernel() });
  });

  it("T3-9: defaults sessionKey to 'default'", async () => {
    const reg = makeRegistry();
    const spy = vi.spyOn(mgr, "getOrCreate");
    await reg.executeTool("bash", { command: "echo x" }, signal);
    expect(spy).toHaveBeenCalledWith("default", { workingDir: tmpdir(), env: expect.any(Object), clearSecretsAfterStartup: expect.any(Array), kernel: fakeKernel() });
  });

  // TC-CWD-4: 세션 기준이 셸 cwd로 그대로 내려간다
  it("TC-CWD-4: workingDir is passed to getOrCreate as the shell cwd", async () => {
    mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: tmpdir() });
    const reg = new CompositeToolRegistry([createBashTool({
      manager: mgr,
      workingDir: "/tmp",
      permissionGate: allowAllGate(),
      getSessionKernel: () => fakeKernel(),
    })]);
    const spy = vi.spyOn(mgr, "getOrCreate");
    await reg.executeTool("bash", { command: "echo x" }, signal);
    expect(spy).toHaveBeenCalledWith("default", { workingDir: "/tmp", env: expect.any(Object), clearSecretsAfterStartup: expect.any(Array), kernel: fakeKernel() });
  });
});

// ── 경로 경계의 소유자는 게이트 하나다 (2026-09-26 bash-mode-collapse D4 → T-547 D3) ──
//
// 게이트는 필수다(T-547). 게이트 없는 조립에서만 돌던 도구 층 안전망은 지워졌다 — 게이트가 승인한 명령을
// 도구 층이 다시 막지 않는다(승인이 거짓말이 되지 않게, PM-07).

describe("PersistentBashToolRegistry — 게이트가 경계를 소유한다", () => {
  let mgr: PersistentShellManager;

  afterEach(async () => {
    await mgr?.disposeAll();
  });

  const OUTSIDE = "cat /etc/hosts";

  // 워크스페이스는 **실제로 존재해야** 한다 — 없는 cwd 로 셸을 띄우면 spawn ENOENT 라 "안 막힌다"를 검증할 수 없다
  // (예전엔 만들지 않아, 오류 문자열도 통과시키던 단언과 겹쳐 공허하게 통과하거나 부하에서 멈췄다).
  const WS = realpathSync(mkdtempSync(join(tmpdir(), "sponge-reg-ws-")));
  createdWorkspace = WS;
  afterAll(() => rmSync(WS, { recursive: true, force: true }));

  /** 커널 경계가 걸린 세션을 흉내 낸다. */
  const KERNEL: KernelSandbox = {
    backend: "macos-seatbelt",
    spec: makeSandboxSpec({ writePaths: [WS] }),
  };

  /**
   * 게이트는 필수 — 주지 않으면 모든 명령을 통과시키는 게이트. 커널을 주지 않으면 가짜 커널 + 패스스루 spawner
   * (커널 없이 띄운 셸과 같다), 주면 실제 spawner 로 그 커널 안에서 띄운다.
   */
  function makeRegistry(gate?: PermissionGate, sessionKernel?: KernelSandbox) {
    mgr = new PersistentShellManager({
      ...(sessionKernel ? {} : { spawnSandboxed: passThroughSpawner() }),
      workingDir: tmpdir(),
    });
    const kernel = sessionKernel ?? fakeKernel({ writePaths: [WS] });
    return new CompositeToolRegistry([createBashTool({
      manager: mgr,
      // 워크스페이스를 tmpdir 하위로 잡아 `/etc/hosts`가 확실히 밖이 되게 한다.
      workingDir: WS,
      permissionGate: gate ?? allowAllGate(),
      getSessionKernel: () => kernel,
      getChannelContext: () => ({
        channelId: "cli",
        channelType: "cli",
        sessionKey: "project:p:cli:main",
        isOwner: true,
        workspaceRoot: WS,
      }),
    })]);
  }

  async function runOutside(gate?: PermissionGate, kernel?: KernelSandbox): Promise<string> {
    return (await makeRegistry(gate, kernel).executeTool("bash", { command: OUTSIDE }, signal)) as string;
  }

  /** 모든 명령을 통과시키는 게이트 — 게이트가 있다는 사실만으로 안전망이 생략되는지 관찰한다. */
  const approvingGate = () => allowAllGate();
  /** 모든 명령을 거부하는 게이트 — 거부가 실행 전에 서는지 관찰한다. */
  const denyingGate = (): PermissionGate => ({ checkTool: async () => ({ verdict: "deny", reason: "test" }) });

  // R-02 — 게이트가 주입돼 있으면 경계를 게이트가 소유해 이중 하드 차단을 생략한다(승인한 뒤 막으면 승인이 거짓말이 된다).
  it("TC-A-3: 게이트 있음 + 커널 없음 → 게이트가 경계를 소유해 안전망을 생략한다", async () => {
    expect(await runOutside(approvingGate())).not.toContain("PATH SAFETY ERROR");
  });

  it("TC-A-4: 게이트 있음 + 커널 있음 → 게이트가 경계를 소유해 안전망을 생략한다", async () => {
    expect(await runOutside(approvingGate(), KERNEL)).not.toContain("PATH SAFETY ERROR");
  });

  // 게이트가 거부하면 명령 자체가 실행되지 않는다 — 안전망 생략이 통과를 뜻하지 않는다.
  it("TC-A-5 PM-05: 게이트 있음 — 이탈을 승인하지 않으면 실행되지 않는다", async () => {
    const result = await runOutside(denyingGate());
    expect(result).toContain("[DENIED by permission mode:");
    expect(result).not.toContain("PATH SAFETY ERROR");
  });

  // TC-B-3 — 워크스페이스 **안** 명령은 어느 조합에서도 막히지 않는다.
  it("TC-B-3 PM-02 RF-1: 워크스페이스 안 명령은 게이트·커널 유무와 무관하게 통과한다", async () => {
    // 커널 조합은 실제로 `sandbox-exec`를 띄우므로 macOS에서만 실행된다 — 다른 플랫폼에선 spawn 자체가 ENOENT다.
    // (안전망 생략 판정은 TC-A-2·TC-A-4가 플랫폼 무관하게 본다.)
    const combos = [
      [undefined, undefined],
      [approvingGate(), undefined],
      ...(process.platform === "darwin"
        ? ([
            [undefined, KERNEL],
            [approvingGate(), KERNEL],
          ] as const)
        : []),
    ] as const;
    for (const [gate, sandbox] of combos) {
      const reg = makeRegistry(gate, sandbox);
      const out = (await reg.executeTool("bash", { command: "echo inside" }, signal)) as string;
      // 오류 문자열도 "PATH SAFETY ERROR 가 아님"이라 통과시키므로, 실제로 실행돼 성공했음을 단언한다.
      expect(out).toContain("exit code: 0");
      expect(out).toContain("inside");
      expect(out).not.toMatch(/PATH SAFETY ERROR|EXECUTION ERROR/);
      await mgr.disposeAll();
    }
  });

  // RF-4 — 워크스페이스가 사라진(없는 cwd) 프로젝트: 타임아웃까지 멈추지 않고 원인이 담긴 오류를 즉시 돌려준다.
  it("RF-4: 없는 cwd면 [EXECUTION ERROR: …ENOENT…]를 즉시 돌려준다", async () => {
    mgr = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: tmpdir() });
    const missing = join(WS, "does-not-exist");
    const reg = new CompositeToolRegistry([createBashTool({
      manager: mgr,
      workingDir: missing,
      permissionGate: allowAllGate(),
      getSessionKernel: () => fakeKernel(),
    })]);
    const started = Date.now();
    const out = (await reg.executeTool("bash", { command: "echo hi" }, signal)) as string;
    expect(Date.now() - started).toBeLessThan(5000);
    expect(out).toMatch(/^\[EXECUTION ERROR: .*ENOENT/);
    expect(out).toContain(missing);
  });
});

// RF-3 — 위 describe 의 afterAll 이 워크스페이스를 정리했는지(누수 방지)를 그 describe 가 만든 경로로 확인한다.
// 공용 임시 폴더 전체를 훑지 않는다 — 같은 기계의 다른 실행이 남긴 sponge-reg-ws-* 로 실패했다(T-156).
describe("게이트가 경계를 소유한다 — 픽스처 정리", () => {
  it("RF-3: 테스트가 만든 워크스페이스(sponge-reg-ws-*)가 afterAll 뒤에 남지 않는다", () => {
    // 이 describe 는 위 describe 다음에 실행되므로 afterAll 이 이미 돌았다.
    // 경로를 못 받았으면(위 describe 가 안 돌았으면) 빈 통과가 아니라 실패한다.
    expect(createdWorkspace).toMatch(/sponge-reg-ws-/);
    expect(existsSync(createdWorkspace!)).toBe(false);
  });
});

/**
 * 네트워크가 막힌 셸의 일반 bash (명세 PM-25). 승인된 스킬 명령 입구(`executeApprovedCommand`)는 T-1179 에서
 * `skill_run` 과 함께 없어졌다 — 남은 케이스는 일반 bash 가 영속 셸에서 돌고 넓힌 실행이 없다는 것.
 *
 * 대역 매니저가 영속 셸 실행과 `runOnce`(한 번짜리 프로세스) 호출을 기록한다. 경계는 실제 해석기가 신뢰 축별로 만든다.
 */
describe("PersistentBashToolRegistry — 막힌 셸의 일반 bash (PM-25)", () => {
  let f: SharedZoneFixture;
  afterEach(() => f?.cleanup());

  type OnceCall = { kernel: KernelSandbox; command: string; options: { cwd: string; timeoutMs: number; signal: AbortSignal } };

  function harness(trust: "live-owner" | "deferred-owner", gate: PermissionGate | "real" = allowAllGate()) {
    f = makeSharedZoneFixture();
    const boundary = f.boundary({ trust });
    const kernel: KernelSandbox = { backend: "macos-seatbelt", spec: boundary.spec };
    const persistentRuns: string[] = [];
    const onceCalls: OnceCall[] = [];
    const shellKernels: (KernelSandbox | undefined)[] = [];
    const logger = new InMemoryStructuredLogger();
    const fakeShell = {
      cwd: f.projectDir,
      execute: async (command: string) => {
        persistentRuns.push(command);
        return { stdout: "persistent", stderr: "", exitCode: 0, cwd: f.projectDir };
      },
    };
    const manager = {
      getOrCreate: (_key: string, opts?: { kernel?: KernelSandbox }) => {
        shellKernels.push(opts?.kernel);
        return fakeShell;
      },
      consumeBoundaryRestart: () => false,
      consumeWithdrawnRestart: () => false,
      consumeEndedRestart: () => false,
      consumeClosedRestart: () => false,
      runOnce: async (k: KernelSandbox, command: string, options: OnceCall["options"]) => {
        onceCalls.push({ kernel: k, command, options });
        return { stdout: "once", stderr: "", exitCode: 0, cwd: options.cwd };
      },
    } as unknown as PersistentShellManager;
    const ctx: ChannelContext = {
      channelId: f.sessionKey,
      channelType: "cli",
      sessionKey: f.sessionKey,
      isOwner: trust === "live-owner",
      workspaceRoot: f.projectDir,
      sandbox: boundary.spec,
      pathGrants: boundary.grants,
    };
    const registry = new CompositeToolRegistry([createBashTool({
      manager,
      permissionGate: gate === "real" ? new BashPermissionGate({ homeDir: f.homeDir }) : gate,
      workingDir: f.projectDir,
      sessionKey: f.sessionKey,
      getSessionKernel: () => kernel,
      getChannelContext: () => ctx,
      logger,
    })]);
    return { registry, kernel, persistentRuns, onceCalls, shellKernels, logger };
  }

  it("PM-25 PG-1 네트워크 차단 스펙의 일반 bash 는 영속 셸에서 돌고 runOnce 는 0회다", async () => {
    const h = harness("deferred-owner");
    expect(h.kernel.spec.denyOutboundNetwork).toBe(true);
    await h.registry.executeTool("bash", { command: "curl -s http://127.0.0.1:1/" }, signal);
    expect(h.persistentRuns).toEqual(["curl -s http://127.0.0.1:1/"]);
    expect(h.onceCalls).toHaveLength(0);
  });

  it("PM-25 OB-2 영속 셸 경로(일반 bash)에는 머리 줄도 network 필드도 없다", async () => {
    for (const [trust, run] of [
      ["deferred-owner", (r: CompositeToolRegistry) => r.executeTool("bash", { command: "echo hi" }, signal)],
      ["live-owner", (r: CompositeToolRegistry) => r.executeTool("bash", { command: "echo hi" }, signal)],
    ] as const) {
      const h = harness(trust);
      const result = String(await run(h.registry));
      expect(result, trust).not.toContain("[approved skill command");
      const done = h.logger.snapshot().filter((e) => e.event === "bash.exec.done");
      expect(done, trust).toHaveLength(1);
      expect(done[0], trust).not.toHaveProperty("network");
      expect(done[0]?.["oneShot"], trust).not.toBe(true);
      f.cleanup();
    }
  });
});

/**
 * T-1178: 예약 실행 셸이 두 백엔드 모두에서 네트워크에 닿게 되며, 막힌 셸의 실패 뒤에 붙던 "네트워크 없음" 꼬리(T-228·T-265)를
 * 거뒀다. 네트워크가 닫힌 스펙(백엔드를 모르는 예약 실행 스펙)으로 돌아도 결과는 열린 셸(소유자)과 같은 모양이어야 한다.
 */
describe("PersistentBashToolRegistry — 막힌 셸의 실패에도 네트워크 꼬리가 없다 (T-1178)", () => {
  let f: SharedZoneFixture;
  afterEach(() => f?.cleanup());

  type Outcome = { exitCode: number; stdout?: string; stderr?: string; cwd?: string } | { throws: unknown };
  function harness(trust: "live-owner" | "deferred-owner", outcome: Outcome, gate: PermissionGate = allowAllGate()) {
    f = makeSharedZoneFixture();
    const boundary = f.boundary({ trust });
    const kernel: KernelSandbox = { backend: "macos-seatbelt", spec: boundary.spec };
    const result = async (cwd: string) => {
      if ("throws" in outcome) throw outcome.throws;
      return {
        stdout: outcome.stdout ?? "",
        stderr: outcome.stderr ?? "URLError: nodename nor servname provided",
        exitCode: outcome.exitCode,
        cwd: outcome.cwd ?? cwd,
      };
    };
    const manager = {
      getOrCreate: () => ({ cwd: f.projectDir, execute: async () => result(f.projectDir) }),
      consumeBoundaryRestart: () => false,
      consumeWithdrawnRestart: () => false,
      consumeEndedRestart: () => false,
      consumeClosedRestart: () => false,
      runOnce: async (_k: KernelSandbox, _command: string, options: { cwd: string }) => result(options.cwd),
    } as unknown as PersistentShellManager;
    const registry = new CompositeToolRegistry([createBashTool({
      manager,
      permissionGate: gate,
      workingDir: f.projectDir,
      sessionKey: f.sessionKey,
      getSessionKernel: () => kernel,
      getChannelContext: () => ({
        channelId: f.sessionKey,
        channelType: "cli",
        sessionKey: f.sessionKey,
        isOwner: trust === "live-owner",
        workspaceRoot: f.projectDir,
        sandbox: boundary.spec,
        pathGrants: boundary.grants,
      }),
    })]);
    return { registry, kernel };
  }
  const bash = (r: CompositeToolRegistry) => r.executeTool("bash", { command: "python3 collect.py" }, signal).then(String);
  /** 하네스마다 픽스처 폴더가 달라 cwd 줄만 다를 수 있다. */
  const withoutCwd = (out: string) => out.replace(/^cwd: .*$/m, "cwd: <fixture>");

  it("PM-25 B1 네트워크가 닫힌 스펙의 셸 실패(종료 코드 1·DNS 오류 문구) 결과가 열린 셸의 결과와 같다", async () => {
    const closed = harness("deferred-owner", { exitCode: 1 });
    expect(closed.kernel.spec.denyOutboundNetwork).toBe(true);
    const closedOut = await bash(closed.registry);
    f.cleanup();
    const open = harness("live-owner", { exitCode: 1 });
    expect(open.kernel.spec.denyOutboundNetwork).toBe(false);
    const openOut = await bash(open.registry);
    expect(closedOut).toContain("exit code: 1");
    expect(withoutCwd(closedOut)).toBe(withoutCwd(openOut));
  });

  it("B2 한 번 실행(once 쓰기 넓힘)도 종료 코드 0 + 네트워크 문구 결과가 열린 셸과 같다", async () => {
    const widen: PermissionGate = {
      checkTool: async () => ({ verdict: "allow", oneShotWritePaths: [join(tmpdir(), "t1178-once")] }),
    };
    const outcome = { exitCode: 0, stderr: "Could not resolve host: example.com" };
    const closedOut = await bash(harness("deferred-owner", outcome, widen).registry);
    f.cleanup();
    const openOut = await bash(harness("live-owner", outcome, widen).registry);
    expect(closedOut).toContain("[approved once");
    expect(withoutCwd(closedOut)).toBe(withoutCwd(openOut));
  });
});

/** 셸이 끝난 뒤의 결과 — 실제 셸. 사라진 폴더·변수와 그것을 알리는 줄을 함께 본다 (T-2363·T-2364). */
describe("PersistentBashToolRegistry — 셸이 끝난 뒤의 결과", () => {
  const ENDED =
    "[shell restarted — the previous shell ended (stopped, timed out, or exited), so cwd and environment variables were reset]";
  const LEFT = "[a process started in this shell could not be confirmed ended and may still be running]";
  const restarts = (output: string): string[] => output.split("\n").filter((line) => line.startsWith("[shell restarted —"));
  let dir: string;
  let mgr: PersistentShellManager;
  let release: () => void;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "sponge-ended-")));
    mkdirSync(join(dir, "sub"));
    release = () => undefined;
  });
  afterEach(async () => {
    const closed = mgr.disposeAll();
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    await closed;
    rmSync(dir, { recursive: true, force: true });
  });

  function start(
    options: {
      gate?: ReturnType<typeof gatedSpawner>;
      afterCommand?: () => string;
      limits?: { idleTimeoutMs?: number; maxShells?: number; nowMs?: () => number };
    } = {},
  ) {
    if (options.gate) release = options.gate.releaseAll;
    mgr = new PersistentShellManager({ spawnSandboxed: options.gate?.spawner ?? passThroughSpawner(), workingDir: dir, ...options.limits });
    const boundary = { ports: [] as number[] };
    const withdrawn = new Set<string>();
    const { afterCommand } = options;
    const registry = new CompositeToolRegistry([createBashTool({
      manager: mgr,
      workingDir: dir,
      permissionGate: allowAllGate(),
      getSessionKernel: () => fakeKernel({ denyOutboundPorts: boundary.ports }),
      getWithdrawnEnvNames: async () => new Set(withdrawn),
      ...(afterCommand ? { skeletonGuard: { beforeCommand: () => ({ afterCommand }) } } : {}),
    })]);
    const run = async (command: string, by: { signal?: AbortSignal; timeout?: number } = {}): Promise<string> =>
      String(await registry.executeTool("bash", { command, ...(by.timeout === undefined ? {} : { timeout: by.timeout }) }, by.signal ?? signal));
    /** 돌기 시작한 것을 본 뒤 멈춘다. */
    const aborted = async (): Promise<string> => {
      const ac = new AbortController();
      const result = run(`touch '${dir}/started'; sleep 20`, { signal: ac.signal });
      await vi.waitFor(() => expect(existsSync(join(dir, "started"))).toBe(true), 10_000);
      rmSync(join(dir, "started"));
      ac.abort();
      return result;
    };
    return { run, aborted, boundary, withdrawn };
  }

  const ways: Record<string, (s: ReturnType<typeof start>) => Promise<string>> = {
    중단: (s) => s.aborted(),
    "시간 초과": (s) => s.run("sleep 20", { timeout: 300 }),
    "exit 3": (s) => s.run("exit 3"),
  };
  it.each(Object.keys(ways))("T1 %s 뒤 다음 결과의 첫 줄이 폴더·변수가 초기화됐다고 알린다", async (way) => {
    const s = start();
    expect(restarts(await s.run("cd sub; export SPONGE_T=1"))).toEqual([]);
    expect(await s.run(`pwd; echo "[$SPONGE_T]"`)).toContain(`${dir}/sub\n[1]`);
    expect(restarts(await ways[way]!(s))).toEqual([]);
    const after = await s.run(`pwd; echo "[$SPONGE_T]"`);
    expect(after.split("\n")[0]).toBe(ENDED);
    expect(after).toContain(`stdout:\n${dir}\n[]\n`);
    expect(restarts(await s.run("true"))).toEqual([]);
  });

  it("T2 경계가 바뀐 뒤 첫 명령이 멈춰도 다음 결과에 경계 줄 하나가 남는다", async () => {
    const s = start();
    await s.run("true");
    s.boundary.ports = [1];
    expect(await s.aborted()).toBe("[ABORTED]");
    const lines = restarts(await s.run("true"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("the access boundary changed");
  });

  const WITHDRAWN =
    "[shell restarted — a skill was turned off and its environment variables were taken out, so cwd and environment variables were reset and background processes started in the old shell were ended]";
  it("T9 끈 스킬의 키를 거둔 뒤 첫 결과가 그 사유와 초기화를 알린다", async () => {
    const s = start();
    await s.run("cd sub; export SPONGE_T=1");
    s.withdrawn.add("SPONGE_T_KEY");
    const after = await s.run(`pwd; echo "[$SPONGE_T]"`);
    expect(after.split("\n")[0]).toBe(WITHDRAWN);
    expect(after).toContain(`stdout:\n${dir}\n[]\n`);
    expect(restarts(await s.run("true"))).toEqual([]);
  });

  it("T10 키를 거둔 뒤 첫 명령이 멈춰도 다음 결과에 그 줄 하나가 남는다", async () => {
    const s = start();
    await s.run("true");
    s.withdrawn.add("SPONGE_T_KEY");
    expect(await s.aborted()).toBe("[ABORTED]");
    expect(restarts(await s.run("true"))).toEqual([WITHDRAWN]);
  });

  it("DOC1 폴더 접근 문서가 경계 줄을 그대로 인용한다", async () => {
    const s = start();
    await s.run("true");
    s.boundary.ports = [1];
    const line = (await s.run("true")).split("\n")[0]!;
    expect(line).toBe(
      "[shell restarted — the access boundary changed, so cwd and environment variables were reset and background processes started in the old shell were ended]",
    );
    for (const lang of ["ko", "en"]) {
      const guide = readFileSync(new URL(`../../../../docs/${lang}/10-folder-access.md`, import.meta.url), "utf8");
      expect(guide).toContain(line);
      expect(guide).not.toContain("boundary changed, so cwd and environment variables were reset]");
    }
  });

  it("T3 셸이 끝난 뒤 동시에 부른 두 명령 가운데 하나만 알린다", async () => {
    const s = start();
    await s.run("exit 3");
    const both = await Promise.all([s.run("echo a"), s.run("echo b")]);
    expect(both.flatMap(restarts)).toEqual([ENDED]);
  });

  const CLOSED =
    "[shell restarted — the previous shell was closed after being unused, so cwd and environment variables were reset]";
  /** 살아 있는 셸을 가진 도구와, 그 셸을 매니저가 거두게 하는 두 길. */
  function reapable(by: "주기 정리" | "개수 한도") {
    let now = 0;
    const s = start({ limits: { idleTimeoutMs: 1_000, maxShells: 1, nowMs: () => now } });
    const reap = (): void => {
      now += 1_001;
      if (by === "주기 정리") {
        // @ts-expect-error access private sweep for deterministic test
        mgr.sweepIdle();
      } else {
        mgr.getOrCreate("other", { kernel: fakeKernel() });
      }
    };
    return { ...s, reap };
  }

  it.each(["주기 정리", "개수 한도"] as const)("T6 %s 로 거둔 뒤의 첫 결과가 폴더·변수가 초기화됐다고 알린다", async (by) => {
    const s = reapable(by);
    await s.run("cd sub; export SPONGE_T=1");
    s.reap();
    const after = await s.run(`pwd; echo "[$SPONGE_T]"`);
    expect(after.split("\n")[0]).toBe(CLOSED);
    expect(after).toContain(`stdout:\n${dir}\n[]\n`);
    expect(restarts(await s.run("true"))).toEqual([]);
  });

  it("T7 거둔 뒤 동시에 부른 두 명령 가운데 하나만 알린다", async () => {
    const s = reapable("주기 정리");
    await s.run("true");
    s.reap();
    const both = await Promise.all([s.run("echo a"), s.run("echo b")]);
    expect(both.flatMap(restarts)).toEqual([CLOSED]);
  });

  it("T8 거둔 뒤 첫 명령이 멈추면 다음 결과는 마지막에 잃은 셸의 줄 하나다", async () => {
    const s = reapable("주기 정리");
    await s.run("true");
    s.reap();
    expect(await s.aborted()).toBe("[ABORTED]");
    expect(restarts(await s.run("true"))).toEqual([ENDED]);
  });

  it.each([
    ["PM-34 T4 확인했으면", true],
    ["PM-34 T5 확인하지 못했으면 남은 것 알림을 앞에 두고", false],
  ] as const)("%s 스스로 끝난 셸의 뼈대 확인은 끝 확인 뒤에 돈다", async (_name, confirmed) => {
    const gate = gatedSpawner();
    let removed = false;
    const s = start({ gate, afterCommand: () => (removed ? "[put back]" : "") });
    const result = s.run("exit 3");
    await vi.waitFor(() => expect(gate.ends).toHaveLength(1), 10_000);
    removed = true;
    gate.ends[0]!.release(confirmed);
    const lines = (await result).split("\n");
    expect(lines[0]).toContain("shell exited (");
    expect(lines.slice(1)).toEqual(confirmed ? ["[put back]"] : [LEFT, "[put back]"]);
  });
});
