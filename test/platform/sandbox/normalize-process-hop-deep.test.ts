/**
 * `processRelativeHop` — 부모 안쪽 어느 깊이의 링크도 같은 hop 규칙으로 따라간다 (run 20261105_t343-relative-hop §5, T-343).
 *
 * 예전에는 hop 마다 부모를 Gateway 의 realpath 로 풀어, Linux 에서 `/tmp/p -> /proc/self` 아래 `/tmp/p/fd/2` 가
 * `/proc/<Gateway pid>/fd/2` 가 됐다. macOS 에는 `/proc` 이 없어 실 fs 로 재현할 수 없으므로 링크 읽기를 가짜로
 * 주입한다. 모든 케이스에 Linux 의 `/proc/self -> "1234"` 를 넣는다 — 결과에 `1234` 가 보이면 Gateway pid 가 섞인 것이다.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { symlinkSync } from "node:fs";
import path from "node:path";
import { MAX_LINK_HOPS, processRelativeHop } from "../../../src/platform/sandbox/normalize.js";
import { isProcessRelativePath } from "../../../src/core/security/proc-path.js";
import { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { createBashTool } from "../../../src/adapters/tools/bash/persistent-registry.js";
import { CompositeToolRegistry } from "../../../src/adapters/tools/composite.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../helpers/shared-zone-fixture.js";
import { describeKernel, machineKernel } from "../../helpers/kernel-backend.js";
import { defineTool } from "../../../src/adapters/tools/define-tool.js";
import type { ChannelContext } from "../../../src/contracts/channels/adapter.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../helpers/tool-security.js";

interface FakeLinks {
  readonly readLink: (target: string) => string | null;
  /** 모든 readLink 호출 수. */
  readonly calls: () => number;
  /** 링크로 읽힌(null 이 아닌) 호출 수. */
  readonly linkReads: () => number;
}

function fakeLinks(links: Record<string, string>): FakeLinks {
  const table = new Map<string, string>(Object.entries({ "/proc/self": "1234", ...links }));
  let calls = 0;
  let linkReads = 0;
  return {
    readLink: (target) => {
      calls++;
      const next = table.get(target) ?? null;
      if (next !== null) linkReads++;
      return next;
    },
    calls: () => calls,
    linkReads: () => linkReads,
  };
}

const hop = (lexical: string, links: Record<string, string>): string | null =>
  processRelativeHop(lexical, fakeLinks(links).readLink);

describe("processRelativeHop — 중간 부모 링크 (T-343)", () => {
  const P = { "/tmp/p": "/proc/self" };

  it("C1 /tmp/p -> /proc/self 아래 두 단계 /tmp/p/fd/2 는 /proc/self/fd/2", () => {
    const result = hop("/tmp/p/fd/2", P);
    expect(result).toBe("/proc/self/fd/2");
    expect(result).not.toContain("1234");
  });

  it("C2 세 단계 이상도 같은 규칙", () => {
    expect(hop("/tmp/p/a/b/c", P)).toBe("/proc/self/a/b/c");
  });

  it("C3 한 단계 /tmp/p/environ 은 /proc/self/environ (T-338 회귀)", () => {
    expect(hop("/tmp/p/environ", P)).toBe("/proc/self/environ");
  });

  it("C4 링크 대상 안쪽의 중간 부모도 따라간다", () => {
    const links = { ...P, "/tmp/x": "/tmp/p/fd/2" };
    expect(hop("/tmp/x", links)).toBe("/proc/self/fd/2");
    expect(hop("/tmp/x/y", links)).toBe("/proc/self/fd/2/y");
  });

  it("C5 상대 대상은 링크가 있는 폴더 기준", () => {
    expect(hop("/tmp/q/fd/1", { "/tmp/q": "../proc/self" })).toBe("/proc/self/fd/1");
  });

  it("C6 사슬 a -> b -> /proc/self 아래 a/fd/1", () => {
    expect(hop("/tmp/a/fd/1", { "/tmp/a": "/tmp/b", "/tmp/b": "/proc/self" })).toBe("/proc/self/fd/1");
  });

  it("C6b /dev/fd 로 가는 링크 아래 두 단계도 술어에 걸린다", () => {
    const result = hop("/tmp/d/sub/2", { "/tmp/d": "/dev/fd" });
    expect(result).not.toBeNull();
    expect(isProcessRelativePath(result!)).toBe(true);
    expect(result).toBe("/dev/fd/sub/2");
  });

  it("R1 일반 링크(macOS /tmp 꼴) 아래는 null", () => {
    expect(hop("/tmp/foo/bar", { "/tmp": "/private/tmp" })).toBeNull();
  });

  it("R2 링크 없는 경로는 null", () => {
    expect(hop("/home/u/a/b", {})).toBeNull();
  });

  it("R3 리터럴 프로세스 경로는 그대로 — /proc/self 를 읽어 풀지 않는다", () => {
    const fake = fakeLinks({});
    expect(processRelativeHop("/proc/self/fd/1", fake.readLink)).toBe("/proc/self/fd/1");
    expect(processRelativeHop("/dev/stdout", fake.readLink)).toBe("/dev/stdout");
    expect(fake.linkReads()).toBe(0);
  });

  it("L1 순환 l1 <-> l2 는 예외 없이 null", () => {
    expect(hop("/tmp/l1/x", { "/tmp/l1": "/tmp/l2", "/tmp/l2": "/tmp/l1" })).toBeNull();
  });

  it("L2 상한 경계 — MAX_LINK_HOPS 개 사슬은 따라가고 하나 더면 null", () => {
    const chain = (length: number): Record<string, string> => {
      const links: Record<string, string> = {};
      for (let i = 0; i < length - 1; i++) links[`/tmp/c${i}`] = `/tmp/c${i + 1}`;
      links[`/tmp/c${length - 1}`] = "/proc/self";
      return links;
    };
    expect(hop("/tmp/c0/fd/1", chain(MAX_LINK_HOPS))).toBe("/proc/self/fd/1");
    expect(hop("/tmp/c0/fd/1", chain(MAX_LINK_HOPS + 1))).toBeNull();
  });

  it("L3 상한은 부모 걷기까지 한 번의 판정 전체가 나눠 쓴다", () => {
    const links: Record<string, string> = {};
    let prev = "/tmp";
    const names: string[] = [];
    for (let i = 0; i < 20; i++) {
      links[`${prev}/s${i}`] = `${prev}/t${i}a`;
      links[`${prev}/t${i}a`] = `${prev}/t${i}b`;
      links[`${prev}/t${i}b`] = `${prev}/real${i}`;
      prev = `${prev}/real${i}`;
      names.push(`s${i}`);
    }
    links[`${prev}/x`] = "/proc/self";
    const fake = fakeLinks(links);
    expect(processRelativeHop(`/tmp/${names.join("/")}/x/fd`, fake.readLink)).toBeNull();
    expect(fake.linkReads()).toBeLessThanOrEqual(MAX_LINK_HOPS);
  });

  it("L4 자기 아래를 가리키는 사슬도 호출 수가 폭발하지 않는다", () => {
    const fake = fakeLinks({ "/tmp/a": "/tmp/a/a" });
    expect(processRelativeHop("/tmp/a/a/a/a/a/a/a/a", fake.readLink)).toBeNull();
    expect(fake.calls()).toBeLessThan(1000);
  });

  it("D-1 대상 안의 .. 는 앞 항목이 풀린 뒤의 부모 (커널 의미)", () => {
    expect(hop("/tmp/x/1", { ...P, "/tmp/x": "/tmp/p/../self/fd" })).toBe("/proc/self/fd/1");
  });

  it("D-2 .. 로 /proc 밖에 닿으면 일반 경로라 null", () => {
    expect(hop("/tmp/y", { ...P, "/tmp/y": "/tmp/p/../../tmp/z" })).toBeNull();
  });
});

/**
 * T-1513 — 같은 규칙을 실제 Linux `/proc/self` 링크로 본다(가짜 readLink 가 아니다). 2026-11-27 실커널 측정:
 * 게이트는 `<tmp>/p/fd/2` 쓰기를 `shell-proc-write` 로 거부하고, `ls <tmp>/p/fd/` 는 `/proc/self/fd` 읽기 승인을 묻는다.
 * Gateway(=이 테스트 프로세스) pid 가 든 `/proc/<숫자>` 는 어디에도 없어야 한다. 거부 문구의 경로 글자는 단언하지 않는다
 * — 옛 TC-LNX-08 의 Fail 기준(Gateway pid 경로가 보이면 실패)만 지킨다(사용자 결정 2026-11-28, T-1728 에서 TC 폐기).
 */
describeKernel(
  "processRelativeHop — 실제 /proc/self 링크 (T-1513, 옛 TC-LNX-08)",
  () => {
    let f: SharedZoneFixture;
    let manager: PersistentShellManager | undefined;
    let asked: string[];
    let link: string;

    beforeEach(() => {
      f = makeSharedZoneFixture();
      asked = [];
      link = path.join(f.tmp, "p");
      symlinkSync("/proc/self", link);
    });
    afterEach(async () => {
      await manager?.disposeAll();
      manager = undefined;
      f.cleanup();
    });

    function channel(): ChannelContext {
      const boundary = f.boundary({ trust: "live-owner" });
      return {
        channelId: f.sessionKey,
        channelType: "cli",
        sessionKey: f.sessionKey,
        isOwner: true,
        workspaceRoot: f.projectDir,
        sandbox: boundary.spec,
        pathGrants: boundary.grants,
        requestPathApproval: async (request) => {
          asked.push(...request.accesses.map((access) => `${access.mode} ${access.path}`));
          return { granted: true, scope: "once" };
        },
      };
    }
    const gate = () => new BashPermissionGate({ homeDir: f.homeDir });
    const bash = async (command: string) => {
      manager = new PersistentShellManager({ workingDir: f.projectDir });
      const ctx = channel();
      const registry = new CompositeToolRegistry([createBashTool({
        manager,
        permissionGate: gate(),
        workingDir: f.projectDir,
        sessionKey: f.sessionKey,
        getSessionKernel: () => machineKernel(f.boundary({ trust: "live-owner" }).spec),
        getChannelContext: () => ctx,
      })]);
      return String(await registry.executeTool("bash", { command }, new AbortController().signal));
    };
    const pidPath = /\/proc\/\d+/;

    it("PM-06 N-1 실제 링크 아래 두 단계도 /proc/self 로 — 기본 readLink", () => {
      expect(processRelativeHop(`${link}/fd/2`)).toBe("/proc/self/fd/2");
      expect(processRelativeHop(`${link}/fd`)).toBe("/proc/self/fd");
    });

    it("PM-06 N-2 링크 경유 /proc/self 쓰기는 승인 없이 shell-proc-write 로 거부, Gateway pid 없음", async () => {
      const command = `echo hi > ${link}/fd/2`;
      const verdict = await gate().checkTool(
        defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY),
        { command, leaveToKernel: "linux-bwrap" },
        channel(),
      );
      expect(verdict).toMatchObject({ verdict: "deny", rule: "shell-proc-write" });
      const out = await bash(command);
      expect(out).toContain("DENIED");
      expect(out).not.toMatch(/exit code:/);
      expect(out).not.toMatch(pidPath);
      expect(asked).toEqual([]);
    }, 30_000);

    it("PM-07 N-3 링크 경유 ls 는 /proc/self/fd 읽기를 묻고, 한 번 승인하면 셸 자신의 fd 가 나온다", async () => {
      const out = await bash(`ls ${link}/fd/`);
      expect(asked).toEqual(["read /proc/self/fd"]);
      expect(out).toMatch(/exit code: 0/);
      expect(out.split("\n")).toEqual(expect.arrayContaining(["0", "1", "2"]));
      expect(out).not.toMatch(pidPath);
    }, 30_000);
  },
  { only: "linux-bwrap" },
);
