import { describe, expect, it } from "vitest";
import * as idlePolicy from "../../../src/core/gateway/idle-policy.js";
import { keepAliveReasons, type KeepAliveInput } from "../../../src/core/gateway/idle-policy.js";
import { CHANNELS_KEEP_ALIVE_REASON, parseGatewayStatus } from "../../../src/contracts/gateway/payloads.js";

const none: KeepAliveInput = {
  serviceManaged: false,
  channelsActive: false,
  userCronJobs: 0,
  activeRuns: 0,
  systemJobsInFlight: 0,
};

describe("keepAliveReasons — 상주 사유 (D2)", () => {
  it("V-06 아무 사유도 없으면 빈 배열이고 종료를 허용한다", () => {
    expect(keepAliveReasons(none)).toEqual([]);
  });

  it("V-08 입력 격자 32조합 — 켜진 입력이 전부 나열된다(빈 배열이면 종료)", () => {
    let combos = 0;
    for (const serviceManaged of [false, true]) {
      for (const channelsActive of [false, true]) {
        for (const userCronJobs of [0, 2]) {
          for (const activeRuns of [0, 3]) {
            for (const systemJobsInFlight of [0, 1]) {
              combos += 1;
              const input = { serviceManaged, channelsActive, userCronJobs, activeRuns, systemJobsInFlight };
              const reasons = keepAliveReasons(input);
              const expected = [
                ...(serviceManaged ? [{ kind: "service" }] : []),
                ...(channelsActive ? [{ kind: "telegram" }] : []),
                ...(userCronJobs > 0 ? [{ kind: "cron", jobs: userCronJobs }] : []),
                ...(activeRuns > 0 ? [{ kind: "run", runs: activeRuns }] : []),
                ...(systemJobsInFlight > 0 ? [{ kind: "maintenance", jobs: systemJobsInFlight }] : []),
              ];
              expect(reasons, JSON.stringify(input)).toEqual(expected);
              expect(new Set(reasons.map((r) => r.kind)).size).toBe(reasons.length);
              // W1: 사용자 예약이 있으면 다른 입력이 무엇이든 남는다.
              if (userCronJobs > 0) expect(reasons.length).toBeGreaterThan(0);
            }
          }
        }
      }
    }
    expect(combos).toBe(32);
  });

  it("V-10 idleShutdown·validateIdleShutdown은 더 이상 없고, 등록된 유지보수 잡 수는 입력이 아니다", () => {
    expect(Object.keys(idlePolicy).sort()).toEqual(["keepAliveReasons"]);
    // @ts-expect-error — 등록된 유지보수 잡 수는 판정 입력이 아니다(진행 중인 증류만 센다).
    keepAliveReasons({ ...none, maintenanceJobs: 3 });
    // @ts-expect-error — 폐기된 설정은 판정에 들어가지 않는다.
    keepAliveReasons({ ...none, idleShutdown: "never" });
  });
});

describe("원격 채널 상주 사유 — 와이어 값 불변", () => {
  it("채널이 돌면 사유는 { kind: \"telegram\" } 이고 status 페이로드 스키마를 통과한다", () => {
    const reasons = keepAliveReasons({ ...none, channelsActive: true });
    expect(JSON.stringify(reasons)).toBe('[{"kind":"telegram"}]');
    expect(CHANNELS_KEEP_ALIVE_REASON).toEqual({ kind: "telegram" });
    expect(parseGatewayStatus({ ok: true, uptime: 1, activeSessions: 0, pid: 1, keepAlive: reasons })?.keepAlive).toEqual(
      reasons,
    );
  });

  it("사유 객체는 상수의 복사본이라 고쳐도 상수가 바뀌지 않는다", () => {
    const [reason] = keepAliveReasons({ ...none, channelsActive: true });
    expect(reason).not.toBe(CHANNELS_KEEP_ALIVE_REASON);
  });
});
