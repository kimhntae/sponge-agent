import { describe, it, expect } from "vitest";
import { computeTrustSegment, computeChannelPresenceSegment, computeCronActivitySegment, computeModelSegment, computeProjectLabel, computeTokenText } from "../../../../../src/adapters/channels/cli/components/StatusBar.js";
import { createReplReducer, initialState } from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";

const KO = cliText("ko");
const replReducer = createReplReducer(KO.repl);

describe("computeTokenText", () => {
  it("AC-7: tokenInput=null → 'tokens: N/A'", () => {
    expect(computeTokenText(null, null)).toBe("tokens: N/A");
  });

  it("tokenInput=null, tokenOutput=50 → 'tokens: N/A'", () => {
    expect(computeTokenText(null, 50)).toBe("tokens: N/A");
  });

  it("AC-9: tokenInput=0, tokenOutput=0 → 'tokens: 0'", () => {
    expect(computeTokenText(0, 0)).toBe("tokens: 0");
  });

  it("AC-8: tokenInput=150, tokenOutput=75 → '↑150 ↓75 (225 total)'", () => {
    expect(computeTokenText(150, 75)).toBe("↑150 ↓75 (225 total)");
  });

  it("1k 이상 → k 단위 포맷", () => {
    expect(computeTokenText(1500, 800)).toBe("↑1.5k ↓800 (2.3k total)");
  });

  it("1M 이상 → M 단위 포맷", () => {
    expect(computeTokenText(1_200_000, 500_000)).toBe("↑1.2M ↓500.0k (1.7M total)");
  });
});

describe("computeProjectLabel", () => {
  it("project 키에서 projectId를 뽑는다", () => {
    expect(computeProjectLabel("project:sponge:main")).toBe("sponge");
  });

  it("main 외 rest 세그먼트도 동일 projectId", () => {
    expect(computeProjectLabel("project:sponge:sub:review")).toBe("sponge");
  });

  it("sessionKey 미해결(undefined) → null (기본 프로젝트로 단정하지 않음)", () => {
    expect(computeProjectLabel(undefined)).toBeNull();
  });

  it("빈 문자열·공백 → null", () => {
    expect(computeProjectLabel("")).toBeNull();
    expect(computeProjectLabel("   ")).toBeNull();
  });

  it("project 네임스페이스가 아닌 키 → 기본 프로젝트로 귀속", () => {
    expect(computeProjectLabel("acp:something")).toBe("daily");
  });

  it("20자 초과 projectId → 상태바 한 줄 유지를 위해 말줄임", () => {
    const label = computeProjectLabel("project:very_long_project_name_that_overflows:main");
    expect(label).toBe("very_long_project_n…");
    expect(label).toHaveLength(20);
  });

  it("정확히 20자 projectId → 자르지 않음", () => {
    const id = "a".repeat(20);
    expect(computeProjectLabel(`project:${id}:main`)).toBe(id);
  });
});

/**
 * TC-03 — 모델 세그먼트 · fallback 판정.
 *
 * TC-03-3·TC-03-5가 이 설계의 정확성을 지키는 케이스다. 둘 중 하나라도 깨지면
 * 평시에 경고가 상시 점등되어 앰비언트 원칙("알릴 상태가 있을 때만 나타난다")이
 * 무너진다.
 */
describe("computeModelSegment", () => {
  it("TC-03-1: 선택 모델도 직전 run도 없으면 표시할 것이 없다", () => {
    expect(computeModelSegment(undefined, undefined, undefined)).toBeNull();
  });

  it("TC-03-2: 첫 run 이전에는 사용자가 고른 모델을 보여준다", () => {
    expect(computeModelSegment("claude", undefined, undefined)).toEqual({
      label: "claude",
      isFallback: false,
    });
  });

  it("TC-03-3: 평시(1회 시도 성공)에는 경고하지 않는다", () => {
    expect(computeModelSegment("claude", "claude", 1)).toEqual({
      label: "claude",
      isFallback: false,
    });
  });

  it("TC-03-4: 2회째 시도로 성공했으면 fallback으로 표시한다", () => {
    expect(computeModelSegment("claude", "gpt-5", 2)).toEqual({
      label: "gpt-5",
      isFallback: true,
    });
  });

  it("TC-03-5: 시도 1에서 성공했으면 사용 모델이 선택 모델과 달라도 경고하지 않는다", () => {
    // 기본 모델이 쿨다운이어서 첫 시도를 양보하는 등, 사용 모델이 선택 모델과 달라도
    // 그 자체는 정상이다 — fallback 판정은 attempt > 1 하나뿐이다.
    expect(computeModelSegment("claude", "gpt-5", 1)).toEqual({
      label: "gpt-5",
      isFallback: false,
    });
  });

  it("TC-03-6: 같은 모델로 재시도해 성공해도 fallback은 사실이다", () => {
    expect(computeModelSegment("claude", "claude", 3)).toEqual({
      label: "claude",
      isFallback: true,
    });
  });

  it("TC-03-7: 선택 모델이 없어도 실제 사용 모델로 표시한다", () => {
    expect(computeModelSegment(undefined, "gpt-5", 2)).toEqual({
      label: "gpt-5",
      isFallback: true,
    });
  });

  it("TC-03-8: 완료된 run이 없으면 attempt 값을 신뢰하지 않는다", () => {
    expect(computeModelSegment("claude", undefined, 5)).toEqual({
      label: "claude",
      isFallback: false,
    });
  });
});

describe("computeTrustSegment", () => {
  it("TC-4.1: 제3자 세션 → 두 축이 모두 닫혔음을 문구로 보여준다", () => {
    expect(computeTrustSegment({ reach: "third-party", trust: "third-party" }, KO.status)).toBe("🔒 기억·쓰기 off");
  });

  it("TC-4.2: owner 직접 대화 → null (평시엔 아무것도 늘지 않는다)", () => {
    expect(computeTrustSegment({ reach: "owner-only", trust: "live-owner" }, KO.status)).toBeNull();
  });

  it("TC-4.3: 미상 → null (표시는 fail-soft)", () => {
    expect(computeTrustSegment(undefined, KO.status)).toBeNull();
  });

  // 2026-10-18 T-084: PM-25 개정(#640) — 이전 기대값은 "기억은 열리고 쓰기만 닫힌다"(🔒 쓰기 off).
  it("PM-25 STB-1 크론 세션 → 기억도 쓰기도 닫혔음을 보여준다", () => {
    expect(computeTrustSegment({ reach: "owner-only", trust: "deferred-owner" }, KO.status)).toBe("🔒 기억·쓰기 off");
  });
});

describe("computeChannelPresenceSegment", () => {
  it("AC-11: 바인딩 있음 → 채널 배지", () => {
    expect(computeChannelPresenceSegment(true)).toBe("⇄ telegram");
  });

  it("AC-12: 바인딩 없음 → null (평시엔 아무것도 늘지 않는다)", () => {
    expect(computeChannelPresenceSegment(false)).toBeNull();
  });

  it("AC-13: 미상 → null (표시는 fail-soft)", () => {
    expect(computeChannelPresenceSegment(undefined)).toBeNull();
  });
});

describe("SET_TELEGRAM_BINDING → computeChannelPresenceSegment (체인)", () => {
  it("AC-16: 리듀서가 반영한 telegramBound가 세그먼트 계산까지 그대로 이어진다", () => {
    const before = initialState();
    const after = replReducer(before, { type: "SET_TELEGRAM_BINDING", telegramBound: true });
    expect(computeChannelPresenceSegment(after.telegramBound)).toBe("⇄ telegram");
  });
});

/**
 * CLI Ambient Status WS-2 — 백그라운드 cron 잡 표시.
 * U-8~U-10: 표시 조건은 "실행 중" 또는 "임박(10분 이내)"뿐 — 그 외엔 null이어야
 * 앰비언트 원칙("평시엔 아무것도 늘지 않는다")이 지켜진다.
 */
describe("computeCronActivitySegment", () => {
  const now = 1_700_000_000_000;
  const KEY = "project:alpha:cli:main";
  const wait = (jobId: string, minutes: number, projectId?: string) => ({
    jobId,
    running: false,
    nextRunAtMs: now + minutes * 60_000,
    ...(projectId !== undefined ? { projectId } : {}),
  });

  it("U-8: 예약 없음 → null", () => {
    expect(computeCronActivitySegment([], KEY, now, KO.status)).toBeNull();
    expect(computeCronActivitySegment(undefined, KEY, now, KO.status)).toBeNull();
  });

  it("U-8: 실행 중 → 고정 문구", () => {
    expect(computeCronActivitySegment([{ jobId: "j1", running: true }], KEY, now, KO.status)).toBe("⟳ 예약 실행 중");
  });

  it("U-9: 다음 실행 5분 후 → 분 단위 카운트다운", () => {
    expect(computeCronActivitySegment([wait("j1", 5)], KEY, now, KO.status)).toBe("⟳ 예약 5m");
  });

  it("U-9: 다음 실행 정확히 10분 후(경계) → 카운트다운 표시", () => {
    expect(computeCronActivitySegment([wait("j1", 10)], KEY, now, KO.status)).toBe("⟳ 예약 10m");
  });

  it("U-10: 다음 실행 30분 후(임박 아님) → null", () => {
    expect(computeCronActivitySegment([wait("j1", 30)], KEY, now, KO.status)).toBeNull();
  });

  it("U-10: 다음 실행 없음 → null", () => {
    expect(computeCronActivitySegment([{ jobId: "j1", running: false }], KEY, now, KO.status)).toBeNull();
  });

  it("예정 시각이 이미 지남(대기 중) → null", () => {
    expect(computeCronActivitySegment([wait("j1", -1)], KEY, now, KO.status)).toBeNull();
  });

  it("C-19 하나라도 실행 중이면 다른 예약의 카운트다운보다 실행 중이 먼저다", () => {
    expect(computeCronActivitySegment([wait("j2", 3), { jobId: "j1", running: true }], KEY, now, KO.status)).toBe(
      "⟳ 예약 실행 중",
    );
  });

  it("C-20 다른 프로젝트 예약은 실행 중이어도 대기 중이어도 보이지 않는다", () => {
    expect(
      computeCronActivitySegment([{ jobId: "j1", running: true, projectId: "beta" }, wait("j2", 3, "beta")], KEY, now, KO.status),
    ).toBeNull();
  });

  it("C-20 다른 프로젝트 실행 중은 무시하고 이 프로젝트의 카운트다운을 보인다", () => {
    expect(
      computeCronActivitySegment([{ jobId: "j1", running: true, projectId: "beta" }, wait("j2", 4, "alpha")], KEY, now, KO.status),
    ).toBe("⟳ 예약 4m");
  });

  it("C-21 projectId 없는 항목(옛 Gateway·스냅샷)은 보인다", () => {
    expect(computeCronActivitySegment([{ jobId: "j1", running: true }], KEY, now, KO.status)).toBe("⟳ 예약 실행 중");
    expect(computeCronActivitySegment([wait("j1", 3)], KEY, now, KO.status)).toBe("⟳ 예약 3m");
  });

  it("C-22 대기만 여럿이면 10분 안 가장 이른 회차 — 15분만 있으면 칸 없음", () => {
    expect(computeCronActivitySegment([wait("a", 7), wait("b", 3), wait("c", 15)], KEY, now, KO.status)).toBe("⟳ 예약 3m");
    expect(computeCronActivitySegment([wait("c", 15)], KEY, now, KO.status)).toBeNull();
    expect(computeCronActivitySegment([wait("a", -2), wait("b", 6)], KEY, now, KO.status)).toBe("⟳ 예약 6m");
  });
});
