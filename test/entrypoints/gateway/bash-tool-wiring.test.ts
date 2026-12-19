import { describe, it, expect, afterEach } from "vitest";
import { tmpdir } from "node:os";
import { createToolRegistry } from "../../../src/app/bootstrap/tools.js";
import { fakeToolSession, fakeToolShell, toolEnv } from "../../helpers/tool-session.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import type { StructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { allowAllGate } from "../../helpers/allow-all-gate.js";
import { fakeKernel, passThroughSpawner } from "../../helpers/fake-kernel.js";
import { claudecode } from "../../helpers/web-tool-deps.js";

describe("bash-tool-wiring (gateway sessionAwareExecute pattern)", () => {
  let shellManager: PersistentShellManager;

  afterEach(async () => {
    await shellManager?.disposeAll();
  });

  function makeRegistry(sessionKey: string, sessionCwds?: Map<string, string>) {
    // T-1526: the shell's manager and gate come from the environment, its key·basis·kernel from the session handle.
    return createToolRegistry(
      toolEnv({
        // web_search가 노출되려면 auto 체인에 후보가 하나는 있어야 한다 — claude-native 가용성.
        enabledProviders: claudecode(true),
        shellManager,
        // 모든 명령을 통과시키는 게이트 — 이탈도 승인한다(이 파일은 배선을 보지 권한을 보지 않는다).
        permissionGate: allowAllGate(),
      }),
      fakeToolSession({
        key: normalizeStoreSessionKey(sessionKey),
        workingDir: sessionCwds?.get(sessionKey) ?? tmpdir(),
        shell: fakeToolShell({ kernel: () => fakeKernel() }),
      }),
    );
  }

  // TC-4: web 도구 회귀 없음 — bash와 web 도구 공존
  it("TC-4: registry includes both bash and web tools", async () => {
    shellManager = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: tmpdir() });
    const registry = makeRegistry("test-session");
    const tools = await registry.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("bash");
    expect(names).toContain("web_fetch");
    expect(names).toContain("web_search");
  });

  // TC-CWD-6: sessionCwds → registry → shell workingDir 반영
  it("TC-CWD-6: sessionCwds workingDir is passed through to the shell", async () => {
    const signal = new AbortController().signal;
    const sessionCwds = new Map<string, string>([["session-project", tmpdir()]]);
    shellManager = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: "/should-not-use" });
    const registry = makeRegistry("session-project", sessionCwds);
    const result = await registry.executeTool("bash", { command: "pwd" }, signal);
    expect(result as string).toContain(tmpdir());
  });

  // shell 생성 시 bash.shell.created 로그 발행
  it("PersistentShellManager logs bash.shell.created on first access", () => {
    const events: string[] = [];
    const mockLogger = {
      info: (event: string) => { events.push(event); },
      warn: () => {},
      error: () => {},
      debug: () => {},
      child: () => mockLogger,
    } satisfies Partial<StructuredLogger> as unknown as StructuredLogger;

    shellManager = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: tmpdir(), logger: mockLogger });
    shellManager.getOrCreate("obs-session", { kernel: fakeKernel() });
    expect(events).toContain("bash.shell.created");
  });
});
