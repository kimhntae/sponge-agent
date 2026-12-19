/**
 * 다시 읽은 글자 속 루트 삭제는 bash 게이트의 경로 목록과 무관하게 도구 정책 엔진이 거부한다.
 * run 20261108_t1108-bash-bare-slash §5 P-1~P-3 (T-1108, 명세 PM-14 unchanged).
 *
 * T-1108 로 게이트의 경로 목록은 다시 읽은 글자·heredoc 본문의 단독 `/` 를 더 내지 않는다. 남는 추측 방어는 엔진이다:
 * `findCriticalRemoval` 은 맨 위·heredoc 본문의 루트 삭제를 잡고(따옴표 인자는 다시 읽지 않는 기존 동작), 따옴표 인자 속
 * `rm -r` 류는 elevated-exec 가 `file-delete` 로 먼저 거부한다(bypass 조건 없음). 그다음이 커널이다.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ManagedNamesPolicy } from "../../../src/app/security/policies/managed-names-policy.js";
import { GlobToolPolicy } from "../../../src/app/security/tool-capability-tables.js";
import { ElevatedExecPolicy } from "../../../src/app/security/policies/elevated-exec-policy.js";
import { PathBoundaryPolicy } from "../../../src/app/security/policies/path-boundary-policy.js";
import { DeleteGuardPolicy } from "../../../src/app/security/policies/delete-guard-policy.js";
import { LayeredToolPolicyEngine } from "../../../src/app/security/tool-policy-engine.js";
import { InjectionWritePolicy } from "../../../src/app/security/injection-write-policy.js";
import { findCriticalRemoval } from "../../../src/core/security/critical-removal.js";
import type { PolicyContext } from "../../../src/contracts/security/tool-policy.js";
import { makeGuideBoundaryFixture, type GuideBoundaryFixture } from "../../helpers/guide-boundary-fixture.js";

function bash(command: string, override: Partial<PolicyContext> = {}): PolicyContext {
  return { toolName: "bash", channelId: "test-session", channelType: "cli", isOwner: true, command, ...override };
}

const QUOTED_ROOT_REMOVALS = ['bash -c "rm -rf /"', "sh -c 'rm -rf //'", 'bash -c "cd x && rm -rf /"', 'bash -c "rm -r /"'];
const HEREDOC_ROOT_REMOVAL = "bash <<EOF\nrm -rf /\nEOF";
const SYMPTOM = "python3 - <<'EOF' > out.py\np = a / b\nEOF";

describe("T-1108 다시 읽은 글자 속 루트 삭제 — 도구 정책 엔진", () => {
  let f: GuideBoundaryFixture;
  beforeEach(() => {
    f = makeGuideBoundaryFixture();
  });
  afterEach(() => f.cleanup());

  const engine = () =>
    new LayeredToolPolicyEngine({
      globalLayer: new GlobToolPolicy([]),
      elevatedExecPolicy: new ElevatedExecPolicy(),
      pathBoundaryPolicy: new PathBoundaryPolicy(),
      deleteGuardPolicy: new DeleteGuardPolicy(undefined, f.homeDir),
      managedNamesPolicy: new ManagedNamesPolicy(() => []),
      injectionWritePolicy: new InjectionWritePolicy(),
    });
  const session = (bypassOn: boolean): Partial<PolicyContext> => {
    const boundary = f.boundary({ bypassOn });
    return {
      sessionTrust: { reach: "owner-only", trust: "live-owner" },
      sandbox: boundary.spec,
      pathGrants: boundary.grants,
      paths: [],
    };
  };

  it.each(["rm -rf /", HEREDOC_ROOT_REMOVAL])("P-1 PM-14 findCriticalRemoval 이 맨 위·heredoc 본문의 루트 삭제를 잡는다 — %j", (command) => {
    expect(findCriticalRemoval(command, f.homeDir, (p) => p)).toBe(true);
  });

  it.each([false, true])("P-2 PM-14 다시 읽은 루트 삭제 다섯은 엔진이 거부한다 (bypass %s)", (bypassOn) => {
    for (const command of [...QUOTED_ROOT_REMOVALS, HEREDOC_ROOT_REMOVAL]) {
      const decision = engine().decide(bash(command, session(bypassOn)));
      expect(decision.verdict, command).toBe("deny");
      if (decision.verdict === "deny") expect(decision.layer, command).toBe("elevated-exec");
    }
  });

  it.each([...QUOTED_ROOT_REMOVALS, HEREDOC_ROOT_REMOVAL])("P-2 PM-14 elevated-exec 가 file-delete 로 분류한다 — %j", (command) => {
    expect(new ElevatedExecPolicy().classify(bash(command))).toBe("file-delete");
  });

  it("P-3 실사용 증상 명령은 elevated-exec·critical-path 어느 쪽으로도 거부되지 않는다", () => {
    expect(new ElevatedExecPolicy().classify(bash(SYMPTOM))).toBeUndefined();
    expect(new DeleteGuardPolicy(undefined, f.homeDir).denyingRule(bash(SYMPTOM))).toBeNull();
  });
});
