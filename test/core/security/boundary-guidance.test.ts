import { describe, it, expect } from "vitest";
import type { PathTierRule } from "../../../src/contracts/security/path-tier.js";
import { boundaryDenyHint, boundaryHintAfterApproval } from "../../../src/core/security/boundary-guidance.js";

describe("boundary-guidance", () => {
  const ROOT = "/h/.sponge/projects/daily";

  it("거부 힌트는 집 경로와 대안을 한 문장 묶음으로 말한다", () => {
    const hint = boundaryDenyHint(ROOT);
    expect(hint).toContain(ROOT);
    expect(hint).toContain("alternative");
    expect(hint).toContain("do not work around it"); // T-125: shared noWorkaround fragment
  });
});

describe("boundaryDenyHint — 읽을 수 없는 경로에는 복사 대안이 없다 (T-2216 · T-2263)", () => {
  const ROOT = "/h/.sponge/projects/daily";
  const UNREADABLE =
    " It cannot be read, and it cannot be copied into the work folder either. When something is refused, do not work around it another way — tell the user what was blocked and why.";
  const HOME =
    ` The work folder is ${ROOT}. Take the alternative of creating or copying the files you need inside it, and tell the user. When something is refused, do not work around it another way — tell the user what was blocked and why.`;
  /** 규칙마다 읽기가 막힌 거부인가 — 새 규칙이 생기면 typecheck 가 깨져 여기서 정하게 한다. */
  const IS_UNREADABLE: Record<PathTierRule, boolean> = {
    "read-denied": true,
    "write-sealed": true,
    home: false,
    grant: false,
    "temp-zone": false,
    "shared-read": false,
    "shared-own": false,
    "read-personal": true,
    "write-instruction": false,
    "write-personal": true,
    "write-carved-out": false,
    "write-user-skills": false,
    "write-shared-other": false,
    "write-covers-sealed": false,
    "write-covers-carved-out": false,
    "third-party-outside": false,
    "third-party-shared": false,
    "shell-proc-write": false,
    "gateway-process-path": true,
    "unnamed-path": false,
    bypass: false,
    outside: false,
  };
  const rules = (unreadable: boolean) =>
    (Object.keys(IS_UNREADABLE) as PathTierRule[]).filter((rule) => IS_UNREADABLE[rule] === unreadable);

  it.each(rules(true))("S1·S2 읽기가 막힌 규칙 %s — 읽을 수도 복사할 수도 없다고만 말한다", (rule) => {
    expect(boundaryDenyHint(ROOT, rule)).toBe(UNREADABLE);
  });

  it("S3 규칙이 없으면 작업 폴더와 대안", () => {
    expect(boundaryDenyHint(ROOT)).toBe(HOME);
    expect(boundaryDenyHint(ROOT, undefined)).toBe(HOME);
  });

  it.each(rules(false))("S4 그 밖의 규칙 %s — 작업 폴더와 대안 그대로", (rule) => {
    expect(boundaryDenyHint(ROOT, rule)).toBe(HOME);
  });
});

describe("boundaryHintAfterApproval — 사용자의 답 뒤에는 힌트가 없다 (T-1953)", () => {
  it.each([
    ["K1 denied", "denied", false],
    ["K2 unanswered", "unanswered", false],
    ["K3 unavailable", "unavailable", true],
    ["K4 unrealizable", "unrealizable", true],
    ["K5 칸 없음(정책 거부)", undefined, true],
  ] as const)("%s → %s", (_name, reason, expected) => {
    expect(boundaryHintAfterApproval(reason)).toBe(expected);
  });
});
