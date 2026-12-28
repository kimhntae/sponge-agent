/**
 * 임시 구역 안에서 늘 닫힌 파일 하나 — macOS 개발 도구 캐시 (T-2331, 명세 PM-23 의 예외·PM-07·PM-11).
 *
 * 실제 해석기가 만든 경계 하나를 셸 게이트와 파일 도구 정책이 함께 본다. 대상은 임시 폴더의 표지 파일이고 아무 명령도 실행하지
 * 않는다. 커널 쪽은 `test/adapters/tools/bash/temp-zone-kernel.test.ts` CK-1~3.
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
import type { SandboxBackend } from "../../../src/contracts/security/sandbox.js";
import type { PathGrant } from "../../../src/contracts/security/path-tier.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../helpers/shared-zone-fixture.js";
import { TEST_TOOL_SECURITY } from "../../helpers/tool-security.js";

const bash = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);
let f: SharedZoneFixture;
let zone: string;
let marker: string;

beforeEach(() => {
  f = makeSharedZoneFixture();
  zone = path.join(f.tmp, "outer", "zone");
  marker = path.join(zone, "marker_db");
  fs.mkdirSync(zone, { recursive: true });
  expect(marker.startsWith(f.tmp + path.sep)).toBe(true);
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
  { name: "그 파일의 영구 쓰기 승인", trust: "live-owner", grants: () => [{ path: marker, mode: "write" }] },
  { name: "부모 폴더의 영구 쓰기 승인", trust: "live-owner", grants: () => [{ path: zone, mode: "write" }] },
  { name: "예약 실행", trust: "deferred-owner" },
];

const boundaryOf = (session: Session, developerCacheFile: string | undefined = marker): ResolvedPathBoundary =>
  f.boundary({
    trust: session.trust,
    bypassOn: session.bypassOn ?? false,
    permanentGrants: session.grants?.() ?? [],
    tempZoneRoots: [zone],
    ...(developerCacheFile ? { developerCacheFile } : {}),
  });

/** 셸 명령의 판정과 승인 요청 수. */
async function shell(session: Session, command: string, leaveToKernel?: SandboxBackend): Promise<{ verdict: string; asked: number }> {
  const boundary = boundaryOf(session);
  const approval = vi.fn<RequestPathApproval>(async () => ({ granted: false, reason: "denied" }));
  const { verdict } = await new BashPermissionGate({ homeDir: f.homeDir }).checkTool(bash, { command, ...(leaveToKernel ? { leaveToKernel } : {}) }, {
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

/** 파일 도구의 경로 정책 판정 — `ask` 면 승인 창이 뜬다. 막지 않으면 undefined 이거나 allow 다. */
function file(session: Session, toolName: string, input: Record<string, unknown>): string {
  const boundary = boundaryOf(session);
  const paths = declarePathsFor(toolName, input, { workingDir: f.projectDir });
  expect(paths?.length ?? 0, "경로 선언").toBeGreaterThan(0);
  const decision = new PathBoundaryPolicy().decide({
    toolName,
    channelId: f.sessionKey,
    channelType: "cli",
    isOwner: true,
    sessionTrust: { reach: "owner-only", trust: session.trust },
    ...(paths ? { paths } : {}),
    sandbox: boundary.spec,
    pathGrants: boundary.grants,
  });
  return decision?.verdict ?? "allow";
}

const REFUSED = { verdict: "deny", asked: 0 };
const FREE = { verdict: "allow", asked: 0 };

describe("임시 구역의 개발 도구 캐시 (T-2331)", () => {
  for (const session of sessions) {
    it(`PM-23 CW-1 ${session.name} — 쓰기 거부 목록에 있다`, () => {
      expect(boundaryOf(session).spec.denyWritePaths).toContain(marker);
    });

    it(`PM-23 PM-07 CW-3 ${session.name} — 셸과 파일 도구가 묻지 않고 거부한다`, async () => {
      for (const command of [`echo x > ${marker}`, `rm ${marker}`, `mv ${zone}/other ${marker}`, `cp ${zone}/other ${marker}`]) {
        expect(await shell(session, command), command).toEqual(REFUSED);
      }
      expect(file(session, "write_file", { path: marker, content: "x" })).toBe("deny");
      expect(file(session, "edit_file", { path: marker, old_string: "a", new_string: "b" })).toBe("deny");
      expect(file(session, "delete_file", { path: marker })).toBe("deny");
    });

    it(`PM-23 CW-2 ${session.name} — 옆 파일과 이름이 이어지는 파일은 묻지 않고 써진다`, async () => {
      for (const name of ["other", "marker_db-1", "marker_db.txt"]) {
        expect(await shell(session, `echo x > ${zone}/${name}`), name).toEqual(FREE);
        expect(file(session, "write_file", { path: path.join(zone, name), content: "x" }), name).toBe("allow");
      }
    });

    it(`PM-23 CW-5 ${session.name} — 구역 폴더는 드나들고 표지 파일은 읽지만, 폴더째 지우거나 옮기지는 못한다`, async () => {
      for (const command of [`cd ${zone}`, `ls ${zone}`, `cat ${marker}`]) expect(await shell(session, command), command).toEqual(FREE);
      expect(file(session, "read_file", { path: marker })).toBe("allow");
      for (const command of [`rm -r ${zone}`, `mv ${zone} ${f.projectDir}/moved`]) {
        expect(await shell(session, command), command).toEqual(REFUSED);
        // 커널에 맡기는 실제 실행에서도 여기서 끝난다 — 맡기면 폴더는 남아도 안이 비워진다.
        expect(await shell(session, command, "macos-seatbelt"), command).toEqual(REFUSED);
      }
    });
  }

  it("PM-23 CW-4 링크를 거친 이름으로도 거부한다 — 파일이 없을 때도 있을 때도", async () => {
    const link = path.join(f.projectDir, "link");
    const zoneLink = path.join(f.tmp, "zone-link");
    fs.symlinkSync(marker, link);
    fs.symlinkSync(zone, zoneLink);
    for (const exists of [false, true]) {
      if (exists) fs.writeFileSync(marker, "orig");
      for (const target of [link, path.join(zoneLink, "marker_db")]) {
        expect(await shell(sessions[0]!, `echo x > ${target}`), `${target} ${String(exists)}`).toEqual(REFUSED);
        expect(file(sessions[0]!, "write_file", { path: target, content: "x" }), `${target} ${String(exists)}`).toBe("deny");
      }
    }
  });

  it("PM-23 CW-6 값이 없으면 거부 목록은 그 항목 하나만 다르다", () => {
    for (const session of sessions) {
      const without = f.boundary({ trust: session.trust, bypassOn: session.bypassOn ?? false, tempZoneRoots: [zone] });
      expect(boundaryOf(session).spec.denyWritePaths.filter((p) => p !== marker)).toEqual(without.spec.denyWritePaths);
      expect(without.spec.denyWritePaths).not.toContain(marker);
    }
  });
});
