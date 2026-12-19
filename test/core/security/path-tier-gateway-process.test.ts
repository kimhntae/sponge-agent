/**
 * 파일 도구가 여는 Gateway 프로세스 경로는 봉인한다 — run 20261103_t319-proc-seal §5 T1~T10 (T-319).
 *
 * 파일 도구는 Gateway 프로세스 안에서 경로를 연다. `/proc/self/environ` 은 API 키가 든 Gateway 환경 변수,
 * `/dev/fd/N`·`/dev/std*` 는 Gateway 자신의 fd 다. `decidePathTier` 는 opener 가 gateway(기본값)면 이 경로들을
 * 모든 모드에서 다른 규칙보다 먼저 hard `gateway-process-path` 로 거부한다. bash 게이트는 `opener: "shell"` 을 넘긴다.
 */
import { describe, expect, it } from "vitest";
import { decidePathTier, hardDenyReason } from "../../../src/core/security/path-tier.js";
import type { PathGrantView } from "../../../src/contracts/security/path-tier.js";
import { APPROVAL_DENY_REASON } from "../../../src/contracts/security/approval.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";

const H = "/h";
const D = "/h/.sponge";
const P = "/h/.sponge/projects/daily";
const MODES = ["read", "write", "delete"] as const;
const SEALED = { tier: "hard", rule: "gateway-process-path" } as const;

const spec = makeSandboxSpec({
  writePaths: [P],
  denyReadPaths: [D, `${H}/.ssh`],
  allowReadPaths: [P],
});
const view: PathGrantView = {
  home: P,
  ownSharedDir: null,
  sharedZone: { dir: `${D}/shared`, userSkillsDir: `${D}/shared/skills` },
  readGrants: [],
  degraded: false,
  outsideAskable: true,
  bypass: null,
  tempZones: ["/private/tmp"],
};

describe("decidePathTier — Gateway 프로세스 경로 봉인 (T-319)", () => {
  it("T1 opener 를 생략하면 /proc/self/environ 은 모든 모드에서 hard gateway-process-path", () => {
    for (const mode of MODES) {
      expect(decidePathTier({ path: "/proc/self/environ", mode }, spec, view), mode).toEqual(SEALED);
    }
  });

  it("T1b 파일 도구의 깊은 링크 hop /proc/self/fd/2 도 봉인 (T-343 — 예전 반환 /proc/<pid>/fd/2 대신)", () => {
    for (const mode of MODES) {
      expect(decidePathTier({ path: "/proc/self/fd/2", mode }, spec, view), mode).toEqual(SEALED);
    }
  });

  it("T2 opener gateway 명시 — /dev/fd/3 · /dev/stderr 도 같은 규칙", () => {
    for (const p of ["/dev/fd/3", "/dev/stderr"]) {
      for (const mode of MODES) {
        expect(decidePathTier({ path: p, mode }, spec, view, { opener: "gateway" }), `${p} ${mode}`).toEqual(SEALED);
      }
    }
  });

  it("T3 판정 경로가 평범해도 모델이 쓴 모양이 /dev/stderr 면 걸린다", () => {
    for (const mode of MODES) {
      expect(decidePathTier({ path: "/private/tmp/x", mode, asWritten: "/dev/stderr" }, spec, view), mode).toEqual(SEALED);
    }
  });

  it("T4 모델이 쓴 모양이 평범해도 실경로가 /proc 면 걸린다", () => {
    for (const mode of MODES) {
      expect(decidePathTier({ path: "/proc/123/environ", mode, asWritten: "/tmp/x" }, spec, view), mode).toEqual(SEALED);
    }
  });

  it("T5 그 경로를 덮는 grant(/proc · / 포함)가 있어도 hard", () => {
    const granted = makeSandboxSpec({ ...spec, writePaths: [P, "/proc", "/dev", "/"] });
    const grantView: PathGrantView = { ...view, readGrants: ["/", "/proc", "/dev/fd"] };
    for (const p of ["/proc/self/environ", "/dev/fd/1", "/dev/stdout"]) {
      for (const mode of MODES) expect(decidePathTier({ path: p, mode }, granted, grantView), `${p} ${mode}`).toEqual(SEALED);
    }
  });

  it("T6 bypass 세션에서도 hard", () => {
    const bypassView: PathGrantView = { ...view, bypass: { persistenceRoots: [] } };
    for (const mode of MODES) {
      expect(decidePathTier({ path: "/proc/self/environ", mode }, spec, bypassView), mode).toEqual(SEALED);
    }
  });

  it("T7 집이 / 를 덮어도 집 안 규칙보다 먼저 hard", () => {
    const rootHome: PathGrantView = { ...view, home: "/" };
    for (const mode of MODES) {
      expect(decidePathTier({ path: "/proc/self/environ", mode }, spec, rootHome), mode).toEqual(SEALED);
      expect(decidePathTier({ path: "/tmp-ok/a", mode }, spec, rootHome).tier, mode).toBe("free");
    }
  });

  it("T8 opener shell 이면 gateway-process-path 가 아니다 — /proc 읽기는 지금처럼 ask", () => {
    for (const p of ["/proc/self/status", "/dev/fd/0", "/dev/stderr"]) {
      for (const mode of MODES) {
        const decision = decidePathTier({ path: p, mode }, spec, view, { opener: "shell" });
        expect(decision.rule, `${p} ${mode}`).not.toBe("gateway-process-path");
      }
    }
    expect(decidePathTier({ path: "/proc/self/status", mode: "read" }, spec, view, { opener: "shell" }).tier).toBe("ask");
  });

  it("T9 거부 사유는 gatewayProcessPath 문구이고 bash 로 돌아가라는 안내가 없다", () => {
    expect(APPROVAL_DENY_REASON.gatewayProcessPath).toBe(MODEL_COPY.deny.approval.gatewayProcessPath);
    const third: PathGrantView = { ...view, outsideAskable: false };
    expect(hardDenyReason("gateway-process-path", third)).toBe(APPROVAL_DENY_REASON.gatewayProcessPath);
    expect(hardDenyReason("gateway-process-path", view, "/proc/self/environ")).toContain(APPROVAL_DENY_REASON.gatewayProcessPath);
    expect(APPROVAL_DENY_REASON.gatewayProcessPath).not.toMatch(/bash|shell/i);
  });

  it("T10 일반 경로는 opener 와 무관하게 같은 판정", () => {
    const samples = [`${P}/a.txt`, "/private/tmp/x", "/o/x", `${D}/sessions.json`, `${H}/.ssh/id_rsa`, "/dev/null", "/procx/a"];
    for (const p of samples) {
      for (const mode of MODES) {
        const omitted = decidePathTier({ path: p, mode }, spec, view);
        expect(decidePathTier({ path: p, mode }, spec, view, { opener: "gateway" }), `${p} ${mode}`).toEqual(omitted);
        expect(decidePathTier({ path: p, mode }, spec, view, { opener: "shell" }), `${p} ${mode}`).toEqual(omitted);
        expect(omitted.rule).not.toBe("gateway-process-path");
      }
    }
  });
});
