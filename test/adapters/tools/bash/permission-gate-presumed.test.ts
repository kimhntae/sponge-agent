/**
 * bash 게이트 — 추정 쓰기의 근거와 읽기 승인 경로 (T-1233, 명세 PM-08·PM-09). run 20261112_t1233-bash-guess-write §5 G1~G14.
 *
 * 존재하지 않는 루트(`/h/u`, 밖 `/o`)로 돈다 — 게이트의 realpath 가 픽스처와 어긋나지 않게(write-first 테스트와 같은 방식).
 */
import { describe, expect, it, vi } from "vitest";
import { BashPermissionGate } from "../../../../src/adapters/tools/bash/permission-gate.js";
import type { ToolDefinition } from "../../../../src/contracts/tools/registry.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import type { SandboxBackend, SandboxSpec } from "../../../../src/contracts/security/sandbox.js";
import type { PathGrantView } from "../../../../src/contracts/security/path-tier.js";
import type { PathApprovalOutcome, RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { fillTemplate } from "../../../../src/core/text/template.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

const tool: ToolDefinition = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);
const H = "/h/u";
const P = `${H}/.sponge/projects/daily`;
const SEALED = `${H}/.ssh`;
const readOnlySentence = (path: string) => fillTemplate(MODEL_COPY.deny.approval.readOnlyGrant, { path });

function harness(over: { readGrants?: string[]; writeGrants?: string[]; answer?: PathApprovalOutcome } = {}) {
  const spec: SandboxSpec = makeSandboxSpec({
    writePaths: [P, ...(over.writeGrants ?? [])],
    denyReadPaths: [`${H}/.sponge`, SEALED],
    allowReadPaths: [P],
  });
  const view: PathGrantView = {
    home: P,
    ownSharedDir: null,
    sharedZone: { dir: `${H}/.sponge/shared`, userSkillsDir: `${H}/.sponge/shared/skills` },
    readGrants: over.readGrants ?? [],
    degraded: false,
    outsideAskable: true,
    bypass: null,
    tempZones: [],
  };
  const answer = over.answer ?? { granted: false as const, reason: "denied" as const };
  const approval = vi.fn<RequestPathApproval>(async () => answer);
  const gate = new BashPermissionGate({ homeDir: H, logger: new InMemoryStructuredLogger() });
  const ctx: ChannelContext = {
    channelId: "owner",
    channelType: "cli",
    sessionKey: "project:daily:main",
    isOwner: true,
    workspaceRoot: P,
    sandbox: spec,
    pathGrants: view,
    requestPathApproval: approval,
  };
  const check = (command: string, leaveToKernel?: SandboxBackend) =>
    gate.checkTool(tool, leaveToKernel === undefined ? { command } : { command, leaveToKernel }, ctx);
  const accesses = () => approval.mock.calls.map(([req]) => req.accesses);
  return { check, approval, accesses };
}

describe("BashPermissionGate — 접근 근거 (PM-08)", () => {
  it("PM-08 G1 목록 밖 명령의 밖 경로는 추정 쓰기로 묻는다", async () => {
    const h = harness();
    await h.check("jq . /o/x.json");
    expect(h.accesses()).toEqual([[{ path: "/o/x.json", mode: "write", basis: "presumed" }]]);
  });

  it("G2 리다이렉트 대상은 추정이 아니다", async () => {
    const h = harness();
    await h.check("echo hi > /o/x");
    expect(h.accesses()[0]!.every((a) => a.basis !== "presumed")).toBe(true);
  });

  it("G3 한 요청 안에서 경로마다 근거가 갈린다", async () => {
    const h = harness();
    await h.check("jq . /o/a > /o/b");
    const byPath = new Map(h.accesses()[0]!.map((a) => [a.path, a.basis]));
    expect(byPath.get("/o/a")).toBe("presumed");
    expect(byPath.get("/o/b")).not.toBe("presumed");
  });

  it("G4 삭제·이동 피연산자는 추정이 아니다", async () => {
    for (const command of ["mv /o/a /o/b", "rm /o/a"]) {
      const h = harness();
      await h.check(command);
      expect(h.accesses()[0]!.length, command).toBeGreaterThan(0);
      expect(h.accesses()[0]!.every((a) => a.basis !== "presumed"), command).toBe(true);
    }
  });
});

describe("BashPermissionGate — 읽기 승인 있는 추정 쓰기 (PM-08·PM-09)", () => {
  it("PM-08 G6 읽기 승인 경로의 추정 쓰기는 묻지 않고, 실제 run 이면 읽기만 안내가 붙는다", async () => {
    const h = harness({ readGrants: ["/o/x.json"] });
    const result = await h.check("jq . /o/x.json", "macos-seatbelt");
    expect(h.approval).not.toHaveBeenCalled();
    expect(result.verdict).toBe("allow");
    if (result.verdict !== "allow") return;
    expect(result.kernelRefusalNotice).toContain(readOnlySentence("/o/x.json"));
    expect(result.kernelRefusalSeen?.("cp: /o/x.json: Operation not permitted")).toBe(true);
    expect(result.kernelRefusalSeen?.("jq: error: parse error")).toBe(false);
  });

  it("PM-08 G7 사전 점검(커널 없음)도 묻지 않고 허용하되 안내는 없다", async () => {
    const h = harness({ readGrants: ["/o/x.json"] });
    expect(await h.check("jq . /o/x.json")).toEqual({ verdict: "allow" });
    expect(h.approval).not.toHaveBeenCalled();
  });

  it("PM-09 G8 읽기 승인이 있어도 리다이렉트 쓰기는 묻는다", async () => {
    const h = harness({ readGrants: ["/o/x.json"] });
    await h.check("echo hi > /o/x.json", "macos-seatbelt");
    expect(h.approval).toHaveBeenCalledTimes(1);
  });

  it("PM-09 G9 읽기 승인이 있어도 이동 피연산자는 묻는다", async () => {
    const h = harness({ readGrants: ["/o/x.json"] });
    await h.check("mv /o/x.json /o/y", "macos-seatbelt");
    expect(h.approval).toHaveBeenCalledTimes(1);
    expect(h.accesses()[0]!.map((a) => a.path)).toContain("/o/x.json");
  });

  it("G10 쓰기 승인 경로는 묻지 않고 읽기만 안내도 없다", async () => {
    const h = harness({ writeGrants: ["/o/x.json"] });
    expect(await h.check("jq . /o/x.json", "macos-seatbelt")).toEqual({ verdict: "allow" });
    expect(h.approval).not.toHaveBeenCalled();
  });

  it("PM-08 G11 읽기만 답이면 허용하고 한 번 쓰기 경로 없이 읽기만 안내가 붙는다", async () => {
    const h = harness({ answer: { granted: true, scope: "session", readOnly: true } });
    const result = await h.check("jq . /o/x.json", "macos-seatbelt");
    expect(result.verdict).toBe("allow");
    if (result.verdict !== "allow") return;
    expect(result.oneShotWritePaths).toBeUndefined();
    expect(result.kernelRefusalNotice).toContain(readOnlySentence("/o/x.json"));
  });

  it("G11b 읽기만 답이 기록 실패로 한 번이 돼도 쓰기 경로를 열지 않는다", async () => {
    const h = harness({ answer: { granted: true, scope: "once", readOnly: true } });
    const result = await h.check("jq . /o/x.json", "macos-seatbelt");
    expect(result.verdict).toBe("allow");
    if (result.verdict !== "allow") return;
    expect(result.oneShotWritePaths).toBeUndefined();
  });

  it("PM-08 G12 한 번 답이면 그 경로가 한 번 쓰기 경로로 실리고 안내는 없다", async () => {
    const h = harness({ answer: { granted: true, scope: "once" } });
    expect(await h.check("jq . /o/x.json", "macos-seatbelt")).toEqual({ verdict: "allow", oneShotWritePaths: ["/o/x.json"] });
  });

  it("G13 거절은 거부", async () => {
    const h = harness();
    expect((await h.check("jq . /o/x.json", "macos-seatbelt")).verdict).toBe("deny");
  });

  it("PM-06 G14 봉인 경로는 읽기 승인으로 꾸며도 묻지 않고, 커널 없는 판정은 거부·실제 run 은 봉인 안내다", async () => {
    const h = harness({ readGrants: [SEALED] });
    expect((await h.check(`jq . ${SEALED}/id_rsa`)).verdict).toBe("deny");
    const run = await h.check(`jq . ${SEALED}/id_rsa`, "macos-seatbelt");
    expect(h.approval).not.toHaveBeenCalled();
    if (run.verdict === "allow") {
      expect(run.kernelRefusalNotice).toBeDefined();
      expect(run.kernelRefusalNotice).not.toContain(readOnlySentence(`${SEALED}/id_rsa`));
    }
  });
});

/** T-2275 — `readlink` 는 쓰기로 추정하지 않고 읽기로 묻는다. */
describe("BashPermissionGate — readlink (T-2275, PM-05·PM-08)", () => {
  it.each(["readlink /o/x", "readlink -f /o/x"])("PM-05 PM-08 G1 %s — 밖 경로를 읽기로 묻고, 거절하면 거부한다", async (command) => {
    const h = harness();
    expect((await h.check(command)).verdict).toBe("deny");
    expect(h.accesses()).toEqual([[{ path: "/o/x", mode: "read" }]]);
  });

  it.each(["readlink /etc/localtime", "readlink -f /etc/localtime"])("PM-05 G2 %s — cat 과 같은 접근을 읽기로 묻는다", async (command) => {
    const h = harness();
    await h.check(command);
    const cat = harness();
    await cat.check("cat /etc/localtime");
    expect(h.accesses()[0]!.length).toBeGreaterThan(0);
    expect(h.accesses()[0]!.every((a) => a.mode === "read")).toBe(true);
    expect(h.accesses()).toEqual(cat.accesses());
  });

  it("G3 리다이렉트로 쓰는 경로는 그대로 쓰기로 묻는다", async () => {
    const h = harness();
    await h.check("readlink /o/a > /o/b");
    const cat = harness();
    await cat.check("cat /o/a > /o/b");
    const written = h.accesses()[0]!.find((a) => a.path === "/o/b");
    expect(written?.mode).toBe("write");
    expect(written?.basis).not.toBe("presumed");
    expect(h.accesses()).toEqual(cat.accesses());
  });

  it("G4 다른 명령(stat)은 그대로 추정 쓰기로 묻는다", async () => {
    const h = harness();
    await h.check("stat /o/x");
    expect(h.accesses()).toEqual([[{ path: "/o/x", mode: "write", basis: "presumed" }]]);
  });

  it("PM-08 G5 읽기 승인이 있으면 묻지 않고, 읽기만 안내도 붙지 않는다", async () => {
    const h = harness({ readGrants: ["/o/x"] });
    const result = await h.check("readlink /o/x", "macos-seatbelt");
    expect(h.approval).not.toHaveBeenCalled();
    expect(result.verdict).toBe("allow");
    if (result.verdict !== "allow") return;
    expect(result.kernelRefusalNotice ?? "").not.toContain(readOnlySentence("/o/x"));
  });
});

/**
 * run 20261226_leading-redirect-command-t2327 §5 GT — 앞에 온 리다이렉트가 tee 의 쓰기를 추정으로 낮추면, 읽기 승인이 있는
 * 밖 경로에 묻지 않고 쓰러 간다. 리다이렉트는 집 안에 두어 밖 경로 하나만 물을 이유가 되게 한다.
 */
describe("BashPermissionGate — 앞에 온 리다이렉트 뒤의 밖 쓰기 (T-2327)", () => {
  it.each([
    ["GT-1", `> ${P}/out env tee /o/a`],
    ["GT-2", `env > ${P}/out tee /o/a`],
    ["GT-2", "2>&1 env tee /o/a"],
  ])("PM-04 %s 읽기 승인만 있는 밖 경로의 쓰기를 묻는다: %s", async (_id, command) => {
    const h = harness({ readGrants: ["/o/a"] });
    const result = await h.check(command);
    expect(h.approval).toHaveBeenCalledTimes(1);
    const accesses = h.accesses()[0]!;
    expect(accesses).toHaveLength(1);
    expect(accesses[0]).toMatchObject({ path: "/o/a", mode: "write" });
    expect(accesses[0]!.basis).not.toBe("presumed");
    expect(result.verdict).toBe("deny");
  });

  it("PM-05 GT-3 앞에 쓴 명령과 뒤에 쓴 명령의 승인 요청이 같다", async () => {
    const asked = async (command: string) => {
      const h = harness();
      await h.check(command);
      expect(h.approval, command).toHaveBeenCalledTimes(1);
      return [...h.accesses()[0]!].sort((a, b) => a.path.localeCompare(b.path));
    };
    const leading = await asked("> /o/b env tee /o/a");
    expect(leading).toEqual(await asked("env tee /o/a > /o/b"));
    expect(leading.map((a) => [a.path, a.mode])).toEqual([
      ["/o/a", "write"],
      ["/o/b", "write"],
    ]);
    expect(leading.every((a) => a.basis !== "presumed")).toBe(true);
  });

  it("PM-05 GT-7 부르기만 하는 시스템 프로그램은 앞에 리다이렉트가 와도 묻지 않는다", async () => {
    const leading = harness();
    await leading.check(`> ${P}/out /usr/bin/head /o/a`);
    const trailing = harness();
    await trailing.check(`/usr/bin/head /o/a > ${P}/out`);
    expect(leading.approval).toHaveBeenCalledTimes(1);
    expect(leading.accesses()[0]!.map((a) => a.path)).toEqual(["/o/a"]);
    expect(leading.accesses()).toEqual(trailing.accesses());
  });

  it("PM-05 GT-8 그 프로그램 파일에 쓰는 리다이렉트는 계속 묻는다", async () => {
    const h = harness();
    await h.check("> /usr/bin/head /usr/bin/head /o/a");
    const program = h.accesses()[0]!.find((a) => a.path === "/usr/bin/head");
    expect(program?.mode).toBe("write");
    expect(program?.basis).not.toBe("presumed");
  });
});
