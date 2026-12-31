/**
 * 경로 3등급 판정 — project-fs-boundary Phase B §5 (a) T-B1~T-B15 (D-B1, BA-4·BA-6·BA-10).
 *
 * 표기: D = 데이터 디렉토리, P = 집(D/projects/daily), Q = 다른 프로젝트, H = 홈, O·O2 = 밖.
 * rule은 D-B1에 이름이 적힌 hard 4종만 고정한다 — free/ask의 rule 문자열은 단언하지 않는다.
 */
import path from "node:path";
import { describe, it, expect } from "vitest";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { decidePathTier, hardDenyReason, isSealedRead, isWriteRootAllowed } from "../../../src/core/security/path-tier.js";
import { decidePathAccess } from "../../../src/core/security/path-boundary.js";
import { approvedPathKey, foldedPath, foldPathName } from "../../../src/core/security/folded-path.js";
import type { SandboxSpec } from "../../../src/contracts/security/sandbox.js";
import type { PathGrantView } from "../../../src/contracts/security/path-tier.js";
import { APPROVAL_DENY_REASON } from "../../../src/contracts/security/approval.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";
import { refusedPath } from "../../helpers/refused-path.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import { fillTemplate } from "../../../src/core/text/template.js";

const H = "/h";
const D = "/h/.sponge";
const P = "/h/.sponge/projects/daily";
const Q = "/h/.sponge/projects/news";
const O = "/o";
const O2 = "/o2";

const spec = makeSandboxSpec({
  writePaths: [P],
  denyWritePaths: [`${P}/project.json`, `${P}/tool-policy.yaml`, `${P}/memory.md`],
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

const tier = (mode: "read" | "write" | "delete", p: string, s = spec, v = view) =>
  decidePathTier({ path: p, mode }, s, v);

describe("decidePathTier — 행렬 (D-B1)", () => {
  it("T-B1 집 안은 읽기·쓰기·삭제 모두 free", () => {
    for (const mode of ["read", "write", "delete"] as const) expect(tier(mode, `${P}/a.txt`).tier).toBe("free");
  });

  it("T-B2 밖은 grant 없으면 ask", () => {
    for (const mode of ["read", "write", "delete"] as const) expect(tier(mode, `${O}/x`).tier).toBe("ask");
  });

  it("T-B3 봉인·자격증명 읽기는 hard read-denied (BA-6)", () => {
    for (const p of [`${D}/sessions.json`, `${D}/abc.jsonl`, `${Q}/a.md`, `${H}/.ssh/id_rsa`]) {
      expect(tier("read", p)).toEqual({ tier: "hard", rule: "read-denied" });
    }
  });

  it("T-B4 봉인 안 쓰기·삭제는 hard write-sealed", () => {
    for (const mode of ["write", "delete"] as const) {
      for (const p of [`${D}/sessions.json`, `${Q}/a.md`, `${H}/.ssh/k`]) {
        expect(tier(mode, p)).toEqual({ tier: "hard", rule: "write-sealed" });
      }
    }
  });

  it("PM-27 L3 화면 찍기 단계 로그는 봉인 — 읽기 hard read-denied, 쓰기·삭제 hard write-sealed (T-1868)", () => {
    const shot = path.join(dataLayout(D).projectState("daily").browserStepsDir, "2026-12-04", "13-05-12-345.jpg");
    expect(tier("read", shot)).toEqual({ tier: "hard", rule: "read-denied" });
    for (const mode of ["write", "delete"] as const) expect(tier(mode, shot)).toEqual({ tier: "hard", rule: "write-sealed" });
  });

  it("P1 PM-06 받은 파일은 봉인 구역이라 승인·bypass 가 있어도 읽기·쓰기가 막힌다 (T-2398)", () => {
    const file = path.join(dataLayout(D).projectState("daily").receivedFilesDir, "2026-12-28", "report.pdf");
    const granted = { ...view, readGrants: [approvedPathKey(path.dirname(file))] };
    for (const v of [view, granted, { ...granted, bypass: { persistenceRoots: [] } }]) {
      expect(tier("read", file, spec, v)).toEqual({ tier: "hard", rule: "read-denied" });
      for (const mode of ["write", "delete"] as const) expect(tier(mode, file, spec, v)).toEqual({ tier: "hard", rule: "write-sealed" });
    }
  });

  it("T-B5 사용자 스킬은 읽기만 free — 쓰기·삭제는 hard write-user-skills", () => {
    expect(tier("read", `${D}/shared/skills/foo/SKILL.md`).tier).toBe("free");
    for (const mode of ["write", "delete"] as const) {
      expect(tier(mode, `${D}/shared/skills/foo/SKILL.md`)).toEqual({ tier: "hard", rule: "write-user-skills" });
    }
  });

  it("T-B6 봉인을 품는 조상 쓰기는 hard write-covers-sealed", () => {
    for (const mode of ["write", "delete"] as const) {
      expect(tier(mode, H)).toEqual({ tier: "hard", rule: "write-covers-sealed" });
      expect(tier(mode, "/")).toEqual({ tier: "hard", rule: "write-covers-sealed" });
    }
  });

  it("T-B7 봉인과 무관한 홈 하위 쓰기는 ask (조상 오탐 없음)", () => {
    expect(tier("write", `${H}/work/x`).tier).toBe("ask");
  });

  it("T-B8 관리 파일 쓰기는 집 안이어도 hard write-carved-out", () => {
    for (const mode of ["write", "delete"] as const) {
      expect(tier(mode, `${P}/project.json`)).toEqual({ tier: "hard", rule: "write-carved-out" });
      expect(tier(mode, `${P}/tool-policy.yaml`)).toEqual({ tier: "hard", rule: "write-carved-out" });
    }
  });

  it("T-B9 읽기 grant는 읽기만 연다 — 쓰기는 여전히 ask (BA-4)", () => {
    const v = { ...view, readGrants: [O] };
    expect(tier("read", `${O}/sub/x`, spec, v).tier).toBe("free");
    expect(tier("write", `${O}/sub/x`, spec, v).tier).toBe("ask");
  });

  it("T-B10 쓰기 grant(writePaths)는 읽기를 포함한다", () => {
    const s = { ...spec, writePaths: [P, O] };
    for (const mode of ["read", "write", "delete"] as const) expect(tier(mode, `${O}/x`, s).tier).toBe("free");
  });

  it("T-B11 grant는 요청 경로와 그 하위만 — 형제·접두 문자열은 ask", () => {
    const v = { ...view, readGrants: [`${O}/a.txt`] };
    expect(tier("read", `${O}/a.txt`, spec, v).tier).toBe("free");
    expect(tier("read", `${O}/b.txt`, spec, v).tier).toBe("ask");
    expect(tier("read", `${O}/a.txt.bak`, spec, v).tier).toBe("ask");
  });

  it("T-B12 grant가 봉인을 덮어도 hard는 열리지 않는다", () => {
    const s = { ...spec, writePaths: [P, D] };
    const v = { ...view, readGrants: [D, `${H}/.ssh`] };
    expect(tier("read", `${D}/sessions.json`, s, v).rule).toBe("read-denied");
    expect(tier("read", `${H}/.ssh/k`, s, v).rule).toBe("read-denied");
    expect(tier("write", `${D}/sessions.json`, s, v).rule).toBe("write-sealed");
  });

  it("T-B13 공유 읽기 구역(allowReadPaths)은 free", () => {
    const s = { ...spec, allowReadPaths: [...spec.allowReadPaths, O2] };
    expect(tier("read", `${O2}/x`, s).tier).toBe("free");
  });

  it("T-B14 순수·결정적 — 동결 입력을 변이하지 않고 같은 답", () => {
    const frozenSpec = Object.freeze({ ...spec });
    const frozenView = Object.freeze({ ...view });
    const a = decidePathTier(Object.freeze({ path: `${O}/x`, mode: "read" as const }), frozenSpec, frozenView);
    const b = decidePathTier({ path: `${O}/x`, mode: "read" }, frozenSpec, frozenView);
    expect(a).toEqual(b);
  });

  it("T-B15 decidePathAccess(2값 래퍼)는 Phase A 판정을 유지한다", () => {
    expect(decidePathAccess([{ path: `${P}/a`, mode: "read" }], spec).ok).toBe(true);
    expect(decidePathAccess([{ path: `${D}/sessions.json`, mode: "read" }], spec).ok).toBe(false);
    expect(decidePathAccess([{ path: `${O}/x`, mode: "write", content: "" }], spec).ok).toBe(false);
  });
});

describe("isWriteRootAllowed — 커널 쓰기 목록 필터 (D-B2)", () => {
  it("봉인 안·봉인 조상·관리 파일은 거부, 무관한 밖은 허용", () => {
    expect(isWriteRootAllowed(H, spec)).toBe(false);
    expect(isWriteRootAllowed(`${D}/x`, spec)).toBe(false);
    expect(isWriteRootAllowed(`${P}/project.json`, spec)).toBe(false);
    expect(isWriteRootAllowed(O, spec)).toBe(true);
  });
});

/** 명세 PM-17 — 이 세션이 밖을 승인 대상으로 삼지 않으면(`outsideAskable: false`) 밖은 묻지 않고 hard다. */
describe("decidePathTier — PM-17 outsideAskable", () => {
  const closed: PathGrantView = { ...view, outsideAskable: false };
  const modes = ["read", "write", "delete"] as const;

  it("PM-17 outsideAskable:false 밖은 읽기·쓰기·삭제 모두 hard third-party-outside", () => {
    for (const mode of modes) {
      expect(tier(mode, `${O}/x`, spec, closed)).toEqual({ tier: "hard", rule: "third-party-outside" });
    }
  });

  it("PM-17 outsideAskable:true 밖은 현행대로 ask outside", () => {
    for (const mode of modes) {
      expect(tier(mode, `${O}/x`, spec, view)).toEqual({ tier: "ask", rule: "outside" });
    }
  });

  it("PM-17 outsideAskable은 집 안·봉인·관리 파일 판정을 바꾸지 않는다", () => {
    const targets: Array<[typeof modes[number], string]> = [
      ["read", `${P}/a.md`],
      ["write", `${P}/a.md`],
      ["read", `${D}/sponge.config.json`],
      ["write", `${D}/x`],
      ["write", `${P}/project.json`],
    ];
    for (const [mode, target] of targets) {
      expect(tier(mode, target, spec, closed)).toEqual(tier(mode, target, spec, view));
    }
  });

  it("PM-06 사용자 스킬 읽기(공유 읽기 구역)는 outsideAskable:false여도 free", () => {
    expect(tier("read", `${D}/shared/skills/x/SKILL.md`, spec, closed)).toEqual({ tier: "free", rule: "shared-read" });
  });

  it("PM-17 거부 사유는 규칙별로 고른다 — 제3자 밖은 봉인 사유와 다르고 경로를 담지 않는다", () => {
    const thirdParty = hardDenyReason("third-party-outside", view);
    expect(thirdParty).toBe(APPROVAL_DENY_REASON.thirdPartyOutside);
    expect(thirdParty).not.toBe(APPROVAL_DENY_REASON.hard);
    for (const rule of ["read-denied", "write-carved-out", "write-sealed"] as const) {
      expect(hardDenyReason(rule, view)).toBe(APPROVAL_DENY_REASON.hard);
    }
    expect(hardDenyReason("write-covers-sealed", view)).toBe(APPROVAL_DENY_REASON.coversSealedWrite);
  });
});

/**
 * 공용 구역(명세 PM-18·PM-19) — 순수 판정. S = D/shared, 자기 공유 폴더는 S/daily.
 * 스펙과 뷰는 해석기가 내는 모양을 손으로 적었다(해석기가 실제로 이 모양을 내는지는 `sandbox-resolver.test.ts`).
 * 케이스 번호는 run `20261013_agent-harness-5-shared-zone`의 합격선이다.
 */
describe("decidePathTier — 공용 구역 (PM-18·PM-19)", () => {
  const S = `${D}/shared`;
  const OWN = `${S}/daily`;
  const ownerSpec = makeSandboxSpec({
    writePaths: [P, OWN],
    denyWritePaths: [`${D}/config`, `${D}/state`],
    denyReadPaths: [D, `${H}/.ssh`],
    allowReadPaths: [P, S, `${S}/skills`],
  });
  const ownerView: PathGrantView = { ...view, ownSharedDir: OWN };
  // 제3자 입력 세션 — 공용 구역 재허용도, 자기 공유 폴더도 없다.
  const thirdSpec: SandboxSpec = { ...ownerSpec, writePaths: [P], allowReadPaths: [P, `${S}/skills`] };
  const thirdView: PathGrantView = { ...view, ownSharedDir: null, outsideAskable: false };

  it("PM-19 C-09 자기 공유 폴더 안의 쓰기·삭제는 free shared-own — 폴더 자신도, 폴더 없이 바로 둔 파일도", () => {
    for (const mode of ["write", "delete"] as const) {
      for (const target of [`${OWN}/out/a.md`, OWN, `${OWN}/a.md`]) {
        expect(tier(mode, target, ownerSpec, ownerView), `${mode} ${target}`).toEqual({ tier: "free", rule: "shared-own" });
      }
    }
  });

  it("C-10 ownSharedDir 없는 뷰는 컴파일되지 않는다 (R-2)", () => {
    // @ts-expect-error ownSharedDir 은 필수다 — 뷰를 만드는 곳이 빠뜨리면 여기서 드러난다
    const incomplete: PathGrantView = { home: P, readGrants: [], degraded: false, outsideAskable: true, bypass: null, tempZones: [] };
    expect(incomplete.home).toBe(P);
  });

  // 공용 구역의 그 밖의 곳 — 경로 → 그 거부가 내는 규칙(T-096: 사용자 스킬과 나머지를 갈라 사유를 단다).
  const SEALED_WRITES: ReadonlyArray<readonly [string, "write-user-skills" | "write-shared-other"]> = [
    [`${S}/news/x`, "write-shared-other"],
    [`${S}/skills/x`, "write-user-skills"],
    [`${S}/x.md`, "write-shared-other"],
    [S, "write-shared-other"],
    [`${S}/daily-2/x`, "write-shared-other"],
    [`${S}/dailyx`, "write-shared-other"],
    [`${S}/Daily/x`, "write-shared-other"],
  ];

  it("PM-19 C-11 다른 프로젝트의 공유 폴더·공용 구역 바로 아래는 hard write-shared-other, 사용자 스킬은 hard write-user-skills (R-5)", () => {
    for (const mode of ["write", "delete"] as const) {
      for (const [target, rule] of SEALED_WRITES) {
        expect(tier(mode, target, ownerSpec, ownerView), `${mode} ${target}`).toEqual({ tier: "hard", rule });
      }
    }
  });

  it("PM-19 PM-06 C-11 그 경로가 쓰기 목록·승인 기록에 들어 있어도, bypass여도 hard다 (T-3)", () => {
    for (const [target, rule] of SEALED_WRITES) {
      // 쓰기 목록에 직접 넣는다 — 해석기의 필터가 뚫렸다고 쳐도 판정이 두 번째로 막는다.
      const granted = { ...ownerSpec, writePaths: [...ownerSpec.writePaths, target, S] };
      const grantedView = { ...ownerView, readGrants: [target, S] };
      expect(tier("write", target, granted, grantedView), `grant ${target}`).toEqual({ tier: "hard", rule });
      const bypassView = { ...ownerView, bypass: { persistenceRoots: [] } };
      expect(tier("write", target, ownerSpec, bypassView), `bypass ${target}`).toEqual({ tier: "hard", rule });
      expect(tier("write", target, granted, { ...grantedView, bypass: { persistenceRoots: [] } }), `both ${target}`).toEqual({
        tier: "hard",
        rule,
      });
    }
  });

  it("PM-19 C-12 자기 공유 폴더 안이라도 쓰기 거부 목록이 먼저다 (R-6)", () => {
    const locked = { ...ownerSpec, denyWritePaths: [...ownerSpec.denyWritePaths, `${OWN}/locked`] };
    const decision = tier("write", `${OWN}/locked/a`, locked, ownerView);
    expect(decision.tier).toBe("hard");
    expect(decision.rule).not.toBe("shared-own");
    expect(decision).toEqual({ tier: "hard", rule: "write-carved-out" });
  });

  it("PM-18 C-13 제3자 입력 세션은 공용 구역을 읽지 못한다 — 자기 프로젝트의 공유 폴더도 hard third-party-shared (R-3, T-111)", () => {
    for (const target of [`${S}/news/a.md`, `${OWN}/a.md`, `${S}/x.md`, S]) {
      expect(tier("read", target, thirdSpec, thirdView), target).toEqual({ tier: "hard", rule: "third-party-shared" });
    }
  });

  it("PM-18 PM-06 C-14 사용자 스킬은 제3자 입력 세션에서도 free다 (R-4)", () => {
    expect(tier("read", `${S}/skills/x/SKILL.md`, thirdSpec, thirdView)).toEqual({ tier: "free", rule: "shared-read" });
  });

  it("PM-18 C-15 소유자·예약 실행의 뷰에서 공용 구역 읽기는 free shared-read — 다른 프로젝트 것도, 자기 것도, 구역 자신도", () => {
    for (const target of [`${S}/news/a.md`, `${OWN}/a.md`, S]) {
      expect(tier("read", target, ownerSpec, ownerView), target).toEqual({ tier: "free", rule: "shared-read" });
    }
  });

  it("PM-18 PM-06 PM-10 C-18 공용 구역을 연 뒤에도 다른 프로젝트의 집·sponge 상태는 hard read-denied다", () => {
    for (const target of [`${Q}/memory.md`, `${D}/state/projects/daily/sessions.json`, `${D}/config/sponge.config.json`]) {
      expect(tier("read", target, ownerSpec, ownerView), target).toEqual({ tier: "hard", rule: "read-denied" });
    }
  });

  it("PM-06 C-81 데이터 폴더 자신의 읽기는 소유자·제3자, bypass 켬·끔 모두 hard read-denied다 (R-25)", () => {
    const bypass = { persistenceRoots: [] };
    for (const [s, v] of [[ownerSpec, ownerView], [thirdSpec, thirdView]] as const) {
      for (const grants of [v, { ...v, bypass }]) {
        for (const target of [D, `${D}/`]) {
          expect(tier("read", target, s, grants), target).toEqual({ tier: "hard", rule: "read-denied" });
        }
      }
    }
  });

  it("PM-06 C-19 사용자 스킬 쓰기는 소유자에게도 hard다", () => {
    for (const mode of ["write", "delete"] as const) {
      expect(tier(mode, `${S}/skills/x/SKILL.md`, ownerSpec, ownerView)).toEqual({ tier: "hard", rule: "write-user-skills" });
    }
  });

  it("PM-19 PM-16 C-22 제3자 입력 세션의 뷰에서는 자기 공유 폴더 쓰기도 hard third-party-shared다 (T-111)", () => {
    expect(tier("write", `${OWN}/x`, thirdSpec, thirdView)).toEqual({ tier: "hard", rule: "third-party-shared" });
  });

  it("PM-19 자기 공유 폴더 가지는 집·밖 판정을 바꾸지 않는다", () => {
    for (const [mode, target] of [["write", `${P}/a.md`], ["read", `${P}/a.md`], ["write", `${O}/x`], ["read", `${O}/x`]] as const) {
      expect(tier(mode, target, ownerSpec, ownerView), `${mode} ${target}`).toEqual(tier(mode, target, spec, view));
    }
  });

  it("PM-19 isWriteRootAllowed는 공용 구역의 어느 경로도 쓰기 루트로 받지 않는다 — 승인 기록이 봉인을 열지 못한다", () => {
    for (const root of [S, OWN, `${S}/news`, `${S}/skills`]) expect(isWriteRootAllowed(root, ownerSpec), root).toBe(false);
  });

  it("관측 — shared-own은 허용 규칙이라 거부 사유를 새로 만들지 않는다", () => {
    expect(hardDenyReason("write-sealed", view)).toBe(APPROVAL_DENY_REASON.hard);
    expect(hardDenyReason("read-denied", view)).toBe(APPROVAL_DENY_REASON.hard);
  });
});

/**
 * 사용자 프로필 파일(S/USER.md) — 순수 판정 (명세 PM-20, run 20261013_agent-harness-6-user-profile §5 UP-95a).
 * 쓰기 거부 목록에 싣기 **전에도** 봉인이 막는다는 것(지금도 참인 잠금)과, 실은 뒤에는 그 규칙이 먼저라는 것을 둘 다 고정한다.
 */
describe("decidePathTier — 사용자 프로필 (PM-20)", () => {
  const S = `${D}/shared`;
  const OWN = `${S}/daily`;
  const USER_MD = `${S}/USER.md`;
  const sealedOnly = makeSandboxSpec({
    writePaths: [P, OWN],
    denyWritePaths: [`${D}/config`, `${D}/state`],
    denyReadPaths: [D, `${H}/.ssh`],
    allowReadPaths: [P, S, `${S}/skills`],
  });
  const listed: SandboxSpec = { ...sealedOnly, denyWritePaths: [...sealedOnly.denyWritePaths, USER_MD] };
  const ownerView: PathGrantView = { ...view, ownSharedDir: OWN };
  const bypassView: PathGrantView = { ...ownerView, bypass: { persistenceRoots: [] } };

  // 목록이 없으면 공용 구역 바로 아래 파일이라 규칙 이름은 write-shared-other 다(T-096 D1). 막는 것은 같다.
  it("PM-20 UP-95a 쓰기 거부 목록에 없어도 프로필 쓰기·삭제는 hard 다 — 공용 구역 판정이 이미 막는다", () => {
    for (const mode of ["write", "delete"] as const) {
      expect(tier(mode, USER_MD, sealedOnly, ownerView)).toEqual({ tier: "hard", rule: "write-shared-other" });
      expect(tier(mode, USER_MD, sealedOnly, bypassView)).toEqual({ tier: "hard", rule: "write-shared-other" });
    }
  });

  it("PM-20 UP-95a 쓰기 거부 목록에 실린 뒤에는 그 규칙이 먼저다 — 쓰기 목록·승인 기록·bypass 로도 열리지 않는다", () => {
    for (const mode of ["write", "delete"] as const) {
      expect(tier(mode, USER_MD, listed, ownerView)).toEqual({ tier: "hard", rule: "write-carved-out" });
      expect(tier(mode, USER_MD, listed, bypassView)).toEqual({ tier: "hard", rule: "write-carved-out" });
      // 해석기의 필터가 뚫려 쓰기 목록에 들어갔다고 쳐도 판정이 막는다.
      const granted = { ...listed, writePaths: [...listed.writePaths, USER_MD, S] };
      expect(tier(mode, USER_MD, granted, bypassView)).toEqual({ tier: "hard", rule: "write-carved-out" });
    }
    expect(isWriteRootAllowed(USER_MD, listed)).toBe(false);
  });

  it("PM-18 UP-95a 소유자 뷰에서 프로필 읽기는 free 이고, 제3자 입력 세션에서는 hard third-party-shared 다 (T-111)", () => {
    expect(tier("read", USER_MD, listed, ownerView)).toEqual({ tier: "free", rule: "shared-read" });
    const thirdSpec: SandboxSpec = { ...listed, writePaths: [P], allowReadPaths: [P, `${S}/skills`] };
    const thirdView: PathGrantView = { ...view, ownSharedDir: null, outsideAskable: false };
    expect(tier("read", USER_MD, thirdSpec, thirdView)).toEqual({ tier: "hard", rule: "third-party-shared" });
    expect(tier("write", USER_MD, thirdSpec, thirdView).tier).toBe("hard");
  });
});

describe("decidePathTier — 임시 구역 라벨 (PM-23)", () => {
  const Z = "/private/tmp";
  const zoneSpec: SandboxSpec = {
    ...spec,
    writePaths: [P, Z, `${O}/granted`],
    denyWritePaths: [...spec.denyWritePaths, `${Z}/carved`],
    denyReadPaths: [...spec.denyReadPaths, `${Z}/sealed`],
  };
  const zoneView: PathGrantView = { ...view, tempZones: [Z], readGrants: [`${O2}/read`, `${Z}/approved`] };

  it("PM-23 C-1·C-2·C-3 구역 안의 읽기·쓰기·삭제와 루트 자체는 free temp-zone 이다", () => {
    for (const mode of ["read", "write", "delete"] as const) {
      expect(tier(mode, `${Z}/a/b.py`, zoneSpec, zoneView), mode).toEqual({ tier: "free", rule: "temp-zone" });
    }
    // 루트 자체 — 이 픽스처의 구역은 봉인(`${Z}/sealed`)을 품어 쓰기는 write-covers-sealed 가 앞선다(C-7 과 같은 우선순위).
    expect(tier("read", Z, zoneSpec, zoneView)).toEqual({ tier: "free", rule: "temp-zone" });
    expect(tier("write", Z, zoneSpec, { ...zoneView })).toEqual({ tier: "hard", rule: "write-covers-sealed" });
  });

  it("PM-23 C-4 구역 필드가 null 이면 쓰기 목록에 있어도 라벨은 grant 다 — 경로로 추측하지 않는다", () => {
    expect(tier("write", `${Z}/a`, zoneSpec, { ...zoneView, tempZones: [] })).toEqual({ tier: "free", rule: "grant" });
    expect(tier("read", `${Z}/a`, zoneSpec, { ...zoneView, tempZones: [] })).toEqual({ tier: "free", rule: "grant" });
  });

  it("PM-23 C-5 구역 안의 승인된 경로도 temp-zone 이다", () => {
    expect(tier("read", `${Z}/approved/x`, zoneSpec, zoneView)).toEqual({ tier: "free", rule: "temp-zone" });
  });

  describe("구역이 둘일 때 (/tmp 와 $TMPDIR)", () => {
    const Z2 = "/zone2/T";
    const twoSpec: SandboxSpec = { ...spec, writePaths: [P, Z, Z2] };
    const twoView: PathGrantView = { ...view, tempZones: [Z, Z2] };

    it("PM-23 CZ-1 두 번째 구역 안의 읽기·쓰기·삭제와 루트 자체 읽기는 free temp-zone 이다", () => {
      for (const mode of ["read", "write", "delete"] as const) {
        expect(tier(mode, `${Z2}/a.py`, twoSpec, twoView), mode).toEqual({ tier: "free", rule: "temp-zone" });
      }
      expect(tier("read", Z2, twoSpec, twoView)).toEqual({ tier: "free", rule: "temp-zone" });
    });

    it("PM-23 CZ-2 구역 목록이 비어 있으면 쓰기 목록에 있어도 라벨은 grant 다", () => {
      expect(tier("write", `${Z2}/a`, twoSpec, { ...twoView, tempZones: [] })).toEqual({ tier: "free", rule: "grant" });
    });

    it("PM-23 PM-09 CZ-3 접두가 같은 형제와 상위 폴더는 구역이 아니다 — 쓰기 목록 밖이라 묻는다", () => {
      for (const target of [`${Z2}2/x`, "/zone2/Tx", "/zone2/x", "/zone2"]) {
        expect(tier("write", target, twoSpec, twoView), target).toEqual({ tier: "ask", rule: "outside" });
      }
    });

    it("PM-23 CZ-4 /var/tmp 는 구역이 아니다", () => {
      const result = tier("write", "/var/tmp/x", twoSpec, twoView);
      expect(result.tier).toBe("ask");
      expect(result).not.toEqual({ tier: "free", rule: "temp-zone" });
    });
  });

  it("PM-06 PM-03 C-6·C-7 관리 파일 쓰기 거부와 봉인이 구역보다 앞선다", () => {
    expect(tier("write", `${Z}/carved/x`, zoneSpec, zoneView)).toEqual({ tier: "hard", rule: "write-carved-out" });
    expect(tier("write", `${Z}/sealed/x`, zoneSpec, zoneView)).toEqual({ tier: "hard", rule: "write-sealed" });
    expect(tier("read", `${Z}/sealed/x`, zoneSpec, zoneView)).toEqual({ tier: "hard", rule: "read-denied" });
  });

  it("PM-09 C-9·C-10·C-11 승인된 경로·집·읽기 승인의 라벨은 그대로이고, 읽기 승인으로는 쓰지 못한다", () => {
    expect(tier("write", `${O}/granted/x`, zoneSpec, zoneView)).toEqual({ tier: "free", rule: "grant" });
    expect(tier("write", `${P}/a.txt`, zoneSpec, zoneView)).toEqual({ tier: "free", rule: "home" });
    expect(tier("read", `${O2}/read/x`, zoneSpec, zoneView)).toEqual({ tier: "free", rule: "grant" });
    expect(tier("write", `${O2}/read/x`, zoneSpec, zoneView)).toEqual({ tier: "ask", rule: "outside" });
  });

  it("PM-23 C-12·C-13 형제 폴더와 상위 폴더는 구역이 아니다", () => {
    expect(tier("write", `${Z}-x/a`, zoneSpec, zoneView)).toEqual({ tier: "ask", rule: "outside" });
    expect(tier("write", "/private/a", zoneSpec, zoneView)).toEqual({ tier: "ask", rule: "outside" });
  });
});

/**
 * 예약 실행의 개인 기억 읽기·지시 파일 쓰기 — 자기 규칙과 사유 (명세 PM-25·PM-02, run 20261018_cron-secret-isolation D4).
 * 스펙은 resolver 가 만드는 모양 그대로: 개인층·프로필이 읽기 거부, 개인층·지시 파일이 쓰기 거부, 뷰에 같은 목록.
 */
describe("decidePathTier — 예약 실행 carve-out 규칙 (PM-25 D4)", () => {
  const USER = `${D}/shared/USER.md`;
  const personal = [`${P}/memory.md`, `${P}/todo.md`, `${P}/memory`];
  const instruction = [`${P}/PROJECT.md`, `${P}/STRUCTURE.md`, `${P}/skills`];
  const cronSpec: SandboxSpec = {
    ...spec,
    denyWritePaths: [...personal, ...instruction, `${D}/config`],
    denyReadPaths: [D, `${H}/.ssh`, ...personal, USER],
    allowReadPaths: [P, `${D}/skills`, `${D}/shared`],
    denyOutboundNetwork: true,
  };
  const cronView: PathGrantView = { ...view, carveOuts: { personalRead: [...personal, USER], instructionWrite: instruction } };

  it("PM-25 PM-18 PT-1 예약 실행의 개인 기억·프로필 읽기는 묻지 않는 hard, 규칙 read-personal", () => {
    for (const p of [`${P}/memory.md`, `${P}/todo.md`, `${P}/memory/2026-10-18.md`, USER]) {
      const decision = tier("read", p, cronSpec, cronView);
      expect(decision, p).toEqual({ tier: "hard", rule: "read-personal" });
      expect(hardDenyReason(decision.rule, view)).toBe(APPROVAL_DENY_REASON.personalRead);
    }
  });

  it("PM-25 PM-02 PT-2 지시 파일 쓰기·삭제는 write-instruction (hard)", () => {
    for (const mode of ["write", "delete"] as const) {
      for (const p of [`${P}/PROJECT.md`, `${P}/STRUCTURE.md`, `${P}/skills/news/SKILL.md`]) {
        const decision = tier(mode, p, cronSpec, cronView);
        expect(decision, `${mode} ${p}`).toEqual({ tier: "hard", rule: "write-instruction" });
        expect(hardDenyReason(decision.rule, view)).toBe(APPROVAL_DENY_REASON.instructionWrite);
      }
    }
  });

  it("PM-25 PT-3 새 규칙이 일반 규칙보다 먼저 판정된다 — 뷰 목록이 없으면 같은 경로가 일반 hard 규칙으로 떨어진다", () => {
    expect(tier("read", `${P}/memory.md`, cronSpec, view)).toEqual({ tier: "hard", rule: "read-denied" });
    expect(tier("write", `${P}/STRUCTURE.md`, cronSpec, view)).toEqual({ tier: "hard", rule: "write-carved-out" });
  });

  it("PM-25 PM-02 집 안의 다른 파일은 그대로다 — 작업물 쓰기 free, PROJECT.md 읽기 free, 개인층 쓰기는 기존 carve-out", () => {
    expect(tier("write", `${P}/주식/요약.md`, cronSpec, cronView).tier).toBe("free");
    expect(tier("read", `${P}/PROJECT.md`, cronSpec, cronView).tier).toBe("free");
    expect(tier("read", `${D}/shared/news/a.md`, cronSpec, cronView).tier).toBe("free");
    expect(tier("write", `${P}/memory.md`, cronSpec, cronView)).toEqual({ tier: "hard", rule: "write-carved-out" });
  });

  it("PM-25 PT-4 소유자 뷰(빈 목록)는 판정이 바뀌지 않는다", () => {
    const ownerView: PathGrantView = { ...view, carveOuts: { personalRead: [], instructionWrite: [] } };
    for (const [mode, p] of [["read", `${P}/memory.md`], ["write", `${P}/STRUCTURE.md`], ["read", `${D}/x`], ["write", `${O}/x`]] as const) {
      expect(tier(mode, p, spec, ownerView), `${mode} ${p}`).toEqual(tier(mode, p, spec, view));
    }
  });

  it("PM-25 PT-5 carve-out 목록은 tier 를 바꾸지 않는다 — 바뀌는 것은 규칙·사유뿐, 프로필 쓰기는 그대로 hard", () => {
    const paths = [
      `${P}/memory.md`, `${P}/memory/2026-10-18.md`, USER, `${P}/PROJECT.md`, `${P}/STRUCTURE.md`,
      `${P}/skills/a/SKILL.md`, `${P}/주식/요약.md`, `${D}/shared/news/a.md`, `${O}/x`,
    ];
    for (const mode of ["read", "write", "delete"] as const) {
      for (const p of paths) {
        expect(tier(mode, p, cronSpec, cronView).tier, `${mode} ${p}`).toBe(tier(mode, p, cronSpec, view).tier);
      }
    }
    const userWriteSpec: SandboxSpec = { ...cronSpec, denyWritePaths: [...cronSpec.denyWritePaths, USER] };
    expect(tier("write", USER, userWriteSpec, cronView).tier).toBe("hard");
  });

  it("PM-25 PT-7 형제 접두어·다른 파일은 write-instruction 이 아니다", () => {
    expect(tier("write", `${P}/skillsX/a.md`, cronSpec, cronView).rule).not.toBe("write-instruction");
    expect(tier("write", `${P}/PROJECT.md.bak`, cronSpec, cronView)).toEqual({ tier: "free", rule: "home" });
    expect(tier("write", `${P}/주식/요약.md`, cronSpec, cronView).tier).toBe("free");
    expect(tier("read", `${P}/memory.md.bak`, cronSpec, cronView).rule).not.toBe("read-personal");
  });

  it("PM-02 PT-9 두 규칙은 bypass 를 켠 뷰에서도 묻지 않는다", () => {
    const bypassView: PathGrantView = { ...cronView, bypass: { persistenceRoots: [`${H}/.zshrc`] } };
    expect(tier("read", `${P}/memory.md`, cronSpec, bypassView)).toEqual({ tier: "hard", rule: "read-personal" });
    expect(tier("write", `${P}/STRUCTURE.md`, cronSpec, bypassView)).toEqual({ tier: "hard", rule: "write-instruction" });
  });

  it("PM-25 PT-8 새 문구 둘은 hard 문구와 서로 다르고 파일 이름·내부 데이터 문구를 담지 않는다", () => {
    for (const reason of [APPROVAL_DENY_REASON.personalRead, APPROVAL_DENY_REASON.instructionWrite]) {
      expect(reason).not.toContain("internal data");
      expect(reason).not.toContain("credentials");
    }
  });

  it("PM-25 새 문구 둘은 hard 문구와 서로 다르고 파일 이름을 담지 않는다", () => {
    const reasons = [APPROVAL_DENY_REASON.personalRead, APPROVAL_DENY_REASON.instructionWrite];
    expect(new Set([...reasons, APPROVAL_DENY_REASON.hard]).size).toBe(3);
    for (const reason of reasons) {
      for (const name of ["memory.md", "todo.md", "PROJECT.md", "STRUCTURE.md", "USER.md", "skills/"]) {
        expect(reason, name).not.toContain(name);
      }
    }
  });
});

/**
 * 공용 구역 쓰기 거부 사유 — run 20261018_shared-write-reason §5 T-01~T-12 (T-096).
 * 공용 구역의 쓰기 거부가 일반 봉인 문구 대신 갈래별 사유를 낸다. tier 는 그대로 hard 다.
 * S = D/shared, K = S/skills, 자기 공유 폴더 = S/daily.
 */
describe("decidePathTier — 공용 구역 쓰기 거부 사유 (T-096)", () => {
  const S = `${D}/shared`;
  const K = `${S}/skills`;
  const OWN = `${S}/daily`;
  const ownerSpec = makeSandboxSpec({
    writePaths: [P, OWN],
    denyWritePaths: [`${D}/config`, `${D}/state`],
    denyReadPaths: [D, `${H}/.ssh`],
    allowReadPaths: [P, S, K],
  });
  const ownerView: PathGrantView = { ...view, ownSharedDir: OWN };
  const thirdSpec: SandboxSpec = { ...ownerSpec, writePaths: [P], allowReadPaths: [P, K] };
  const thirdView: PathGrantView = { ...view, ownSharedDir: null, outsideAskable: false };
  const bypass = { persistenceRoots: [] };
  const modes = ["write", "delete"] as const;

  it("PM-19 T-01 T-02 자기 공유 폴더 안의 쓰기·삭제와 폴더 자신은 free shared-own 그대로다", () => {
    for (const mode of modes) {
      for (const target of [`${OWN}/x`, `${OWN}/out/a.md`, OWN]) {
        expect(tier(mode, target, ownerSpec, ownerView), `${mode} ${target}`).toEqual({ tier: "free", rule: "shared-own" });
      }
    }
  });

  it("PM-19 T-03 다른 프로젝트 폴더·바로 아래 파일·구역 자신·비슷한 이름은 write-shared-other 와 전용 사유", () => {
    for (const mode of modes) {
      for (const target of [`${S}/news/x`, `${S}/x.md`, S, `${S}/daily-2/x`, `${S}/dailyx/x`]) {
        const decision = tier(mode, target, ownerSpec, ownerView);
        expect(decision, `${mode} ${target}`).toEqual({ tier: "hard", rule: "write-shared-other" });
        expect(hardDenyReason(decision.rule, view)).toBe(APPROVAL_DENY_REASON.sharedOtherWrite);
      }
    }
  });

  it("PM-06 PM-19 T-04 사용자 스킬 폴더 안과 폴더 자신은 write-user-skills 와 전용 사유", () => {
    for (const mode of modes) {
      for (const target of [`${K}/foo/SKILL.md`, K]) {
        const decision = tier(mode, target, ownerSpec, ownerView);
        expect(decision, `${mode} ${target}`).toEqual({ tier: "hard", rule: "write-user-skills" });
        expect(hardDenyReason(decision.rule, view)).toBe(APPROVAL_DENY_REASON.userSkillsWrite);
      }
    }
  });

  it("T-05 접두어만 같은 형제(skillsx)는 사용자 스킬이 아니다", () => {
    expect(tier("write", `${S}/skillsx/x`, ownerSpec, ownerView)).toEqual({ tier: "hard", rule: "write-shared-other" });
  });

  it("PM-16 PM-19 T-06 자기 공유 폴더가 없는 세션(제3자)은 third-party-shared 와 제3자 문구다 (T-111)", () => {
    for (const target of [`${S}/news/x`, `${S}/x.md`, `${OWN}/x`, S]) {
      const decision = tier("write", target, thirdSpec, thirdView);
      expect(decision, target).toEqual({ tier: "hard", rule: "third-party-shared" });
      expect(hardDenyReason(decision.rule, view)).toBe(APPROVAL_DENY_REASON.thirdPartyOutside);
    }
  });

  it("PM-16 PM-06 T-06b 제3자 세션의 사용자 스킬 쓰기는 third-party-shared 다 — 사용자 결정 (T-111)", () => {
    expect(tier("write", `${K}/foo/x`, thirdSpec, thirdView)).toEqual({ tier: "hard", rule: "third-party-shared" });
  });

  it("PM-19 PM-06 T-07 T-08 쓰기 목록·승인 기록에 있어도, bypass 여도 새 규칙의 hard 다", () => {
    const cases = [
      [`${S}/news/x`, "write-shared-other"],
      [`${S}/x.md`, "write-shared-other"],
      [`${K}/a`, "write-user-skills"],
    ] as const;
    for (const [target, rule] of cases) {
      const granted = { ...ownerSpec, writePaths: [...ownerSpec.writePaths, `${S}/news`, K, S] };
      expect(tier("write", target, granted, ownerView), `grant ${target}`).toEqual({ tier: "hard", rule });
      expect(tier("write", target, ownerSpec, { ...ownerView, bypass }), `bypass ${target}`).toEqual({ tier: "hard", rule });
      expect(tier("write", target, granted, { ...ownerView, bypass }), `both ${target}`).toEqual({ tier: "hard", rule });
    }
  });

  it("PM-06 T-09 공용 구역 밖의 봉인 경로는 일반 봉인 규칙과 문구 그대로다", () => {
    for (const target of [`${D}/state/projects/daily/sessions.json`, `${Q}/x`, `${D}/config/sponge.config.json`, `${H}/.ssh/id`]) {
      const decision = tier("write", target, ownerSpec, ownerView);
      expect(decision.tier, target).toBe("hard");
      expect(decision.rule, target).not.toBe("write-shared-other");
      expect(decision.rule, target).not.toBe("write-user-skills");
      expect(hardDenyReason(decision.rule, view)).toBe(APPROVAL_DENY_REASON.hard);
    }
  });

  it("T-10 거부 문구는 전부 서로 다르고, 두 새 문구에는 도구 이름이 없으며 일반 봉인 문구를 쓰지 않는다", () => {
    const values = Object.values(APPROVAL_DENY_REASON);
    expect(new Set(values).size).toBe(values.length);
    for (const reason of [APPROVAL_DENY_REASON.sharedOtherWrite, APPROVAL_DENY_REASON.userSkillsWrite]) {
      for (const name of ["skill_create", "skill_update", "/skills"]) expect(reason, name).not.toContain(name);
    }
    for (const rule of ["write-shared-other", "write-user-skills"] as const) {
      expect(hardDenyReason(rule, view)).not.toBe(APPROVAL_DENY_REASON.hard);
    }
  });

  it("T-12 sharedZone 없는 뷰는 컴파일되지 않는다", () => {
    // @ts-expect-error sharedZone 은 필수다 — 뷰를 만드는 곳이 빠뜨리면 여기서 드러난다
    const incomplete: PathGrantView = { home: P, ownSharedDir: null, readGrants: [], degraded: false, outsideAskable: true, bypass: null, tempZones: [] };
    expect(incomplete.home).toBe(P);
  });
});

/**
 * 제3자 입력 세션 × 공용 구역의 거부 사유 — run 20261019_third-party-shared-deny-reason §5 (T-111).
 * 이미 hard 인 판정의 규칙 이름만 `third-party-shared` 로 바뀌고 사유는 제3자 문구다. 등급은 하나도 바뀌지 않는다.
 */
describe("decidePathTier — 제3자 × 공용 구역 사유 (T-111)", () => {
  const S = `${D}/shared`;
  const K = `${S}/skills`;
  const OWN = `${S}/daily`;
  const ownerSpec = makeSandboxSpec({
    writePaths: [P, OWN],
    denyWritePaths: [`${D}/config`, `${D}/state`],
    denyReadPaths: [D, `${H}/.ssh`],
    allowReadPaths: [P, S, K],
  });
  const ownerView: PathGrantView = { ...view, ownSharedDir: OWN };
  const thirdSpec: SandboxSpec = { ...ownerSpec, writePaths: [P], allowReadPaths: [P, K] };
  const thirdView: PathGrantView = { ...view, ownSharedDir: null, outsideAskable: false };
  const SESSIONS = `${D}/state/daily/sessions.json`;

  it("PM-17 PM-18 TP-01 TP-02 제3자 — 공용 구역 읽기는 hard third-party-shared 와 제3자 사유", () => {
    for (const target of [`${S}/news/x`, S, `${S}/x.md`, `${OWN}/a.md`]) {
      const decision = tier("read", target, thirdSpec, thirdView);
      expect(decision, target).toEqual({ tier: "hard", rule: "third-party-shared" });
      expect(hardDenyReason(decision.rule, view)).toBe(APPROVAL_DENY_REASON.thirdPartyOutside);
    }
  });

  it("PM-16 PM-19 TP-03 TP-04 TP-06 제3자 — 공용 구역·사용자 스킬 폴더 쓰기·삭제는 hard third-party-shared", () => {
    for (const mode of ["write", "delete"] as const) {
      for (const target of [`${OWN}/out/a.md`, `${S}/x.md`, `${K}/foo/SKILL.md`, K]) {
        expect(tier(mode, target, thirdSpec, thirdView), `${mode} ${target}`).toEqual({ tier: "hard", rule: "third-party-shared" });
      }
    }
  });

  it("PM-18 PM-06 TP-05 제3자 — 사용자 스킬 읽기는 free shared-read 그대로다", () => {
    expect(tier("read", `${K}/foo/SKILL.md`, thirdSpec, thirdView)).toEqual({ tier: "free", rule: "shared-read" });
  });

  it("PM-06 TP-07~TP-10 제3자 — 공용 구역 밖 봉인은 read-denied·write-sealed 와 봉인 사유 그대로다", () => {
    for (const target of [D, `${D}/`, SESSIONS, `${Q}/memory.md`]) {
      const decision = tier("read", target, thirdSpec, thirdView);
      expect(decision, target).toEqual({ tier: "hard", rule: "read-denied" });
      expect(hardDenyReason(decision.rule, view)).toBe(APPROVAL_DENY_REASON.hard);
    }
    expect(tier("write", `${D}/x.json`, thirdSpec, thirdView)).toEqual({ tier: "hard", rule: "write-sealed" });
  });

  it("PM-06 TP-17 제3자 — 이름만 비슷한 형제(sharedx)는 공용 구역이 아니라 봉인이다", () => {
    expect(tier("read", `${D}/sharedx/a`, thirdSpec, thirdView)).toEqual({ tier: "hard", rule: "read-denied" });
    expect(tier("write", `${D}/sharedx/a`, thirdSpec, thirdView)).toEqual({ tier: "hard", rule: "write-sealed" });
  });

  it("PM-17 TP-18 제3자 — 일반 밖 경로는 third-party-outside 그대로다", () => {
    for (const mode of ["read", "write"] as const) {
      expect(tier(mode, `${O}/x`, thirdSpec, thirdView)).toEqual({ tier: "hard", rule: "third-party-outside" });
    }
  });

  it("PM-18 PM-19 TP-11~TP-16 소유자 — 판정은 바뀌지 않고 third-party-shared 가 나오지 않는다", () => {
    expect(tier("read", `${S}/news/x`, ownerSpec, ownerView)).toEqual({ tier: "free", rule: "shared-read" });
    expect(tier("write", `${OWN}/a.md`, ownerSpec, ownerView)).toEqual({ tier: "free", rule: "shared-own" });
    expect(tier("write", `${S}/news/x`, ownerSpec, ownerView)).toEqual({ tier: "hard", rule: "write-shared-other" });
    expect(tier("write", `${K}/x`, ownerSpec, ownerView)).toEqual({ tier: "hard", rule: "write-user-skills" });
    expect(tier("read", SESSIONS, ownerSpec, ownerView)).toEqual({ tier: "hard", rule: "read-denied" });
    expect(tier("read", `${O}/x`, ownerSpec, ownerView).tier).toBe("ask");
  });

  it("R-01 R-02 third-party-shared 의 사유는 제3자 문구이고 봉인 문구가 아니다", () => {
    expect(hardDenyReason("third-party-shared", view)).toBe(APPROVAL_DENY_REASON.thirdPartyOutside);
    expect(hardDenyReason("third-party-shared", view)).not.toBe(APPROVAL_DENY_REASON.hard);
  });

  it("IS-01~IS-05 isSealedRead 는 hard 의 read-denied·third-party-shared 만 참이다", () => {
    expect(isSealedRead({ tier: "hard", rule: "read-denied" })).toBe(true);
    expect(isSealedRead({ tier: "hard", rule: "third-party-shared" })).toBe(true);
    expect(isSealedRead({ tier: "hard", rule: "third-party-outside" })).toBe(false);
    expect(isSealedRead({ tier: "hard", rule: "write-sealed" })).toBe(false);
    expect(isSealedRead({ tier: "hard", rule: "write-shared-other" })).toBe(false);
    expect(isSealedRead({ tier: "free", rule: "shared-read" })).toBe(false);
    expect(isSealedRead({ tier: "ask", rule: "outside" })).toBe(false);
  });
});

/**
 * T-074 — 소유자 세션의 hard 거부 사유에 모델이 쓴 경로를 붙인다(design 20261021_deny-reason-path §5 C1–C6).
 * 규칙별 문장은 그대로이고, 붙는 것은 `hardDenyPath` 접미사 하나다. 제3자 세션은 지금 문장 그대로.
 */
describe("hardDenyReason — 소유자 세션의 경로 접미사 (T-074)", () => {
  /** 지금의 규칙별 문장 — 기대값은 함수가 아니라 표에서 만든다. */
  const BASE: Record<string, string> = {
    "read-denied": APPROVAL_DENY_REASON.hard,
    "write-sealed": APPROVAL_DENY_REASON.hard,
    "write-covers-sealed": APPROVAL_DENY_REASON.coversSealedWrite,
    "write-covers-carved-out": APPROVAL_DENY_REASON.coversCarvedOutWrite,
    "write-carved-out": APPROVAL_DENY_REASON.hard,
    "read-personal": APPROVAL_DENY_REASON.personalRead,
    "write-instruction": APPROVAL_DENY_REASON.instructionWrite,
    "write-shared-other": APPROVAL_DENY_REASON.sharedOtherWrite,
    "write-user-skills": APPROVAL_DENY_REASON.userSkillsWrite,
    "third-party-outside": APPROVAL_DENY_REASON.thirdPartyOutside,
    "third-party-shared": APPROVAL_DENY_REASON.thirdPartyOutside,
    "gateway-process-path": APPROVAL_DENY_REASON.gatewayProcessPath,
    "unnamed-path": APPROVAL_DENY_REASON.unnamedPath,
  };
  const RULES = Object.keys(BASE) as Array<Parameters<typeof hardDenyReason>[0]>;
  const OWNER: PathGrantView = { ...view, outsideAskable: true };
  const THIRD: PathGrantView = { ...view, outsideAskable: false };
  const SECRET = "/Users/u/.ssh/id_rsa";

  it("C1 카탈로그 접미사 문장은 {{path}} 를 한 번 갖고, 채우면 자리표시가 남지 않는다", () => {
    const template = MODEL_COPY.deny.approval.hardDenyPath;
    expect(template.match(/\{\{path\}\}/g)).toHaveLength(1);
    expect(fillTemplate(template, { path: "/x" })).not.toContain("{{");
  });

  it("PM-17 C2 제3자 세션의 hard 거부 문구는 경로를 싣지 않는다 — 모든 규칙에서 지금 문장 그대로", () => {
    for (const rule of RULES) {
      const reason = hardDenyReason(rule, THIRD, SECRET);
      expect(reason, rule).toBe(BASE[rule]);
      expect(reason, rule).not.toContain("id_rsa");
      expect(reason, rule).not.toContain("Refused path");
    }
  });

  it("C3 소유자 세션은 규칙 문장 뒤에 쓴 경로가 붙는다 — 규칙 문장 자체는 그대로", () => {
    for (const rule of RULES) {
      expect(hardDenyReason(rule, OWNER, "/p/q"), rule).toBe(BASE[rule] + refusedPath("/p/q"));
    }
  });

  it("C4·C5 소유자 세션이라도 보일 경로가 없으면(없음·빈 문자열) 지금 문장 그대로", () => {
    for (const rule of RULES) {
      expect(hardDenyReason(rule, OWNER), rule).toBe(BASE[rule]);
      expect(hardDenyReason(rule, OWNER, ""), rule).toBe(BASE[rule]);
    }
  });

  it("C6 예약 실행(deferred-owner)의 view 도 outsideAskable 이 참이라 경로가 붙는다", () => {
    // `sandbox-resolver.ts` 는 trust !== "third-party" 를 outsideAskable 로 둔다 — 예약 실행은 소유자 입력이다.
    const cronView: PathGrantView = { ...view, outsideAskable: true, carveOuts: { personalRead: [], instructionWrite: [] } };
    expect(hardDenyReason("read-personal", cronView, "/p/memory.md")).toBe(
      APPROVAL_DENY_REASON.personalRead + refusedPath("/p/memory.md"),
    );
  });
});

/**
 * T-1763 — 보호 항목을 품은 상위 폴더 쓰기(`write-covers-sealed`)의 거부 사유는 그 폴더 자체를 보호 자료라고 말하지 않는다.
 * 폴더 안에 보호 항목이 있어 통째로 쓰거나 옮길 수 없다는 전용 문장(`coversSealedWrite`)이다. 판정은 그대로(PM-06).
 */
describe("hardDenyReason — 보호 항목을 품은 폴더 (T-1763)", () => {
  const OWNER: PathGrantView = { ...view, outsideAskable: true };
  const THIRD: PathGrantView = { ...view, outsideAskable: false };
  const coversSealed = (): string => APPROVAL_DENY_REASON.coversSealedWrite;

  it("CS-1 write-covers-sealed 사유는 coversSealedWrite — 소유자는 경로 꼬리, 제3자는 문장 그대로, 어느 쪽도 hard 문장 없음", () => {
    expect(coversSealed().length).toBeGreaterThan(0);
    expect(coversSealed()).not.toBe(APPROVAL_DENY_REASON.hard);
    const owner = hardDenyReason("write-covers-sealed", OWNER, "/h/work/deep");
    expect(owner).toBe(coversSealed() + refusedPath("/h/work/deep"));
    const third = hardDenyReason("write-covers-sealed", THIRD, "/h/work/deep");
    expect(third).toBe(coversSealed());
    for (const reason of [owner, third]) expect(reason).not.toContain(APPROVAL_DENY_REASON.hard);
  });

  it("CS-5 제3자 세션의 공용 구역 relabel 은 write-covers-sealed 에 닿지 않는다", () => {
    expect(tier("write", H, spec, THIRD)).toEqual({ tier: "hard", rule: "write-covers-sealed" });
  });

  it("PM-06 CS-7 봉인을 품은 조상 쓰기 판정은 그대로 hard write-covers-sealed — 사유만 바뀐다", () => {
    for (const mode of ["write", "delete"] as const) {
      expect(tier(mode, H)).toEqual({ tier: "hard", rule: "write-covers-sealed" });
      expect(tier(mode, "/")).toEqual({ tier: "hard", rule: "write-covers-sealed" });
    }
  });
});

/** T-2065 — 쓰기 금지 폴더(가이드·번들 스킬)를 품은 폴더의 지우기·옮기기 (run 20261215_deny-write-ancestors §5 C1~C10·C14). */
describe("decidePathTier — 쓰기 금지 폴더를 품은 폴더 (T-2065)", () => {
  const APP = `${O}/p/app`;
  const HOLDS = { tier: "hard", rule: "write-covers-carved-out" };
  const holding = (carved: string, writePaths: string[] = [P]) =>
    makeSandboxSpec({ ...spec, writePaths, denyWritePaths: [...spec.denyWritePaths, carved] });
  const persistenceRoots = [`${H}/.local/share/systemd/user`];
  const BYPASS: PathGrantView = { ...view, bypass: { persistenceRoots } };

  it.each(["docs", "skills"])("PM-21 PM-22 C1·C2·C3 %s 를 품은 폴더의 삭제는 승인·bypass 와 무관하게 hard", (name) => {
    for (const s of [holding(`${APP}/${name}`), holding(`${APP}/${name}`, [P, `${O}/p`])]) {
      for (const v of [view, BYPASS]) {
        for (const p of [APP, `${O}/p`]) expect(tier("delete", p, s, v), p).toEqual(HOLDS);
      }
    }
    const third = tier("delete", APP, holding(`${APP}/${name}`), { ...view, outsideAskable: false });
    expect(third.tier).toBe("hard");
  });

  it("PM-07 C4·C5 품은 폴더의 읽기·쓰기와 품지 않은 폴더의 삭제는 그대로다", () => {
    const s = holding(`${APP}/docs`);
    for (const mode of ["read", "write"] as const) expect(tier(mode, APP, s).tier).toBe("ask");
    expect(tier("write", APP, holding(`${APP}/docs`, [P, APP])).tier).toBe("free");
    for (const p of [`${O}/p/app2`, `${APP}/other`]) {
      expect(tier("delete", p, s).tier, p).toBe("ask");
      expect(tier("delete", p, s, BYPASS).tier, p).toBe("free");
      expect(tier("delete", p, holding(`${APP}/docs`, [P, `${O}/p`])).tier, p).toBe("free");
    }
  });

  it("PM-21 C6·C8 집·공유 폴더 안에서도 품은 폴더만 hard, 집 자신은 삭제 보호의 몫으로 남는다", () => {
    const own = `${D}/shared/daily`;
    const v: PathGrantView = { ...view, ownSharedDir: own };
    for (const root of [P, own]) {
      expect(tier("delete", `${root}/pkg`, holding(`${root}/pkg/docs`), v)).toEqual(HOLDS);
      expect(tier("delete", `${root}/plain`, holding(`${root}/pkg/docs`), v).tier).toBe("free");
      expect(tier("write", `${root}/pkg`, holding(`${root}/pkg/docs`), v).tier).toBe("free");
    }
    expect(tier("delete", P).tier).toBe("free");
  });

  it("PM-06 C7 봉인도 함께 품으면 기존 규칙 이름 그대로다", () => {
    expect(tier("delete", H, holding(`${H}/app/docs`))).toEqual({ tier: "hard", rule: "write-covers-sealed" });
    expect(tier("delete", D, holding(`${D}/config`))).toEqual({ tier: "hard", rule: "write-sealed" });
  });

  it("PM-14 C9·C10 bypass 에서 지속성 폴더를 품은 폴더의 삭제는 묻고, 쓰기와 다른 폴더는 그대로 묻지 않는다", () => {
    const s = makeSandboxSpec({ ...spec, denyReadPaths: [D] });
    for (const p of [`${H}/.local/share`, `${H}/.local/share/systemd`]) {
      expect(tier("delete", p, s, BYPASS), p).toEqual({ tier: "ask", rule: "outside" });
      expect(tier("write", p, s, BYPASS), p).toEqual({ tier: "free", rule: "bypass" });
    }
    expect(tier("delete", `${H}/.local/bin`, s, BYPASS)).toEqual({ tier: "free", rule: "bypass" });
  });

  it("PM-21 C14 거부 문장은 안의 고칠 수 없는 항목을 말하고, 자격 증명·내부 데이터라 하지 않는다", () => {
    const reason = APPROVAL_DENY_REASON.coversCarvedOutWrite;
    expect(reason).toMatch(/guide/);
    expect(reason).toMatch(/moved or deleted/);
    expect(reason).not.toMatch(/credential|secret|internal data/i);
  });
});

describe("PM-06 이름을 알 수 없는 경로 (T-2064)", () => {
  const ROOTS = ["/.vol", "/.nofollow", "/.resolve"];
  const MODES = ["read", "write", "delete"] as const;
  const wide = makeSandboxSpec({ writePaths: [P, "/"], denyWritePaths: [], denyReadPaths: [], allowReadPaths: ["/"] });
  const open: PathGrantView = { ...view, home: "/", readGrants: ["/"], tempZones: ["/"], bypass: { persistenceRoots: [] } };

  it("PM-06 MA-30 집·승인·임시 구역·bypass 가 모두 덮어도 파일 도구와 셸에 hard unnamed-path 다", () => {
    for (const root of ROOTS) {
      for (const target of [root, `${root}/1/2`, `${root}/1/2/.ssh/x`]) {
        for (const mode of MODES) {
          for (const opener of ["gateway", "shell"] as const) {
            const got = decidePathTier({ path: target, mode }, wide, { ...open, unnamedRoots: ROOTS }, { opener });
            expect(got, `${opener} ${mode} ${target}`).toEqual({ tier: "hard", rule: "unnamed-path" });
          }
        }
      }
    }
    for (const near of ["/.volume/x", "/o/.vol/1/2"]) {
      expect(decidePathTier({ path: near, mode: "read" }, spec, { ...view, unnamedRoots: ROOTS }).tier).toBe("ask");
    }
  });

  it("MA-31 뿌리 목록이 없거나 비면(macOS 밖) 다른 밖 경로와 같은 판정이다", () => {
    for (const v of [view, { ...view, unnamedRoots: [] }]) {
      for (const mode of MODES) expect(tier(mode, "/.vol/1/2", spec, v)).toEqual(tier(mode, `${O}/x`, spec, v));
    }
  });
});

describe("decidePathTier — 글자 크기만 다른 이름 (T-2344)", () => {
  const MODES = ["read", "write", "delete"] as const;
  const GUIDE = "/opt/app/docs";
  const ZONE = "/zone";
  const CACHE = `${ZONE}/marker_db`;
  const refusing = makeSandboxSpec({
    writePaths: [P, ZONE],
    denyWritePaths: [`${P}/memory.md`, GUIDE, CACHE],
    denyReadPaths: [D, `${H}/.ssh`],
    allowReadPaths: [P, `${D}/shared/skills`],
  });
  const foldedPaths = [...refusing.denyWritePaths, ...refusing.denyReadPaths].map(foldedPath);
  const situations: readonly { name: string; s: SandboxSpec; v: PathGrantView }[] = [
    { name: "기본", s: refusing, v: view },
    { name: "부모 폴더 쓰기 승인", s: { ...refusing, writePaths: [P, ZONE, "/opt/app"] }, v: view },
    { name: "임시 구역", s: refusing, v: { ...view, tempZones: [ZONE] } },
    { name: "bypass", s: refusing, v: { ...view, bypass: { persistenceRoots: [] } } },
  ];
  /** 경로의 마지막 `levels` 마디를 대문자로 바꾼다. */
  const respell = (target: string, levels = 1): string => {
    const parts = target.split("/");
    return parts.map((part, i) => (i >= parts.length - levels ? part.toUpperCase() : part)).join("/");
  };

  it("PM-06 T-1 봉인 폴더와 그 아래는 목록 철자와 같은 규칙으로 거부된다", () => {
    for (const { name, s, v } of situations) {
      for (const [target, other] of [[`${H}/.ssh`, `${H}/.SSH`], [`${H}/.ssh/key`, `${H}/.SSH/key`]] as const) {
        for (const mode of MODES) {
          const expected = tier(mode, target, s, v);
          expect(expected.tier).toBe("hard");
          expect(tier(mode, other, s, { ...v, foldedPaths }), `${name} ${mode} ${other}`).toEqual(expected);
        }
      }
    }
  });

  it("T-2 쓰기 거부 파일은 승인·임시 구역·bypass 에서도 목록 철자와 같은 규칙으로 거부된다", () => {
    for (const { name, s, v } of situations) {
      for (const target of [`${P}/memory.md`, CACHE, GUIDE, `${GUIDE}/a.md`]) {
        const other = target.replace(/(memory|marker|docs)/, (word) => word.toUpperCase());
        for (const mode of ["write", "delete"] as const) {
          const expected = tier(mode, target, s, v);
          expect(expected.tier).toBe("hard");
          expect(tier(mode, other, s, { ...v, foldedPaths }), `${name} ${mode} ${other}`).toEqual(expected);
        }
      }
    }
  });

  it("PM-21 PM-22 T-3 거부 폴더를 품은 폴더는 지우지 못한다", () => {
    for (const { name, s, v } of situations) {
      const got = tier("delete", respell("/opt/app"), s, { ...v, foldedPaths });
      expect(got, name).toEqual({ tier: "hard", rule: "write-covers-carved-out" });
    }
  });

  it("T-4 옆 이름과 목록 밖 경로의 판정은 그대로다", () => {
    for (const { name, s, v } of situations) {
      for (const target of [`${P}/MEMORY.md2`, `${ZONE}/MARKER_DB-1`, `${ZONE}/MARKER_DB.txt`, "/opt/app/DOCS2", `${O}/File.TXT`, `${P}/Work/A.txt`]) {
        for (const mode of MODES) {
          expect(tier(mode, target, s, { ...v, foldedPaths }), `${name} ${mode} ${target}`).toEqual(tier(mode, target, s, v));
        }
      }
    }
  });

  it("T-5 목록이 없거나 비면 이름을 적힌 그대로 비교한다", () => {
    for (const mode of MODES) {
      expect(tier(mode, `${P}/MEMORY.md`, refusing, { ...view, foldedPaths: [] })).toEqual(tier(mode, `${P}/MEMORY.md`, refusing));
    }
    expect(tier("write", `${P}/MEMORY.md`, refusing).tier).toBe("free");
  });

  it("PM-06 T-6 어떤 접근도 목록을 주기 전보다 느슨해지지 않는다", () => {
    const strictness = { free: 0, ask: 1, hard: 2 } as const;
    const thirdParty = { name: "제3자", s: refusing, v: { ...view, outsideAskable: false } };
    const names = [P, Q, D, H, GUIDE, "/opt/app", CACHE, ZONE, `${H}/.ssh`, `${P}/memory.md`, `${D}/shared`, `${D}/shared/skills`, `${D}/shared/skills/x`, `${P}/a.txt`];
    for (const { name, s, v } of [...situations, thirdParty]) {
      for (const base of names) {
        for (const target of [base, respell(base), respell(base, 2), base.toUpperCase()]) {
          for (const mode of MODES) {
            const before = tier(mode, target, s, v);
            const after = tier(mode, target, s, { ...v, foldedPaths });
            expect(strictness[after.tier], `${name} ${mode} ${target}`).toBeGreaterThanOrEqual(strictness[before.tier]);
          }
        }
      }
    }
  });

  it("T-7 이름을 알 수 없는 경로는 여전히 unnamed-path 다", () => {
    for (const mode of MODES) {
      expect(tier(mode, "/.vol/1/2", refusing, { ...view, unnamedRoots: ["/.vol"], foldedPaths })).toEqual({ tier: "hard", rule: "unnamed-path" });
    }
  });

  it("PM-06 T-12 다른 철자까지 덮는 승인도 봉인과 쓰기 거부를 열지 못한다", () => {
    const strictness = { free: 0, ask: 1, hard: 2 } as const;
    const names = [D, `${H}/.ssh`, `${H}/.ssh/key`, GUIDE, `${GUIDE}/a.md`, "/opt/app", CACHE, ZONE, `${P}/memory.md`, `${P}/a.txt`, `${O}/x`];
    const everything = ["/opt/app", H, ZONE, O].map(approvedPathKey);
    const folded = { roots: [`${H}/.zshrc`, `${O}/x`].map(foldPathName), segments: true };
    for (const { name, s, v } of situations) {
      for (const base of names) {
        for (const target of [base, respell(base), base.toUpperCase()]) {
          for (const mode of MODES) {
            const label = `${name} ${mode} ${target}`;
            const before = tier(mode, target, s, { ...v, foldedPaths });
            const bypass = v.bypass === null ? null : { ...v.bypass, folded };
            const persistence = tier(mode, target, s, { ...v, foldedPaths, bypass });
            expect(strictness[persistence.tier], label).toBeGreaterThanOrEqual(strictness[before.tier]);
            const granted = tier(mode, target, s, { ...v, foldedPaths, bypass, foldedGrants: { write: everything, read: everything } });
            if (before.tier === "hard") expect(granted, label).toEqual(before);
          }
        }
      }
    }
  });
});

describe("decidePathTier — 지속성 경로와 승인의 다른 철자 (T-2347)", () => {
  const MODES = ["read", "write", "delete"] as const;
  const MARK = `${H}/.zshrc`;
  const AGENTS = `${H}/Library/LaunchAgents`;
  const roots = [MARK, AGENTS];
  const open = makeSandboxSpec({ ...spec, denyReadPaths: [D] });
  const folded = { roots: roots.map(foldPathName), segments: true };
  const bypassed: PathGrantView = { ...view, bypass: { persistenceRoots: roots, folded } };
  const upper = (target: string): string => path.join(path.dirname(target), path.basename(target).toUpperCase());
  const granted = (paths: readonly string[], mode: "read" | "write", v: PathGrantView): [SandboxSpec, PathGrantView] => {
    const keys = paths.map(approvedPathKey);
    return mode === "write"
      ? [{ ...open, writePaths: [...open.writePaths, ...paths] }, { ...v, foldedGrants: { write: keys, read: [] } }]
      : [open, { ...v, readGrants: paths, foldedGrants: { write: [], read: keys } }];
  };

  it("T-8 새 칸이 없으면 이름을 적힌 그대로 비교한다", () => {
    const plain: PathGrantView = { ...view, bypass: { persistenceRoots: roots } };
    expect(tier("write", MARK, open, plain).tier).toBe("ask");
    expect(tier("write", upper(MARK), open, plain).tier).toBe("free");
    const s = { ...open, writePaths: [...open.writePaths, `${O}/a`] };
    for (const mode of MODES) {
      expect(tier(mode, `${O}/a`, s).tier).toBe("free");
      expect(tier(mode, `${O}/A`, s).tier).toBe("ask");
    }
  });

  it("PM-14 T-9 bypass 에서 다른 철자의 판정은 목록 철자와 같다", () => {
    for (const target of [MARK, AGENTS, `${AGENTS}/m.plist`, `${H}/Library`, `${O}/.git/hooks`, `${O}/.git/config`, `${O}/.envrc`]) {
      for (const mode of MODES) {
        expect(tier(mode, upper(target), open, bypassed), `${mode} ${target}`).toEqual(tier(mode, target, open, bypassed));
      }
      expect(tier("delete", upper(target), open, bypassed), target).toEqual({ tier: "ask", rule: "outside" });
    }
    for (const mode of MODES) expect(tier(mode, `${O}/File.TXT`, open, bypassed)).toEqual({ tier: "free", rule: "bypass" });
  });

  it("PM-07 T-10 승인한 파일과 폴더 아래는 다른 철자로도 묻지 않는다", () => {
    for (const v of [view, bypassed]) {
      const [s, withGrant] = granted([MARK, `${O}/a`], "write", v);
      for (const target of [upper(MARK), `${O}/A`, `${O}/A/b.txt`]) {
        for (const mode of MODES) expect(tier(mode, target, s, withGrant), `${mode} ${target}`).toEqual({ tier: "free", rule: "grant" });
      }
      const exact = `${H}/.z\u017Fhrc`;
      const [own, ownView] = granted([exact], "write", v);
      expect(tier("write", exact, own, ownView).tier).toBe("free");
    }
  });

  it("PM-09 T-11 승인은 다른 파일·옆 이름·부모·더 넓은 접근으로 번지지 않는다", () => {
    const [s, v] = granted([MARK, `${O}/file`], "write", view);
    for (const target of [`${H}/.z\u017Fhrc`, `${O}/f\u0131le`, `${O}/FILE2`, `${O}/FILE.txt`, O]) {
      for (const mode of MODES) expect(tier(mode, target, s, v).tier, `${mode} ${target}`).toBe("ask");
    }
    const [reading, readView] = granted([MARK], "read", bypassed);
    expect(tier("read", upper(MARK), reading, readView).tier).toBe("free");
    for (const mode of ["write", "delete"] as const) expect(tier(mode, upper(MARK), reading, readView).tier).toBe("ask");
    const [wide, wideView] = granted([MARK], "write", bypassed);
    expect(tier("write", `${H}/.z\u017Fhrc`, wide, wideView).tier).toBe("ask");
  });

  it("PM-11 T-13 밖을 묻지 않는 실행에서 읽기 승인은 다른 철자로도 읽기만 연다", () => {
    const [s, v] = granted([`${O}/a`], "read", { ...view, outsideAskable: false, tempZones: ["/zone"] });
    expect(tier("read", `${O}/A`, s, v).tier).toBe("free");
    for (const mode of ["write", "delete"] as const) expect(tier(mode, `${O}/A`, s, v)).toEqual({ tier: "hard", rule: "third-party-outside" });
    const without: PathGrantView = { ...v, foldedGrants: { write: [], read: [] } };
    for (const target of [`${P}/A.txt`, "/zone/X", "/ZONE/x"]) {
      for (const mode of MODES) expect(tier(mode, target, s, v), `${mode} ${target}`).toEqual(tier(mode, target, s, without));
    }
  });
});
