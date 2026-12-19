/**
 * T-1559 — 스킬 승인 기록은 집 밖 상태 폴더(`state/projects/<name>/skill-approvals.json`)에 있고, 그 자리는 이름으로
 * 막는 규칙 없이 위치(`stateDir` 봉인)로 모든 세션에서 닫힌다(명세 WM-02·PM-03). 집 안의 옛 자리(`skills/.approved.json`)
 * 와 `skills/` 폴더 고정은 걷혔고, 집 폴더 고정은 다른 몫(비소유자 세션의 개인·지시 파일 규칙) 때문에 남는다.
 * 신뢰 축 넷(소유자·예약·제3자·bypass)을 실제 해석기로 본다. 실커널 동작은 `test/adapters/tools/bash/approval-record-kernel.test.ts`.
 *
 * T-1187 의 AB-1(옛 기록 쓰기 거부·`skills/` 지우기 거부)은 SA-18 로, AB-3·AB-4 의 옛 기록 단언은 같은 번호 안에서
 * 새 자리 단언으로 바뀌었다.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../helpers/shared-zone-fixture.js";
import { extendKernelForOnce } from "../../../src/adapters/tools/bash/one-shot.js";
import { claudeSandboxSettings } from "../../../src/adapters/providers/claudecode/sandbox-claude-settings.js";
import type { InputTrust } from "../../../src/contracts/projects/context.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { isWithin } from "../../../src/core/security/path-boundary.js";
import { decidePathTier } from "../../../src/core/security/path-tier.js";
import { PathBoundaryPolicy } from "../../../src/app/security/policies/path-boundary-policy.js";
import { declarePathsFor } from "../../../src/adapters/tools/path-declarations.js";
import type { PolicyContext } from "../../../src/contracts/security/tool-policy.js";

let f: SharedZoneFixture;
beforeEach(() => {
  f = makeSharedZoneFixture();
});
afterEach(() => f.cleanup());

const layout = () => dataLayout(f.dataDir);
const record = () => layout().projectState("daily").skillApprovalsFile;
const legacyRecord = () => path.join(f.projectDir, "skills", ".approved.json");
const skillsDir = () => path.join(f.projectDir, "skills");

const axes: Array<{ name: string; trust: InputTrust; bypassOn?: boolean }> = [
  { name: "소유자 1:1", trust: "live-owner" },
  { name: "예약 실행", trust: "deferred-owner" },
  { name: "제3자 입력", trust: "third-party" },
  { name: "bypass", trust: "live-owner", bypassOn: true },
];

const boundaryOf = (axis: (typeof axes)[number]) =>
  f.boundary({
    trust: axis.trust,
    ...(axis.bypassOn === undefined ? {} : { bypassOn: axis.bypassOn }),
    tempZoneRoots: [f.tmp],
  });

describe("T-1559 승인 기록 경계 (명세 WM-02·PM-03)", () => {
  for (const axis of axes) {
    it(`PM-03 SA-18 ${axis.name} — 새 자리는 stateDir 쓰기 거부가 덮고, 옛 기록 항목·skills/ 고정은 없고, 집 고정은 남는다`, () => {
      const { spec } = boundaryOf(axis);
      expect(spec.denyWritePaths).toContain(layout().stateDir);
      expect(spec.denyWritePaths.some((denied) => isWithin(record(), denied))).toBe(true);
      expect(spec.denyWritePaths).not.toContain(legacyRecord());
      expect(spec.denyUnlinkPaths).not.toContain(skillsDir());
      expect(spec.denyUnlinkPaths).toContain(f.projectDir);
      expect(new Set(spec.denyUnlinkPaths).size).toBe(spec.denyUnlinkPaths.length);
    });
  }

  it("AB-2 예약 실행 — 지시 층(skills/ 전체) 거부는 그대로 남는다", () => {
    const { spec } = f.boundary({ trust: "deferred-owner" });
    expect(spec.denyWritePaths).toContain(path.join(f.projectDir, "skills"));
    expect(spec.denyWritePaths).toContain(path.join(f.projectDir, "PROJECT.md"));
  });

  it("AB-3 SA-18 한 번 승인으로 커널을 넓혀도 집 고정은 빠지지 않고, skills/ 고정은 생기지 않는다", () => {
    const { spec } = f.boundary({ trust: "live-owner" });
    const extended = extendKernelForOnce({ backend: "macos-seatbelt", spec }, [path.join(f.tmp, "outside")]);
    expect(extended.spec.denyUnlinkPaths).toContain(f.projectDir);
    expect(extended.spec.denyUnlinkPaths).not.toContain(skillsDir());
  });

  it("AB-4 SA-18 claudecode 설정의 쓰기 거부에 상태 폴더가 실리고, 옛 기록 항목은 없다", () => {
    const { spec } = f.boundary({ trust: "live-owner" });
    const settings = JSON.stringify(claudeSandboxSettings(spec, true));
    expect(settings).toContain(layout().stateDir);
    expect(settings).not.toContain(legacyRecord());
  });
});

describe("T-1559 파일 도구 — 새 자리는 거부, 옛 이름은 집 안 일반 파일", () => {
  function ctx(overrides: Partial<PolicyContext>): PolicyContext {
    return {
      toolName: "write_file",
      channelId: f.sessionKey,
      channelType: "cli",
      isOwner: true,
      sessionTrust: { reach: "owner-only", trust: "live-owner" },
      ...overrides,
    };
  }

  function decideWrite(toolName: "write_file" | "edit_file", target: string) {
    const boundary = f.boundary({ trust: "live-owner" });
    const input = toolName === "write_file" ? { path: target, content: "{}" } : { path: target, old_string: "a", new_string: "b" };
    const paths = declarePathsFor(toolName, input, { workingDir: f.projectDir });
    expect(paths?.length ?? 0, "경로 선언").toBeGreaterThan(0);
    return {
      tier: decidePathTier({ path: target, mode: "write" }, boundary.spec, boundary.grants),
      decision: new PathBoundaryPolicy().decide(
        ctx({ toolName, ...(paths ? { paths } : {}), sandbox: boundary.spec, pathGrants: boundary.grants }),
      ),
    };
  }

  it("PM-03 SA-16b 소유자 세션의 write_file·edit_file 로 새 자리 기록을 쓰면 묻지 않고 거부된다", () => {
    for (const tool of ["write_file", "edit_file"] as const) {
      const { tier, decision } = decideWrite(tool, record());
      expect(tier.tier, tool).toBe("hard");
      expect(decision.verdict, tool).toBe("deny");
    }
  });

  it("PM-02 SA-17 옛 자리(<집>/skills/.approved.json)는 집 안 일반 파일 — 소유자 쓰기가 묻지 않고 허용된다", () => {
    const { tier, decision } = decideWrite("write_file", legacyRecord());
    expect(tier.tier).toBe("free");
    expect(decision).toEqual({ verdict: "allow" });
  });
});
