/**
 * 승인 창의 "폴더 전체" 후보 — 순수 함수 pickApprovalFolder (명세 PM-09·PM-07, run 20261016_approval-folder-scope §5 F-1~F-16).
 *
 * 표기: H = 사용자 홈, P = 프로젝트 집, O = 밖의 일반 폴더. isDirectory 는 준비한 집합만 참을 돌려주는 가짜다.
 */
import { describe, it, expect, vi } from "vitest";
import {
  BACKEND_APPROVAL_LIMITS,
  offerApprovalFolder,
  pickApprovalFolder,
  singlePathGrantableOn,
  type ApprovalFolderEnv,
} from "../../../src/core/security/approval-folder.js";
import type { PathGrantView } from "../../../src/contracts/security/path-tier.js";
import type { ApprovalAccess } from "../../../src/contracts/security/approval.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";

const H = "/u/me";
const D = "/u/me/.sponge";
const P = `${D}/projects/daily`;
const O = "/u/me/work/out";

const spec = makeSandboxSpec({
  writePaths: [P],
  denyWritePaths: [`${P}/project.json`],
  denyReadPaths: [D, `${H}/.ssh`],
  allowReadPaths: [P],
});
const view: PathGrantView = { home: P, ownSharedDir: null, sharedZone: { dir: `${D}/shared`, userSkillsDir: `${D}/shared/skills` }, readGrants: [], degraded: false, outsideAskable: true, bypass: null, tempZones: [] };

const DIRS = new Set([O, "/u/me/work/other", "/u/me/work", H, "/u", "/", P, `${D}/projects`, D]);
const env = (over: Partial<ApprovalFolderEnv> = {}): ApprovalFolderEnv => ({
  spec,
  view,
  homeDir: H,
  isDirectory: (target) => DIRS.has(target),
  ...over,
});
const acc = (mode: ApprovalAccess["mode"], p: string): ApprovalAccess => ({ mode, path: p });

describe("pickApprovalFolder — 있음", () => {
  it("PM-09 F-1 쓰기 요청은 바로 위 폴더를 쓰기로 제안한다", () => {
    expect(pickApprovalFolder([acc("write", `${O}/w1.txt`)], env())).toEqual({ folder: O, mode: "write" });
  });

  it("PM-09 F-2 읽기 요청은 읽기로 제안한다", () => {
    expect(pickApprovalFolder([acc("read", `${O}/a.txt`)], env())).toEqual({ folder: O, mode: "read" });
  });

  it("PM-09 F-6 같은 부모에 읽기·쓰기가 섞이면 가장 센 모드로 제안한다", () => {
    expect(pickApprovalFolder([acc("read", `${O}/a.txt`), acc("write", `${O}/b.txt`)], env())).toEqual({ folder: O, mode: "write" });
  });

  it("PM-09 F-12 읽기는 봉인을 품은 폴더도 후보다 — 봉인 경로 읽기는 판정이 따로 막는다", () => {
    const sealedChild = { ...spec, denyReadPaths: [...spec.denyReadPaths, `${O}/.secret`] };
    expect(pickApprovalFolder([acc("read", `${O}/r.txt`)], env({ spec: sealedChild }))).toEqual({ folder: O, mode: "read" });
  });

  it("F-15·F-16 결과는 단일 값이고 같은 입력이면 같다", () => {
    const first = pickApprovalFolder([acc("write", `${O}/w1.txt`)], env());
    expect(Array.isArray(first)).toBe(false);
    expect(pickApprovalFolder([acc("write", `${O}/w1.txt`)], env())).toEqual(first);
  });
});

describe("pickApprovalFolder — 없음 (규칙 ①~⑤)", () => {
  it("F-3 규칙 ① 삭제가 하나라도 있으면 없다", () => {
    expect(pickApprovalFolder([acc("delete", `${O}/a.txt`)], env())).toBeUndefined();
    expect(pickApprovalFolder([acc("write", `${O}/a`), acc("delete", `${O}/b`)], env())).toBeUndefined();
  });

  it("F-4 규칙 ② 디렉터리 자신을 요청하면 없다 — 그 승인이 이미 폴더 전체다", () => {
    expect(pickApprovalFolder([acc("read", O)], env())).toBeUndefined();
  });

  it("F-5 규칙 ② 부모가 갈리면 없다", () => {
    expect(pickApprovalFolder([acc("read", `${O}/a.txt`), acc("read", "/u/me/work/other/b.txt")], env())).toBeUndefined();
  });

  it("F-7 규칙 ③ 없는 폴더면 없다", () => {
    expect(pickApprovalFolder([acc("write", "/u/me/new/x.txt")], env())).toBeUndefined();
  });

  it("F-8 규칙 ④ 홈 직속 파일은 읽기든 쓰기든 없다", () => {
    expect(pickApprovalFolder([acc("read", `${H}/notes.txt`)], env())).toBeUndefined();
    expect(pickApprovalFolder([acc("write", `${H}/notes.txt`)], env())).toBeUndefined();
  });

  it("F-9 규칙 ④ 홈의 상위와 루트는 없다", () => {
    expect(pickApprovalFolder([acc("read", "/u/x.txt")], env())).toBeUndefined();
    expect(pickApprovalFolder([acc("read", "/x.txt")], env())).toBeUndefined();
  });

  it("F-10 규칙 ④ 프로젝트 집 안 경로가 넘어와도 없다", () => {
    expect(pickApprovalFolder([acc("write", `${P}/a.txt`)], env())).toBeUndefined();
  });

  it("F-11 규칙 ⑤ 쓰기 후보가 봉인을 품으면 없다 (write-covers-sealed)", () => {
    const sealedChild = { ...spec, denyReadPaths: [...spec.denyReadPaths, `${O}/.secret`] };
    expect(pickApprovalFolder([acc("write", `${O}/w.txt`)], env({ spec: sealedChild }))).toBeUndefined();
  });

  it("F-13 규칙 ⑤ 부모가 봉인 구역 안이면 없다", () => {
    expect(pickApprovalFolder([acc("read", `${D}/projects/other.txt`)], env())).toBeUndefined();
  });

  it("F-14 규칙 ⑤ 이미 free(그 모드로 폴더 grant 가 있음)이면 없다", () => {
    const granted: PathGrantView = { ...view, readGrants: [O] };
    expect(pickApprovalFolder([acc("read", `${O}/a.txt`)], env({ view: granted }))).toBeUndefined();
  });

  it("규칙 ⑤ 제3자 입력 세션(outsideAskable 아님)에는 없다", () => {
    const sealedOut: PathGrantView = { ...view, outsideAskable: false };
    expect(pickApprovalFolder([acc("write", `${O}/w.txt`)], env({ view: sealedOut }))).toBeUndefined();
  });

  it("접근이 없으면 없다", () => {
    expect(pickApprovalFolder([], env())).toBeUndefined();
  });
});

/**
 * 커널 백엔드가 승인 후 실제로 열 수 없는 제안을 뺀다 — offerApprovalFolder·singlePathGrantableOn (명세 PM-07·PM-05·PM-09, T-1528 §5 A-1~A-12).
 * SPEC_F = spec 에 쓰기 금지 파일 규칙 O/managed.txt 를 더한 것 — pickApprovalFolder 는 O 를 내지만 bubblewrap 이 O 를 재구성한다(wouldRebuild 참).
 */
describe("offerApprovalFolder — 백엔드 한계", () => {
  const SPEC_F = makeSandboxSpec({
    writePaths: [P],
    // A write-protected file: pickApprovalFolder still offers O (a read-sealed one would make O `hard` already).
    denyWritePaths: [`${P}/project.json`, `${O}/managed.txt`],
    denyReadPaths: [D, `${H}/.ssh`],
    allowReadPaths: [P],
  });
  const W = [acc("write", `${O}/x.txt`)];

  it("PM-07 PM-09 A-1 Linux 는 재구성 폴더를 제안하지 않는다", () => {
    expect(pickApprovalFolder(W, env({ spec: SPEC_F }))).toEqual({ folder: O, mode: "write" });
    expect(offerApprovalFolder(W, { ...env({ spec: SPEC_F }), backend: "linux-bwrap" })).toBeUndefined();
  });

  it("PM-09 A-2 Linux 도 재구성 아닌 폴더는 제안한다", () => {
    expect(offerApprovalFolder(W, { ...env(), backend: "linux-bwrap" })).toEqual({ folder: O, mode: "write" });
  });

  it("PM-09 A-3 Seatbelt 는 재구성과 무관하게 pickApprovalFolder 그대로", () => {
    const e = env({ spec: SPEC_F });
    const got = offerApprovalFolder(W, { ...e, backend: "macos-seatbelt" });
    expect(got).toEqual(pickApprovalFolder(W, e));
    expect(got).toEqual({ folder: O, mode: "write" });
  });

  it("A-4 백엔드 없음은 제한 없음", () => {
    expect(offerApprovalFolder(W, env({ spec: SPEC_F }))).toEqual({ folder: O, mode: "write" });
  });

  it("A-4b pickApprovalFolder 가 없으면 백엔드와 무관하게 없다", () => {
    const home = [acc("write", `${H}/a.txt`)];
    expect(offerApprovalFolder(home, { ...env(), backend: "linux-bwrap" })).toBeUndefined();
    expect(offerApprovalFolder(home, { ...env(), backend: "macos-seatbelt" })).toBeUndefined();
    expect(offerApprovalFolder(home, env())).toBeUndefined();
  });
});

describe("singlePathGrantableOn — 백엔드 한계", () => {
  const write = { path: "/o/new.txt", mode: "write" as const };
  const read = { path: "/o/new.txt", mode: "read" as const };

  it("PM-07 PM-05 A-5 Linux bash 의 없는 쓰기 대상은 단일 경로로 승인할 수 없다", () => {
    expect(singlePathGrantableOn("linux-bwrap", () => false)!("bash", write)).toBe(false);
  });

  it("PM-05 A-6 Linux bash 읽기는 대상이 없어도 가능", () => {
    expect(singlePathGrantableOn("linux-bwrap", () => false)!("bash", read)).toBe(true);
  });

  it("PM-07 A-7 Linux bash 의 있는 대상은 가능", () => {
    expect(singlePathGrantableOn("linux-bwrap", () => true)!("bash", write)).toBe(true);
  });

  it("PM-05 A-8 Linux 파일 도구는 대상이 없어도 가능", () => {
    expect(singlePathGrantableOn("linux-bwrap", () => false)!("path", write)).toBe(true);
  });

  it("A-8b pathExists 는 요청 경로로 불린다", () => {
    const exists = vi.fn(() => false);
    singlePathGrantableOn("linux-bwrap", exists)!("bash", write);
    expect(exists).toHaveBeenCalledWith("/o/new.txt");
  });

  it("PM-05 A-9 Seatbelt 는 단일 경로 판정을 두지 않는다", () => {
    expect(singlePathGrantableOn("macos-seatbelt", () => false)).toBeUndefined();
  });

  it("A-10 pathExists 가 없으면 두지 않는다", () => {
    expect(singlePathGrantableOn("linux-bwrap", undefined)).toBeUndefined();
  });

  it("A-11 백엔드가 없으면 두지 않는다", () => {
    expect(singlePathGrantableOn(undefined, () => false)).toBeUndefined();
  });

  it("A-12 백엔드 한계 표", () => {
    expect(BACKEND_APPROVAL_LIMITS).toEqual({
      "linux-bwrap": { rebuildsFileRuleFolders: true, mountsOnlyExisting: true },
      "macos-seatbelt": { rebuildsFileRuleFolders: false, mountsOnlyExisting: false },
    });
  });
});
