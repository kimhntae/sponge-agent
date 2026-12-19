import { describe, it, expect } from "vitest";
import {
  canChooseService,
  defaultRunMode,
  needsRestartQuestion,
  planRunModeApply,
  type RestartAnswer,
  type RunMode,
  type RunModeApplyState,
  type ServiceAvailability,
} from "../../../src/core/setup/run-mode.js";

const OK: ServiceAvailability = { available: true };
const NO: ServiceAvailability = { available: false, reason: "systemd-unreachable" };
const ANSWERS: Array<RestartAnswer | undefined> = [undefined, "restart", "keep"];

const state = (installed: boolean, gatewayRunning: boolean, service: ServiceAvailability = OK): RunModeApplyState =>
  Object.freeze({ installed, gatewayRunning, service });

describe("defaultRunMode (D2·D3)", () => {
  it.each([
    [OK, true, true, "service"],
    [OK, true, false, "service"],
    [OK, false, true, "service"],
    [OK, false, false, "session"],
    // D9-16: 등록돼 있으면 닿지 않아도 현재 상태(상시)가 기본이다 — Enter만으로 해제되지 않는다.
    [NO, true, true, "service"],
    [NO, true, false, "service"],
    [NO, false, true, "session"],
    [NO, false, false, "session"],
  ] as const)("S-01 D2 service=%j 등록=%s telegram=%s → %s", (service, installed, telegram, expected) => {
    expect(defaultRunMode({ installed, service }, telegram)).toBe(expected);
  });

  it("S-02 D2 순수 — 동결 입력에서 같은 결과", () => {
    const env = Object.freeze({ installed: false, service: OK });
    expect(defaultRunMode(env, true)).toBe(defaultRunMode(env, true));
  });

  it("S-29 D3 등록할 수 없고 등록도 없으면 상시를 고를 수 없다", () => {
    expect(canChooseService({ installed: false, service: NO })).toBe(false);
    expect(canChooseService({ installed: true, service: NO })).toBe(true);
    expect(canChooseService({ installed: false, service: OK })).toBe(true);
  });
});

describe("needsRestartQuestion (D4)", () => {
  it.each([
    ["service", true, true, true],
    ["session", false, true, true],
    ["service", false, true, false],
    ["service", false, false, false],
    ["session", true, true, false],
    ["session", true, false, false],
    ["service", true, false, false],
    ["session", false, false, false],
  ] as const)("S-03 D4 고름=%s 등록=%s 실행=%s → %s", (choice, installed, running, expected) => {
    expect(needsRestartQuestion(choice, state(installed, running))).toBe(expected);
  });

  it("S-04 D9-16 등록돼 있지만 닿지 않으면 묻지 않는다 (다시 등록할 수 없다)", () => {
    expect(needsRestartQuestion("service", state(true, true, NO))).toBe(false);
  });
});

describe("planRunModeApply (D4)", () => {
  it.each(ANSWERS)("S-05 행1 상시·미등록·실행 중 (답 %s) → 내리고 등록하고 확인", (answer) => {
    expect(planRunModeApply("service", answer, state(false, true))).toEqual(["stop", "install", "verify"]);
  });

  it.each(ANSWERS)("S-06 행1 상시·미등록·꺼짐 (답 %s) → 등록하고 확인", (answer) => {
    expect(planRunModeApply("service", answer, state(false, false))).toEqual(["install", "verify"]);
  });

  it.each(ANSWERS)("S-07 행2 상시·등록·꺼짐 (답 %s) → 다시 등록하고 확인", (answer) => {
    expect(planRunModeApply("service", answer, state(true, false))).toEqual(["install", "verify"]);
  });

  it("S-08 행3 재시작 → 내리고 다시 등록하고 확인", () => {
    expect(planRunModeApply("service", "restart", state(true, true))).toEqual(["stop", "install", "verify"]);
  });

  it.each(["keep", undefined] as const)("S-09·S-10 W1 행3 답 %s → 아무것도 하지 않는다", (answer) => {
    expect(planRunModeApply("service", answer, state(true, true))).toEqual([]);
  });

  it.each([true, false].flatMap((running) => ANSWERS.map((answer) => [running, answer] as const)))(
    "S-11 W2 행4 세션·등록 (실행=%s 답 %s) → 해제 한 단계뿐",
    (running, answer) => {
      expect(planRunModeApply("session", answer, state(true, running))).toEqual(["uninstall"]);
    },
  );

  it.each(ANSWERS)("S-12 W10 행5 세션·미등록·꺼짐 (답 %s) → 띄우지 않는다", (answer) => {
    expect(planRunModeApply("session", answer, state(false, false))).toEqual([]);
  });

  it("S-13 행6 재시작 → 내리고 세션 모드로 띄우고 확인", () => {
    expect(planRunModeApply("session", "restart", state(false, true))).toEqual(["stop", "spawn-session", "verify"]);
  });

  it.each(["keep", undefined] as const)("S-14·S-15 W1 행6 답 %s → 아무것도 하지 않는다", (answer) => {
    expect(planRunModeApply("session", answer, state(false, true))).toEqual([]);
  });

  it("S-16 답이 아니라 적용 시점의 상태가 계획을 정한다", () => {
    expect(planRunModeApply("service", "restart", state(true, false))).toEqual(["install", "verify"]);
    expect(planRunModeApply("session", "restart", state(false, false))).toEqual([]);
  });

  const grid = (["service", "session"] as RunMode[]).flatMap((choice) =>
    [true, false].flatMap((installed) =>
      [true, false].flatMap((running) => ANSWERS.map((answer) => [choice, installed, running, answer] as const)),
    ),
  );

  it.each(grid)("S-17 불변식 고름=%s 등록=%s 실행=%s 답=%s", (choice, installed, running, answer) => {
    const plan = planRunModeApply(choice, answer, state(installed, running));
    if (plan.includes("stop")) {
      const transition = choice === "service" && !installed;
      expect(running && (transition || answer === "restart")).toBe(true);
    }
    if (plan.includes("install")) expect(choice).toBe("service");
    if (plan.includes("uninstall")) expect(choice === "session" && installed).toBe(true);
    if (plan.includes("spawn-session")) expect(choice === "session" && running && answer === "restart").toBe(true);
    // 띄우는 계획은 반드시 응답 확인으로 끝난다.
    if (plan.includes("install") || plan.includes("spawn-session")) expect(plan.at(-1)).toBe("verify");
  });

  it.each([true, false].flatMap((installed) => [true, false].map((running) => [installed, running] as const)))(
    "S-18 D3 등록할 수 없는 환경에서 상시 (등록=%s 실행=%s) → 등록하지 않는다",
    (installed, running) => {
      for (const answer of ANSWERS) {
        expect(planRunModeApply("service", answer, state(installed, running, NO))).toEqual([]);
      }
    },
  );
});
