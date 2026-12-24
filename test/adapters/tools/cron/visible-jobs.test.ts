import { describe, expect, it, vi } from "vitest";
import { deleteVerdict, findVisibleJob, listVisibleJobs } from "../../../../src/adapters/tools/cron/visible-jobs.js";
import type { CronRegistrar, CronRegistrationEntry } from "../../../../src/contracts/cron/registrar.js";
import type { SessionTrust } from "../../../../src/contracts/projects/context.js";

const E = { prompt: "x", schedule: { kind: "cron", expr: "0 9 * * *" } } as const satisfies Partial<CronRegistrationEntry>;

// 프로젝트 P 의 세션 A(호출)·B, 프로젝트 Q 의 세션 C — 잡 a1·b1·c1.
const A = "project:p:tg:5";
const B = "project:p:cli:main";
const C = "project:q:cli:main";
const JOBS: CronRegistrationEntry[] = [
  { ...E, id: "a1", name: "알림 A", sessionKey: A },
  { ...E, id: "b1", name: "브리핑 B", sessionKey: B },
  { ...E, id: "c1", name: "다른 프로젝트", sessionKey: C },
];

function fakeRegistrar(jobs: CronRegistrationEntry[] = JOBS) {
  const removeJob = vi.fn<CronRegistrar["removeJob"]>(() => ({ ok: true }));
  const registrar: CronRegistrar = {
    addJob: () => ({ ok: true }) as const,
    updateJob: () => ({ ok: false, reason: "not-found" }) as const,
    holdOneShot: () => () => {},
    removeJob,
    listJobs: (sessionKey?: string) =>
      sessionKey === undefined ? [...jobs] : jobs.filter((j) => j.sessionKey === sessionKey),
  };
  return { registrar, removeJob };
}

const LIVE_OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const DEFERRED: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };

const ids = (jobs: readonly CronRegistrationEntry[]) => jobs.map((j) => j.id).sort();

describe("listVisibleJobs", () => {
  it("T-146 V1 신뢰 주입이 없으면 자기 세션 잡만 (fail-closed)", () => {
    const { registrar } = fakeRegistrar();
    const out = listVisibleJobs({ registrar, getSessionKey: () => A });
    expect(out.scope).toBe("session");
    expect(ids(out.jobs)).toEqual(["a1"]);
  });

  it("T-146 V2 live-owner 면 같은 프로젝트 잡 전부 — 다른 프로젝트 잡은 없다", () => {
    const { registrar } = fakeRegistrar();
    const out = listVisibleJobs({ registrar, getSessionKey: () => A, getTrust: () => LIVE_OWNER });
    expect(out.scope).toBe("project");
    expect(ids(out.jobs)).toEqual(["a1", "b1"]);
  });

  it.each([
    ["deferred-owner", DEFERRED],
    ["third-party", THIRD],
  ])("T-146 V3 %s 면 자기 세션 잡만", (_label, trust) => {
    const { registrar } = fakeRegistrar();
    const out = listVisibleJobs({ registrar, getSessionKey: () => A, getTrust: () => trust });
    expect(out.scope).toBe("session");
    expect(ids(out.jobs)).toEqual(["a1"]);
  });

  it("T-146 V4 신뢰는 호출할 때마다 다시 읽는다", () => {
    const { registrar } = fakeRegistrar();
    const getTrust = vi.fn<() => SessionTrust>().mockReturnValueOnce(THIRD).mockReturnValueOnce(LIVE_OWNER);
    const deps = { registrar, getSessionKey: () => A, getTrust };
    expect(listVisibleJobs(deps).scope).toBe("session");
    expect(listVisibleJobs(deps).scope).toBe("project");
  });

  it("T-146 V5 호출 세션에 잡이 없어도 같은 프로젝트의 다른 세션 잡은 보인다", () => {
    const { registrar } = fakeRegistrar(JOBS.filter((j) => j.id !== "a1"));
    const out = listVisibleJobs({ registrar, getSessionKey: () => A, getTrust: () => LIVE_OWNER });
    expect(ids(out.jobs)).toEqual(["b1"]);
  });

  it("T-146 V6 잡이 하나도 없으면 빈 프로젝트 범위", () => {
    const { registrar } = fakeRegistrar([]);
    const out = listVisibleJobs({ registrar, getSessionKey: () => A, getTrust: () => LIVE_OWNER });
    expect(out).toMatchObject({ scope: "project", jobs: [] });
  });
});

describe("T-307 findVisibleJob · deleteVerdict — 목록·상세·삭제가 같이 쓰는 판정", () => {
  it("T-307 V7 live-owner 는 같은 프로젝트 다른 세션 잡을 찾는다", () => {
    const { registrar } = fakeRegistrar();
    const visible = listVisibleJobs({ registrar, getSessionKey: () => A, getTrust: () => LIVE_OWNER });
    expect(findVisibleJob(visible, "b1")?.id).toBe("b1");
  });

  it("T-307 V8 좁은 범위(비소유자·신뢰 미주입)에서 다른 세션 잡은 undefined", () => {
    const { registrar } = fakeRegistrar();
    for (const deps of [
      { registrar, getSessionKey: () => A, getTrust: () => THIRD },
      { registrar, getSessionKey: () => A },
    ]) {
      expect(findVisibleJob(listVisibleJobs(deps), "b1")).toBeUndefined();
    }
  });

  it("T-307 V9 live-owner 라도 다른 프로젝트 잡·없는 id 는 undefined", () => {
    const { registrar } = fakeRegistrar();
    const visible = listVisibleJobs({ registrar, getSessionKey: () => A, getTrust: () => LIVE_OWNER });
    expect(findVisibleJob(visible, "c1")).toBeUndefined();
    expect(findVisibleJob(visible, "zz")).toBeUndefined();
  });

  it("T-307 V10 설정 파일 잡은 deletable:false · reason:config", () => {
    expect(deleteVerdict({ ...JOBS[0]!, fromConfig: true })).toEqual({ deletable: false, reason: "config" });
  });

  it("T-307 V11 일반 잡은 deletable:true 이고 reason 키가 없다", () => {
    expect(deleteVerdict(JOBS[0]!)).toEqual({ deletable: true });
  });
});
