import { describe, it, expect } from "vitest";
import {
  classifyGatewayPresence,
  type GatewayObservation,
  type GatewayPresence,
  type PidFileObservation,
  type ResponseObservation,
} from "../../../src/core/gateway/presence.js";

const P = 4101;
const R = 4202;

const alive: PidFileObservation = { state: "alive", pid: P };
const dead: PidFileObservation = { state: "dead", pid: P };
const absent: PidFileObservation = { state: "absent" };
const ok = (pid: number): ResponseObservation => ({ kind: "ok", pid });
// T-131 D3: 해석 불가 응답·프로토콜 거절은 "다른 빌드"(incompatible) 하나로 본다.
const otherBuild: ResponseObservation = { kind: "incompatible" };
const none: ResponseObservation = { kind: "none" };
const ACTIVITY = { activeRuns: 0, clients: 0 };
const otherBuildAt = (pid: number): ResponseObservation => ({ kind: "incompatible", pid, activity: ACTIVITY });

const judge = (pidFile: PidFileObservation, response: ResponseObservation, portOpen: boolean): GatewayPresence =>
  classifyGatewayPresence({ pidFile, response, portOpen });

const BOTH_PORTS = [true, false];

describe("classifyGatewayPresence — 세 관측에서 상태 하나 (D1)", () => {
  it.each(BOTH_PORTS)("T-01 pid 생존 · 같은 pid가 응답 → running (포트 열림=%s)", (portOpen) => {
    expect(judge(alive, ok(P), portOpen)).toEqual({ state: "running", pid: P });
  });

  it.each(BOTH_PORTS)("T-02 pid 생존 · 다른 pid가 응답 → foreign — 응답하는 쪽이 사실이다 (포트 열림=%s)", (portOpen) => {
    expect(judge(alive, ok(R), portOpen)).toEqual({ state: "foreign", pid: R });
  });

  it.each(BOTH_PORTS)("T-03 pid 생존 · 해석 불가 응답 → incompatible, pid는 파일의 것 (포트 열림=%s)", (portOpen) => {
    expect(judge(alive, otherBuild, portOpen)).toEqual({ state: "incompatible", pid: P });
  });

  it.each(BOTH_PORTS)("T-04 pid 생존 · 응답 없음 → unresponsive — 포트가 닫혀 있어도 off가 아니다 (포트 열림=%s)", (portOpen) => {
    expect(judge(alive, none, portOpen)).toEqual({ state: "unresponsive", pid: P });
  });

  it.each(BOTH_PORTS)("T-05 pid 파일 없음 · 응답 있음 → foreign (포트 열림=%s)", (portOpen) => {
    expect(judge(absent, ok(R), portOpen)).toEqual({ state: "foreign", pid: R });
  });

  it.each(BOTH_PORTS)("T-06 pid 파일 없음 · 해석 불가 응답 → pid 없는 incompatible (포트 열림=%s)", (portOpen) => {
    expect(judge(absent, otherBuild, portOpen)).toEqual({ state: "incompatible" });
  });

  it("T-07 아무도 답하지 않는데 포트만 열림 → port-taken", () => {
    expect(judge(absent, none, true)).toEqual({ state: "port-taken" });
  });

  it("T-08 셋 다 없음 → off", () => {
    expect(judge(absent, none, false)).toEqual({ state: "off" });
  });

  it.each(BOTH_PORTS)("T-09 죽은 pid 파일 · 다른 pid가 응답 → foreign (포트 열림=%s)", (portOpen) => {
    expect(judge(dead, ok(R), portOpen)).toEqual({ state: "foreign", pid: R });
  });

  it.each(BOTH_PORTS)("T-10 D11-6 죽었다는 pid가 응답 → running — 응답이 생존의 증거다 (포트 열림=%s)", (portOpen) => {
    expect(judge(dead, ok(P), portOpen)).toEqual({ state: "running", pid: P });
  });

  it.each(BOTH_PORTS)("T-11 죽은 pid 파일 · 해석 불가 응답 → pid 없는 incompatible (포트 열림=%s)", (portOpen) => {
    expect(judge(dead, otherBuild, portOpen)).toEqual({ state: "incompatible" });
  });

  it("T-12 죽은 pid 파일 · 응답 없음 → 없는 것과 같다 (열림 port-taken / 닫힘 off)", () => {
    expect(judge(dead, none, true)).toEqual({ state: "port-taken" });
    expect(judge(dead, none, false)).toEqual({ state: "off" });
  });

  it.each([
    ["응답 없음·열림", none, true, { state: "port-taken" }],
    ["응답 없음·닫힘", none, false, { state: "off" }],
    ["응답 있음·열림", ok(R), true, { state: "foreign", pid: R }],
    ["응답 있음·닫힘", ok(R), false, { state: "foreign", pid: R }],
  ] as Array<[string, ResponseObservation, boolean, GatewayPresence]>)(
    "T-13 파손된 pid 파일(pid를 모르는 dead)은 없는 것과 같다 — %s",
    (_name, response, portOpen, expected) => {
      expect(judge({ state: "dead" }, response, portOpen)).toEqual(expected);
    },
  );

  const FILES: Array<[string, PidFileObservation]> = [["없음", absent], ["죽음", dead], ["생존", alive]];
  // T-1734: a `status` naming another build identity carries the responder's pid (`otherBuildAt`).
  const RESPONSES: Array<[string, ResponseObservation]> = [
    ["ok=", ok(P)],
    ["ok≠", ok(R)],
    ["incompatible", otherBuild],
    ["다른빌드=", otherBuildAt(P)],
    ["다른빌드≠", otherBuildAt(R)],
    ["없음", none],
  ];
  const GRID = FILES.flatMap(([f, pidFile]) =>
    RESPONSES.flatMap(([r, response]) => BOTH_PORTS.map((portOpen) => [`${f}·${r}·${portOpen ? "열림" : "닫힘"}`, pidFile, response, portOpen] as const)),
  );

  it.each(GRID)("T-14 전수 불변식 — %s", (_name, pidFile, response, portOpen) => {
    const presence = judge(pidFile, response, portOpen);
    expect(["running", "incompatible", "unresponsive", "foreign", "port-taken", "off"]).toContain(presence.state);
    const nothing = pidFile.state !== "alive" && response.kind === "none" && !portOpen;
    // W6 — 무엇 하나라도 떠 있으면 꺼진 것으로 읽지 않는다(두 번째 Gateway를 띄우지 않는다).
    expect(presence.state === "off").toBe(nothing);
    if (presence.state === "running") {
      expect(response).toEqual({ kind: "ok", pid: presence.pid });
      expect(pidFile.state === "absent" ? undefined : pidFile.pid).toBe(presence.pid);
    }
    // P-5 — a responder that told its pid is never taken for this data directory's Gateway unless the pid file names it.
    if (response.kind !== "none" && response.pid !== undefined && (pidFile.state === "absent" || pidFile.pid !== response.pid)) {
      expect(presence).toEqual({ state: "foreign", pid: response.pid });
    }
  });

  // 24 → 36: two response kinds were added for the build-identity check (T-1734) — 3 pid files × 6 responses × 2 ports.
  it("T-14 격자는 36칸이다", () => {
    expect(GRID).toHaveLength(36);
  });

  it("T-15 순수하다 — 얼린 입력을 바꾸지 않고 같은 답을 낸다", () => {
    const input: GatewayObservation = Object.freeze({
      pidFile: Object.freeze({ state: "alive", pid: P } as const),
      response: Object.freeze({ kind: "ok", pid: P } as const),
      portOpen: true,
    });
    const first = classifyGatewayPresence(input);
    expect(classifyGatewayPresence(input)).toEqual(first);
    expect(input).toEqual({ pidFile: { state: "alive", pid: P }, response: { kind: "ok", pid: P }, portOpen: true });
  });
});

describe("classifyGatewayPresence — 다른 빌드가 알려 준 것은 그대로 싣는다 (T-131)", () => {
  it("프로토콜 거절의 번호·활동이 presence 에 실린다 — pid 는 살아 있는 pid 파일의 것만", () => {
    const refused: ResponseObservation = { kind: "incompatible", gatewayProtocol: 2, activity: { activeRuns: 0, clients: 1 } };
    expect(judge(alive, refused, true)).toEqual({ state: "incompatible", pid: P, gatewayProtocol: 2, activity: { activeRuns: 0, clients: 1 } });
    expect(judge(absent, refused, true)).toEqual({ state: "incompatible", gatewayProtocol: 2, activity: { activeRuns: 0, clients: 1 } });
  });
});

describe("classifyGatewayPresence — 빌드 식별이 다른 status 응답은 pid 로 가른다 (T-1734 D5)", () => {
  it("P-1 살아 있는 pid 파일 = 응답 pid → incompatible, pid·activity 가 실린다", () => {
    expect(judge(alive, otherBuildAt(P), true)).toEqual({ state: "incompatible", pid: P, activity: ACTIVITY });
  });

  it("P-2 살아 있는 pid 파일 ≠ 응답 pid → foreign — 남의 Gateway 를 교체 대상으로 보지 않는다", () => {
    expect(judge(alive, otherBuildAt(R), true)).toEqual({ state: "foreign", pid: R });
  });

  it("P-3 pid 파일 없음 → foreign", () => {
    expect(judge(absent, otherBuildAt(R), true)).toEqual({ state: "foreign", pid: R });
  });

  it("P-4 죽은 pid 파일 · 다른 pid 응답 → foreign / 같은 pid 응답 → incompatible (응답이 생존의 증거 — T-10 과 같은 규칙)", () => {
    expect(judge(dead, otherBuildAt(R), true)).toEqual({ state: "foreign", pid: R });
    expect(judge(dead, otherBuildAt(P), true)).toEqual({ state: "incompatible", pid: P, activity: ACTIVITY });
  });
});
