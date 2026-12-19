/**
 * config.json 의 `cron` 블록 계약 (run 20261014_contract-types-residual-c §5 P1~P7).
 *
 * 블록 자체의 필드만 검사하고 `jobs[]` 요소와 `atMissedPolicy` 는 검사하지 않는다 — 요소 하나·정책 오타가
 * 블록 전체(다른 잡까지)를 거부하지 않도록. 그 둘은 app/bootstrap/cron.ts 가 하나씩 보고 드롭·경고한다.
 */
import { describe, expect, it } from "vitest";
import { parseCronConfig, parseCronJobMessage } from "../../../src/contracts/cron/config.js";

describe("parseCronConfig — cron 블록", () => {
  it("P1 빈 블록은 통과한다", () => {
    const parsed = parseCronConfig({});
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value).toEqual({});
  });

  it("P2 잡 요소와 atMissedPolicy 는 검사하지 않고 값 그대로 보존한다", () => {
    const parsed = parseCronConfig({ enabled: false, jobs: [{ garbage: 1 }, 42], atMissedPolicy: "notfy" });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.enabled).toBe(false);
      expect(parsed.value.jobs).toHaveLength(2);
      expect(parsed.value.atMissedPolicy).toBe("notfy");
    }
  });

  it("P3 모르는 필드는 허용한다", () => {
    expect(parseCronConfig({ enabled: true, extra: 1 }).ok).toBe(true);
  });

  it("P4 정상 값은 그대로 보존한다", () => {
    const parsed = parseCronConfig({ jobs: [], atMissedPolicy: "notify" });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value).toEqual({ jobs: [], atMissedPolicy: "notify" });
  });

  it("P5 객체가 아니면 거부한다 — issues 가 하나 이상", () => {
    for (const input of ["yes", null, [], 42]) {
      const parsed = parseCronConfig(input);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.issues.length).toBeGreaterThan(0);
    }
  });

  it('P6 enabled 가 문자열 "false" 면 거부한다 — 불리언이 아니다', () => {
    expect(parseCronConfig({ enabled: "false" }).ok).toBe(false);
  });

  it("P7 jobs 가 배열이 아니면 거부한다", () => {
    expect(parseCronConfig({ jobs: {} }).ok).toBe(false);
    expect(parseCronConfig({ jobs: "a" }).ok).toBe(false);
  });
});

describe("parseCronJobMessage — doctor 가 읽는 예약 글 (T-1547)", () => {
  it("M1 message 와 name", () => {
    expect(parseCronJobMessage({ message: "m", name: "n" })).toEqual({ ok: true, value: { message: "m", name: "n" } });
  });

  it("M2 schedule·name·id 가 없어도 message 만 있으면 통과", () => {
    expect(parseCronJobMessage({ message: "m" }).ok).toBe(true);
  });

  it.each([[{ message: 3 }], [{}], ["m"], [null]])("M3 message 가 문자열이 아니면 거부 — %j", (raw) => {
    expect(parseCronJobMessage(raw).ok).toBe(false);
  });

  it("M4 name·id 는 검사하지 않는다 — 라벨 고르기는 doctor 몫", () => {
    const parsed = parseCronJobMessage({ message: "m", name: 3, id: "x" });
    expect(parsed.ok && [parsed.value.name, parsed.value.id]).toEqual([3, "x"]);
  });
});
