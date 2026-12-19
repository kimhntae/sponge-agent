/** PM-33 셸이 명령 속 주소를 묻는 자리 — 경로 승인보다 먼저, 명령의 제한 시간 밖에서 (T-2040 §5 P4·T2·S9·N1). */
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthorizeWebAddresses, WebAddressOutcome } from "../../../../src/contracts/security/web-grants.js";
import { createBashTool } from "../../../../src/adapters/tools/bash/persistent-registry.js";
import { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { allowAllGate } from "../../../helpers/allow-all-gate.js";
import { fakeKernel, passThroughSpawner } from "../../../helpers/fake-kernel.js";

const signal = new AbortController().signal;
let manager: PersistentShellManager | undefined;
afterEach(async () => {
  await manager?.disposeAll();
});

function shell(authorize: AuthorizeWebAddresses) {
  manager = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: tmpdir() });
  const gate = allowAllGate();
  const checked = vi.spyOn(gate, "checkTool");
  const registry = new CompositeToolRegistry([
    createBashTool({ manager, workingDir: tmpdir(), permissionGate: gate, getSessionKernel: () => fakeKernel(), authorizeAddresses: authorize }),
  ]);
  return { checked, run: async (input: object) => String(await registry.executeTool("bash", input, signal)) };
}

// 실제로 나가지 않게 주소는 셸 함수의 인자로 둔다 — 판정은 명령의 글자만 본다.
const COMMAND = "open_it() { echo ran; }; open_it https://b.test/x";
const denied: WebAddressOutcome = { ok: false, reason: "denied", site: "b.test" };

describe("셸의 웹 주소 판정", () => {
  it("PM-33 P4·S9 거부하면 경로 판정까지 가지 않고 명령도 돌지 않는다", async () => {
    const authorize = vi.fn<AuthorizeWebAddresses>(async () => denied);
    const t = shell(authorize);
    const result = await t.run({ command: COMMAND });
    expect(result).toMatch(/^\[DENIED: .*b\.test/);
    expect(result).not.toContain("stdout:");
    expect(t.checked).not.toHaveBeenCalled();
    expect(authorize).toHaveBeenCalledWith({ toolName: "bash", uses: [expect.objectContaining({ site: "b.test" })], command: COMMAND });
  });

  it("PM-33 S8 주소가 없는 명령은 묻지 않는다", async () => {
    const authorize = vi.fn<AuthorizeWebAddresses>(async () => denied);
    expect(await shell(authorize).run({ command: "echo hi" })).toContain("hi");
    expect(authorize).not.toHaveBeenCalled();
  });

  it("PM-33 T2 명령의 제한 시간보다 오래 기다린 뒤 승인해도 돈다", async () => {
    const t = shell(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      return { ok: true };
    });
    expect(await t.run({ command: COMMAND, timeout: 1_000 })).toContain("ran");
  });

  it("PM-33 저장하지 못한 승인은 결과에 알린다", async () => {
    expect(await shell(async () => ({ ok: true, unsaved: true })).run({ command: COMMAND })).toMatch(/^\[[^\]]+\]\nstdout:/);
  });
});
