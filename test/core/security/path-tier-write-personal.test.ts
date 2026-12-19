/**
 * 개인 기억 쓰기 규칙 분리 — run 20261025_cron-check-bash-gate §5 CB-01~CB-06 (D5).
 *
 * 예약 실행 뷰의 `carveOuts.personalWrite` 에 든 경로 쓰기·삭제는 `write-personal` 로 이름이 붙는다.
 * tier 는 hard 그대로이고, 거부 문장은 개인층 쓰기 전용(`APPROVAL_DENY_REASON.personalWrite`, T-197 D3 — 그 전에는 `hard`).
 * R1~R4 는 run 20261026_bash-write-target-rule §5.
 */
import { describe, it, expect } from "vitest";
import { decidePathTier, hardDenyReason } from "../../../src/core/security/path-tier.js";
import type { SandboxSpec } from "../../../src/contracts/security/sandbox.js";
import type { PathGrantView } from "../../../src/contracts/security/path-tier.js";
import { APPROVAL_DENY_REASON } from "../../../src/contracts/security/approval.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";

const H = "/h";
const D = "/h/.sponge";
const P = "/h/.sponge/projects/daily";

const USER = `${D}/shared/USER.md`;
const personal = [`${P}/memory.md`, `${P}/todo.md`, `${P}/memory`];
const instruction = [`${P}/PROJECT.md`, `${P}/STRUCTURE.md`, `${P}/skills`];

const ownerSpec = makeSandboxSpec({
  writePaths: [P],
  denyWritePaths: [`${D}/config`, `${D}/state`],
  denyReadPaths: [D, `${H}/.ssh`],
  allowReadPaths: [P, `${D}/shared/skills`],
});
const view: PathGrantView = {
  home: P,
  ownSharedDir: null,
  sharedZone: { dir: `${D}/shared`, userSkillsDir: `${D}/shared/skills` },
  readGrants: [],
  degraded: false,
  outsideAskable: true,
  bypass: null,
  tempZones: [],
};
// resolver 가 만드는 예약 실행 모양: 개인층·지시 파일이 쓰기 거부, 개인층·프로필이 읽기 거부, 뷰에 같은 목록.
const cronSpec: SandboxSpec = {
  ...ownerSpec,
  denyWritePaths: [...personal, ...instruction, `${D}/config`, `${D}/state`],
  denyReadPaths: [D, `${H}/.ssh`, ...personal, USER],
  allowReadPaths: [P, `${D}/shared`],
  denyOutboundNetwork: true,
};
const cronView: PathGrantView = {
  ...view,
  carveOuts: { personalRead: [...personal, USER], instructionWrite: instruction, personalWrite: personal },
};

const tier = (mode: "read" | "write" | "delete", p: string, s: SandboxSpec, v: PathGrantView) =>
  decidePathTier({ path: p, mode }, s, v);

describe("decidePathTier — 개인 기억 쓰기 규칙 write-personal (CB-01~06)", () => {
  it("CB-01 write-personal 의 거부 문장은 개인층 쓰기 전용 APPROVAL_DENY_REASON.personalWrite (T-197 D3)", () => {
    expect(hardDenyReason("write-personal", view)).toBe(APPROVAL_DENY_REASON.personalWrite);
    expect(hardDenyReason("write-carved-out", view)).toBe(APPROVAL_DENY_REASON.hard);
    // 소유자 세션의 경로 꼬리는 다른 규칙과 같은 모양으로 붙는다.
    expect(hardDenyReason("write-personal", view, `${P}/memory.md`)).toBe(
      APPROVAL_DENY_REASON.personalWrite + hardDenyReason("write-carved-out", view, `${P}/memory.md`).slice(APPROVAL_DENY_REASON.hard.length),
    );
  });

  it("PM-15 CB-02 예약 view 의 개인 기억 쓰기는 write-personal 로 거부", () => {
    for (const mode of ["write", "delete"] as const) {
      for (const p of [`${P}/memory.md`, `${P}/todo.md`, `${P}/memory/2026-10-25.md`]) {
        expect(tier(mode, p, cronSpec, cronView), `${mode} ${p}`).toEqual({ tier: "hard", rule: "write-personal" });
      }
    }
  });

  it("PM-25 CB-03 같은 view 의 지시 파일 쓰기는 write-instruction 그대로 (instruction 분기가 앞)", () => {
    for (const p of [`${P}/PROJECT.md`, `${P}/skills/x/SKILL.md`]) {
      expect(tier("write", p, cronSpec, cronView), p).toEqual({ tier: "hard", rule: "write-instruction" });
    }
    // 두 목록에 같은 경로가 있어도 지시 파일 규칙이 이긴다.
    const both: PathGrantView = {
      ...cronView,
      carveOuts: { ...cronView.carveOuts!, personalWrite: [...personal, `${P}/PROJECT.md`] },
    };
    expect(tier("write", `${P}/PROJECT.md`, cronSpec, both)).toEqual({ tier: "hard", rule: "write-instruction" });
  });

  it("CB-04 같은 view 의 config/·state/ 쓰기는 write-carved-out 그대로", () => {
    for (const p of [`${D}/config/sponge.config.json`, `${D}/state/approvals.json`]) {
      expect(tier("write", p, cronSpec, cronView), p).toEqual({ tier: "hard", rule: "write-carved-out" });
    }
  });

  it("PM-15 CB-05 소유자 1:1 view(personalWrite 빈 목록)의 개인 기억 쓰기는 판정 불변", () => {
    const ownerView: PathGrantView = {
      ...view,
      carveOuts: { personalRead: [], instructionWrite: [], personalWrite: [] },
    };
    for (const mode of ["write", "delete"] as const) {
      for (const p of [`${P}/memory.md`, `${P}/memory/2026-10-25.md`]) {
        const decision = tier(mode, p, ownerSpec, ownerView);
        expect(decision, `${mode} ${p}`).toEqual(tier(mode, p, ownerSpec, view));
        expect(decision.rule).not.toBe("write-personal");
      }
    }
    // personalWrite 를 빼도(선택 필드) 같은 경로는 일반 carve-out 으로 hard 다 — 열리지 않는다.
    const noLabel: PathGrantView = { ...view, carveOuts: { personalRead: [], instructionWrite: [] } };
    expect(tier("write", `${P}/memory.md`, cronSpec, noLabel)).toEqual({ tier: "hard", rule: "write-carved-out" });
  });

  it("CB-06 예약 view 의 개인 기억 읽기는 read-personal 그대로 (쓰기 분기만 바뀜)", () => {
    for (const p of [`${P}/memory.md`, `${P}/memory/2026-10-25.md`]) {
      expect(tier("read", p, cronSpec, cronView), p).toEqual({ tier: "hard", rule: "read-personal" });
    }
  });

  it("CB-02 어떤 경우에도 개인 기억 쓰기가 home·허용으로 열리지 않는다", () => {
    for (const mode of ["write", "delete"] as const) {
      const decision = tier(mode, `${P}/memory.md`, cronSpec, cronView);
      expect(decision.tier).toBe("hard");
      expect(decision.rule).not.toBe("home");
    }
  });
});

describe("hardDenyReason — 개인층 쓰기 전용 문장 (T-197 R1~R4)", () => {
  it("PM-15 R1 write-personal → APPROVAL_DENY_REASON.personalWrite", () => {
    expect(hardDenyReason("write-personal", cronView)).toBe(APPROVAL_DENY_REASON.personalWrite);
  });

  it("R2 그 밖의 hard 규칙 문장은 그대로", () => {
    const rows: [Parameters<typeof hardDenyReason>[0], string][] = [
      ["read-personal", APPROVAL_DENY_REASON.personalRead],
      ["read-denied", APPROVAL_DENY_REASON.hard],
      ["write-instruction", APPROVAL_DENY_REASON.instructionWrite],
      ["write-carved-out", APPROVAL_DENY_REASON.hard],
      ["write-user-skills", APPROVAL_DENY_REASON.userSkillsWrite],
      ["write-shared-other", APPROVAL_DENY_REASON.sharedOtherWrite],
      ["write-sealed", APPROVAL_DENY_REASON.hard],
      ["write-covers-sealed", APPROVAL_DENY_REASON.coversSealedWrite],
      ["write-covers-carved-out", APPROVAL_DENY_REASON.coversCarvedOutWrite],
      ["third-party-outside", APPROVAL_DENY_REASON.thirdPartyOutside],
      ["third-party-shared", APPROVAL_DENY_REASON.thirdPartyOutside],
    ];
    for (const [rule, reason] of rows) expect(hardDenyReason(rule, cronView), rule).toBe(reason);
  });

  it("PM-15 R3 예약 view 의 memory.md 쓰기 판정 → 같은 문장 + 경로 꼬리", () => {
    const decision = tier("write", `${P}/memory.md`, cronSpec, cronView);
    expect(decision).toEqual({ tier: "hard", rule: "write-personal" });
    if (decision.tier !== "hard") return;
    const reason = hardDenyReason(decision.rule, cronView, `${P}/memory.md`);
    expect(reason.startsWith(APPROVAL_DENY_REASON.personalWrite)).toBe(true);
    expect(reason).toContain(`${P}/memory.md`);
  });

  it("R4 personalWrite 문장은 비어 있지 않고 다른 문장과 다르다", () => {
    const text = APPROVAL_DENY_REASON.personalWrite;
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toContain("{{");
    expect(text).not.toBe(APPROVAL_DENY_REASON.hard);
    expect(text).not.toBe(APPROVAL_DENY_REASON.personalRead);
  });
});
