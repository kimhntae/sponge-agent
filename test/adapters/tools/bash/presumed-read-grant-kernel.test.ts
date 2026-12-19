/**
 * 읽기 승인 경로의 추정 쓰기 — 실제 게이트 + 실제 커널 (T-1233, 명세 PM-08·PM-07·PM-09).
 * run 20261112_t1233-bash-guess-write §5 K1~K3.
 *
 * 게이트는 읽기 승인만 있는 경로의 추정 쓰기를 묻지 않고 통과시킨다. 쓰기는 쓰기 승인 목록에만 열려 있으므로
 * 그 명령이 실제로 쓰면 커널이 막고, 출력 끝에 "읽기만 승인된 경로" 안내가 붙는다.
 */
import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { createBashTool } from "../../../../src/adapters/tools/bash/persistent-registry.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { BashPermissionGate } from "../../../../src/adapters/tools/bash/permission-gate.js";
import type { PathApprovalOutcome } from "../../../../src/contracts/security/approval.js";
import type { PathGrant } from "../../../../src/contracts/security/path-tier.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { fillTemplate } from "../../../../src/core/text/template.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import { describeKernel, machineKernel } from "../../../helpers/kernel-backend.js";

describeKernel("T-1233 읽기 승인 경로의 추정 쓰기 — 게이트는 묻지 않고 커널이 쓰기를 막는다", () => {
  let f: SharedZoneFixture;
  let manager: PersistentShellManager | undefined;
  let approvals: number;
  let outside: string;
  let target: string;
  let source: string;

  beforeEach(() => {
    f = makeSharedZoneFixture();
    approvals = 0;
    outside = path.join(path.dirname(path.dirname(f.homeDir)), "outside");
    mkdirSync(outside, { recursive: true });
    target = path.join(outside, "x.json");
    writeFileSync(target, "ORIGINAL\n");
    source = path.join(f.projectDir, "a.txt");
    mkdirSync(f.projectDir, { recursive: true });
    writeFileSync(source, "NEW\n");
  });
  afterEach(async () => {
    await manager?.disposeAll();
    manager = undefined;
    f.cleanup();
  });

  function registryFor(sessionGrants: readonly PathGrant[], answer: PathApprovalOutcome): CompositeToolRegistry {
    manager = new PersistentShellManager({ workingDir: f.projectDir });
    const boundary = f.boundary({ trust: "live-owner", sessionGrants });
    return new CompositeToolRegistry([createBashTool({
      manager,
      permissionGate: new BashPermissionGate({ homeDir: f.homeDir }),
      workingDir: f.projectDir,
      sessionKey: f.sessionKey,
      getSessionKernel: () => machineKernel(boundary.spec),
      getChannelContext: () => ({
        channelId: f.sessionKey,
        channelType: "cli",
        sessionKey: f.sessionKey,
        isOwner: true,
        workspaceRoot: f.projectDir,
        sandbox: boundary.spec,
        pathGrants: boundary.grants,
        requestPathApproval: async () => {
          approvals += 1;
          return answer;
        },
      }),
    })]);
  }
  const bash = async (registry: CompositeToolRegistry, command: string) =>
    String(await registry.executeTool("bash", { command }, new AbortController().signal));
  const denied: PathApprovalOutcome = { granted: false, reason: "denied" };

  it("PM-09 K1 읽기 승인만 있는 밖 파일에 추정 쓰기 명령(cp)이 쓰면 — 창 0, 커널이 막고, 읽기만 안내가 붙는다", async () => {
    const registry = registryFor([{ path: target, mode: "read" }], denied);
    const out = await bash(registry, `cp ${source} ${target}`);
    expect(approvals).toBe(0);
    expect(readFileSync(target, "utf8")).toBe("ORIGINAL\n");
    expect(out).toContain(fillTemplate(MODEL_COPY.deny.approval.readOnlyGrant, { path: target }));
  }, 30_000);

  it("PM-07 K2 같은 읽기 승인 아래 목록 밖 읽기 명령(sort)은 묻지 않고 성공한다", async () => {
    const registry = registryFor([{ path: target, mode: "read" }], denied);
    const out = await bash(registry, `sort ${target}`);
    expect(approvals).toBe(0);
    expect(out).toContain("ORIGINAL");
  }, 30_000);

  it("PM-07 K3 승인이 없으면 묻고, 한 번 승인하면 그 쓰기가 실제로 된다 — 다시 치면 다시 묻는다", async () => {
    const registry = registryFor([], { granted: true, scope: "once" });
    await bash(registry, `cp ${source} ${target}`);
    expect(approvals).toBe(1);
    expect(readFileSync(target, "utf8")).toBe("NEW\n");
    await bash(registry, `cp ${source} ${target}`);
    expect(approvals).toBe(2);
  }, 30_000);
});
