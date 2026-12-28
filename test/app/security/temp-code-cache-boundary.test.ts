/**
 * 임시 구역의 코드 캐시 폴더와 에이전트의 전용 `$TMPDIR` — 실제 해석기가 만든 경계를 셸 관문과 파일 도구 정책이 함께 본다
 * (T-2345, 명세 PM-23 의 예외·PM-05·PM-07·PM-16). 대상은 격리 폴더이고 아무 명령도 실행하지 않는다.
 * 커널 쪽은 `test/adapters/tools/bash/temp-code-cache-kernel.test.ts`.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Type } from "@sinclair/typebox";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import { defineTool } from "../../../src/adapters/tools/define-tool.js";
import { declarePathsFor } from "../../../src/adapters/tools/path-declarations.js";
import { PathBoundaryPolicy } from "../../../src/app/security/policies/path-boundary-policy.js";
import type { ResolvedPathBoundary } from "../../../src/app/security/sandbox-resolver.js";
import type { InputTrust } from "../../../src/contracts/projects/context.js";
import type { RequestPathApproval } from "../../../src/contracts/security/approval.js";
import type { PathGrant } from "../../../src/contracts/security/path-tier.js";
import { tempCodeCacheNames } from "../../../src/core/security/temp-code-caches.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../helpers/shared-zone-fixture.js";
import { TEST_TOOL_SECURITY } from "../../helpers/tool-security.js";

const bash = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);
const NAMES = tempCodeCacheNames(501);
let f: SharedZoneFixture;
let zones: string[];
let caches: string[];
let own: string;

beforeEach(() => {
  f = makeSharedZoneFixture();
  zones = ["one", "two"].map((name) => path.join(f.tmp, "outer", name));
  for (const zone of zones) fs.mkdirSync(zone, { recursive: true });
  caches = zones.flatMap((zone) => NAMES.map((name) => path.join(zone, name)));
  own = path.join(zones[1]!, "sponge-agent-0");
  fs.mkdirSync(own);
});
afterEach(() => f.cleanup());

interface Session {
  readonly name: string;
  readonly trust: InputTrust;
  readonly bypassOn?: boolean;
  readonly grants?: () => readonly PathGrant[];
}
const sessions: readonly Session[] = [
  { name: "소유자", trust: "live-owner" },
  { name: "bypass", trust: "live-owner", bypassOn: true },
  { name: "그 폴더의 영구 쓰기 승인", trust: "live-owner", grants: () => caches.map((c) => ({ path: c, mode: "write" })) },
  { name: "부모 폴더의 영구 쓰기 승인", trust: "live-owner", grants: () => zones.map((z) => ({ path: z, mode: "write" })) },
  { name: "예약 실행", trust: "deferred-owner" },
];
const OWNER = sessions[0]!;
const CRON = sessions[4]!;
const THIRD: Session = { name: "제3자 입력", trust: "third-party" };

const boundaryOf = (session: Session, options: { agentTempDir?: string | null; tempZoneRoots?: readonly string[] } = {}): ResolvedPathBoundary =>
  f.boundary({
    trust: session.trust,
    bypassOn: session.bypassOn ?? false,
    permanentGrants: session.grants?.() ?? [],
    tempZoneRoots: options.tempZoneRoots ?? zones,
    tempCodeCacheNames: NAMES,
    agentTempDir: options.agentTempDir === undefined ? own : options.agentTempDir,
  });

async function shell(session: Session, command: string, boundary = boundaryOf(session)): Promise<{ verdict: string; asked: number }> {
  const approval = vi.fn<RequestPathApproval>(async () => ({ granted: false, reason: "denied" }));
  const { verdict } = await new BashPermissionGate({ homeDir: f.homeDir }).checkTool(bash, { command }, {
    channelId: "c",
    channelType: "cli",
    sessionKey: f.sessionKey,
    isOwner: true,
    workspaceRoot: f.projectDir,
    sandbox: boundary.spec,
    pathGrants: boundary.grants,
    requestPathApproval: approval,
  });
  return { verdict, asked: approval.mock.calls.length };
}

function file(session: Session, toolName: string, input: Record<string, unknown>): string {
  const boundary = boundaryOf(session);
  const paths = declarePathsFor(toolName, input, { workingDir: f.projectDir });
  expect(paths?.length ?? 0, "경로 선언").toBeGreaterThan(0);
  return (
    new PathBoundaryPolicy().decide({
      toolName,
      channelId: f.sessionKey,
      channelType: "cli",
      isOwner: true,
      sessionTrust: { reach: "owner-only", trust: session.trust },
      ...(paths ? { paths } : {}),
      sandbox: boundary.spec,
      pathGrants: boundary.grants,
    })?.verdict ?? "allow"
  );
}

const REFUSED = { verdict: "deny", asked: 0 };
const FREE = { verdict: "allow", asked: 0 };

describe("임시 구역의 코드 캐시 (T-2345)", () => {
  for (const session of [...sessions, THIRD]) {
    it(`PM-23 B-1 B-3 ${session.name} — 루트마다 캐시 폴더가 모두 쓰기 거부 목록에 있다`, () => {
      expect(caches).toHaveLength(10);
      expect(boundaryOf(session).spec.denyWritePaths).toEqual(expect.arrayContaining(caches));
    });
  }

  for (const session of sessions) {
    // 이름마다 케이스 하나 — 한 케이스가 다 돌면 이름이 늘수록 시간 한도에 가까워진다.
    for (const name of NAMES) {
      it(`PM-23 PM-07 B-2 ${session.name} · ${name} — 폴더가 없을 때도 있을 때도 묻지 않고 거부하고, 읽기는 된다`, async () => {
        for (const exists of [false, true]) {
          for (const cache of zones.map((zone) => path.join(zone, name))) {
            if (exists) {
              fs.mkdirSync(cache);
              fs.writeFileSync(path.join(cache, "f"), "orig");
            }
            for (const command of [
              `echo x > ${cache}/f`, `rm ${cache}/f`, `rm -r ${cache}`, `mv ${zones[0]!}/other ${cache}`, `mv ${cache} ${zones[0]!}/moved`,
              `cp ${zones[0]!}/other ${cache}/f`,
            ]) {
              expect(await shell(session, command), command).toEqual(REFUSED);
            }
            expect(file(session, "write_file", { path: `${cache}/f`, content: "x" })).toBe("deny");
            expect(file(session, "delete_file", { path: `${cache}/f` })).toBe("deny");
            if (exists) {
              expect(await shell(session, `cat ${cache}/f`)).toEqual(FREE);
              expect(file(session, "read_file", { path: `${cache}/f` })).toBe("allow");
            }
          }
        }
      });
    }

    it(`PM-23 B-4 ${session.name} — 옆 이름과 전용 폴더 안의 같은 이름은 묻지 않고 써진다`, async () => {
      for (const target of [`${zones[0]!}/tsx-502/x`, `${zones[0]!}/node-compile-cache2`, ...NAMES.map((name) => `${own}/${name}/x`)]) {
        expect(await shell(session, `echo x > ${target}`), target).toEqual(FREE);
        expect(file(session, "write_file", { path: target, content: "x" }), target).toBe("allow");
      }
    });

    it(`PM-23 B-10 ${session.name} — jest·v8-compile-cache·jiti 의 옆 이름은 묻지 않고 써진다`, async () => {
      for (const target of ["jest_dy/x", "v8-compile-cache-502/x", "jiti2"].map((name) => `${zones[0]!}/${name}`)) {
        expect(await shell(session, `echo x > ${target}`), target).toEqual(FREE);
        expect(file(session, "write_file", { path: target, content: "x" }), target).toBe("allow");
      }
    });

    it(`PM-23 PM-07 B-9 ${session.name} — 구역 폴더 자체의 삭제·이동은 묻지 않고 거부한다`, async () => {
      for (const command of [`rm -r ${zones[0]!}`, `mv ${zones[0]!} ${f.projectDir}/moved`]) {
        expect(await shell(session, command), command).toEqual(REFUSED);
      }
    });
  }

  it("PM-16 B-3 제3자 입력 세션 — 전용 폴더도 읽기·쓰기 모두 묻지 않고 거부된다", async () => {
    for (const command of [`echo x > ${own}/a`, `cat ${own}/a`]) expect(await shell(THIRD, command), command).toEqual(REFUSED);
    const { spec, grants } = boundaryOf(THIRD);
    expect(grants.tmpdirZone).toBeUndefined();
    expect(spec.denyUnlinkPaths).not.toContain(own);
  });

  it("PM-06 B-3 봉인을 품어 구역에서 빠진 루트에도 거부는 남는다", () => {
    const { spec } = boundaryOf(OWNER, { tempZoneRoots: [f.tmp] });
    expect(spec.writePaths).not.toContain(f.tmp);
    expect(spec.denyWritePaths).toEqual(expect.arrayContaining(NAMES.map((name) => path.join(f.tmp, name))));
  });

  it("PM-23 B-5 링크로 적은 루트로 불러도 거부한다", async () => {
    const link = path.join(f.tmp, "zone-link");
    fs.symlinkSync(zones[0]!, link);
    expect(await shell(OWNER, `echo x > ${link}/${NAMES[0]!}/f`)).toEqual(REFUSED);
    expect(boundaryOf(OWNER, { tempZoneRoots: [link] }).spec.denyWritePaths).toContain(caches[0]);
  });

  it.runIf(process.platform === "darwin")("PM-23 B-5 글자 크기만 다른 이름도 거부한다 (macOS)", async () => {
    expect(await shell(OWNER, `echo x > ${zones[0]!}/Node-Compile-Cache/f`)).toEqual(REFUSED);
    expect(file(OWNER, "write_file", { path: `${zones[0]!}/TSX-501/f`, content: "x" })).toBe("deny");
  });
});

describe("임시 구역의 bun 네이티브 모듈 (T-2373)", () => {
  const HELD = ".bun-501-abc123.node";
  const held = (): string[] => zones.map((zone) => path.join(zone, HELD));

  for (const session of sessions) {
    it(`PM-23 PM-04 B-11 ${session.name} — 파일이 없을 때도 있을 때도 쓰기·삭제·이동을 묻지 않고 거부하고, 읽기는 된다`, async () => {
      const other = `${zones[0]!}/other`;
      for (const exists of [false, true]) {
        for (const target of held()) {
          if (exists) fs.writeFileSync(target, "orig");
          for (const command of [
            `echo x > ${target}`, `echo x >> ${target}`, `rm ${target}`, `mv ${other} ${target}`, `mv ${target} ${zones[0]!}/moved`, `cp ${other} ${target}`,
          ]) {
            expect(await shell(session, command), command).toEqual(REFUSED);
          }
          expect(file(session, "write_file", { path: target, content: "x" })).toBe("deny");
          expect(file(session, "delete_file", { path: target })).toBe("deny");
          expect(file(session, "move_file", { from: target, to: other })).toBe("deny");
          expect(file(session, "move_file", { from: other, to: target })).toBe("deny");
          if (exists) {
            expect(await shell(session, `cat ${target}`)).toEqual(FREE);
            expect(file(session, "read_file", { path: target })).toBe("allow");
          }
        }
      }
    });

    it(`PM-23 B-13 ${session.name} — 옆 이름, 하위 폴더와 전용 폴더의 같은 이름은 묻지 않고 써진다`, async () => {
      for (const target of [
        ...[".bun-501-.node", ".bun-abc-x.node", ".bun-501-a.node.bak"].map((name) => `${zones[0]!}/${name}`), `${zones[0]!}/sub/${HELD}`, `${own}/${HELD}`,
      ]) {
        expect(await shell(session, `echo x > ${target}`), target).toEqual(FREE);
        expect(file(session, "write_file", { path: target, content: "x" }), target).toBe("allow");
      }
    });
  }

  it("PM-07 B-12 그 파일 자체의 영구 쓰기 승인도 열지 못하고 쓰기 루트가 되지 않는다", async () => {
    const approved: Session = { name: "승인", trust: "live-owner", grants: () => held().map((target) => ({ path: target, mode: "write" })) };
    for (const target of held()) {
      expect(await shell(approved, `echo x > ${target}`)).toEqual(REFUSED);
      expect(file(approved, "write_file", { path: target, content: "x" })).toBe("deny");
      expect(boundaryOf(approved).spec.writePaths).not.toContain(target);
    }
  });

  it("PM-06 B-14 봉인을 품어 구역에서 빠진 루트에서도 거부한다", () => {
    const target = path.join(f.tmp, HELD);
    const paths = declarePathsFor("write_file", { path: target, content: "x" }, { workingDir: f.projectDir });
    for (const session of [OWNER, sessions[1]!]) {
      const { spec, grants } = boundaryOf(session, { tempZoneRoots: [f.tmp] });
      const decision = new PathBoundaryPolicy().decide({
        toolName: "write_file",
        channelId: f.sessionKey,
        channelType: "cli",
        isOwner: true,
        sessionTrust: { reach: "owner-only", trust: session.trust },
        ...(paths ? { paths } : {}),
        sandbox: spec,
        pathGrants: grants,
      });
      expect(decision?.verdict, session.name).toBe("deny");
    }
  });

  it("PM-23 B-15 링크로 적은 구역이나 그 파일을 가리키는 링크로 불러도 거부한다", async () => {
    const zoneLink = path.join(f.tmp, "zone-link");
    fs.symlinkSync(zones[0]!, zoneLink);
    const link = path.join(zones[0]!, "ok");
    fs.writeFileSync(held()[0]!, "orig");
    fs.symlinkSync(held()[0]!, link);
    for (const target of [`${zoneLink}/${HELD}`, link]) {
      expect(await shell(OWNER, `echo x > ${target}`), target).toEqual(REFUSED);
      expect(file(OWNER, "write_file", { path: target, content: "x" }), target).toBe("deny");
    }
  });

  it("PM-16 B-16 제3자 입력 세션은 읽기도 쓰기도 거부된다", async () => {
    for (const command of [`cat ${held()[0]!}`, `echo x > ${held()[0]!}`]) expect(await shell(THIRD, command), command).toEqual(REFUSED);
  });
});

describe("에이전트의 전용 $TMPDIR (T-2345)", () => {
  for (const session of [OWNER, CRON]) {
    it(`PM-23 B-6 ${session.name} — 관문이 $TMPDIR 을 전용 폴더로 펼치고 묻지 않는다`, async () => {
      expect(boundaryOf(session).grants.tmpdirZone).toBe(own);
      for (const command of [`echo x > $TMPDIR/a`, `cat "\${TMPDIR}/a"`, `rm "$TMPDIR/a"`]) {
        expect(await shell(session, command), command).toEqual(FREE);
      }
      // 전용 폴더에서 한 칸 올라가면 구역 루트이고, 거기 있는 캐시는 닫혀 있다 — 펼친 값이 루트였다면 다른 파일이 된다.
      expect(await shell(session, `echo x > $TMPDIR/../${NAMES[0]!}/f`)).toEqual(REFUSED);
    });
  }

  for (const session of sessions) {
    it(`PM-23 B-9 ${session.name} — 전용 폴더 자체의 삭제·이동은 묻지 않고 되는 일이 아니다`, async () => {
      for (const command of [`mv "$TMPDIR" ${f.projectDir}/x`, `rmdir "$TMPDIR"`, `rm -rf "$TMPDIR"`, `rm -r ${own}`]) {
        expect((await shell(session, command)).verdict, command).not.toBe("allow");
      }
    });
  }

  it("PM-23 B-9 전용 폴더 자체는 커널이 지우거나 옮기지 못하게 하는 목록에 있다", () => {
    for (const session of [OWNER, CRON]) expect(boundaryOf(session).spec.denyUnlinkPaths).toContain(own);
  });

  it("PM-05 B-7 열린 구역 밖의 전용 폴더는 펼치는 값으로 쓰지 않는다", () => {
    const outside = path.join(f.tmp, "elsewhere");
    fs.mkdirSync(outside);
    const { spec, grants } = boundaryOf(OWNER, { agentTempDir: outside });
    expect(grants.tmpdirZone).not.toBe(outside);
    expect(spec.denyUnlinkPaths).not.toContain(outside);
  });

  it("PM-05 B-8 전용 폴더를 쓸 수 없으면 구역 루트로 펼치고, $TMPDIR 이 없는 기계에서는 펼치지 않는다", () => {
    expect(boundaryOf(OWNER, { agentTempDir: null }).grants.tmpdirZone).toBe(zones[0]);
    expect(boundaryOf(OWNER, { agentTempDir: null, tempZoneRoots: ["/tmp"] }).grants.tmpdirZone).toBeUndefined();
  });
});
