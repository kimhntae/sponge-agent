/**
 * Gateway 의 마지막 방어선 처리기 — 로그를 남기고, 소유자에게 그 언어로 한 번 알린다 (2026-10-13, design §5 N-82·N-83).
 *
 * 진입점(`entrypoints/gateway/index.ts`)은 프로세스에 처리기를 거는 부작용이라 테스트로 부를 수 없다. 문장을 고르고
 * 알림을 보내는 부분을 `crash-notice.ts` 로 떼어 여기서 부른다 — 진입점에 남은 것은 등록 두 줄이고, 그것은 글자로 본다.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { CRASH_NOTICE_COOLDOWN_MS, createCrashHandlers } from "../../../src/entrypoints/gateway/crash-notice.js";
import { gatewayText } from "../../../src/entrypoints/gateway/gateway-text.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function make(locale: "ko" | "en", notifyOwner = vi.fn().mockResolvedValue(undefined), now?: () => number) {
  const error = vi.fn();
  return {
    handlers: createCrashHandlers({ logger: { error }, notifyOwner, locale, ...(now ? { now } : {}) }),
    notifyOwner,
    error,
  };
}

describe("createCrashHandlers", () => {
  it.each(["ko", "en"] as const)("N-83 unhandledRejection — 로그 1건과 %s 알림 1건", (locale) => {
    const { handlers, notifyOwner, error } = make(locale);
    handlers.unhandledRejection(new Error("boom"));
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]![0]).toBe("process.unhandledRejection");
    expect(error.mock.calls[0]![1]).toMatchObject({ reason: "boom" });
    expect(notifyOwner.mock.calls).toEqual([[gatewayText(locale).unhandledRejection]]);
    expect(/[가-힣]/.test(String(notifyOwner.mock.calls[0]![0]))).toBe(locale === "ko");
  });

  it.each(["ko", "en"] as const)("N-83 uncaughtException — 로그 1건과 %s 알림 1건", (locale) => {
    const { handlers, notifyOwner, error } = make(locale);
    handlers.uncaughtException(new Error("crash"));
    expect(error.mock.calls.map(([event]) => event)).toEqual(["process.uncaughtException"]);
    expect(error.mock.calls[0]![1]).toMatchObject({ message: "crash" });
    expect(notifyOwner.mock.calls).toEqual([[gatewayText(locale).uncaughtException]]);
  });

  it("N-83 Error 가 아닌 값으로 거부돼도 글자로 로그에 남는다", () => {
    const { handlers, error, notifyOwner } = make("en");
    handlers.unhandledRejection("plain string");
    expect(error.mock.calls[0]![1]).toEqual({ reason: "plain string" });
    expect(notifyOwner).toHaveBeenCalledTimes(1);
  });

  it("N-83 알림이 실패해도 던지지 않고 그 실패를 로그에 남긴다", async () => {
    const { handlers, error } = make("en", vi.fn().mockRejectedValue(new Error("channel down")));
    expect(() => handlers.uncaughtException(new Error("crash"))).not.toThrow();
    await flush();
    expect(error.mock.calls.map(([event]) => event)).toEqual(["process.uncaughtException", "process.notify_owner_failed"]);
    expect(error.mock.calls[1]![1]).toEqual({ error: "channel down" });
  });
});

/**
 * 같은 종류 안내는 쿨다운을 두고 묶는다 (T-1552, design §5 CN-01~CN-10) — 매 틱 거부되는 타이머가 소유자 대화를
 * 안내로 덮지 않게. 로그는 건마다 그대로 남는다.
 */
describe("크래시 안내 쿨다운 (T-1552)", () => {
  const COOLDOWN = CRASH_NOTICE_COOLDOWN_MS;
  const MIN = 60_000;

  function clocked(locale: "ko" | "en" = "ko", notifyOwner = vi.fn().mockResolvedValue(undefined)) {
    const clock = { t: 0 };
    return { clock, ...make(locale, notifyOwner, () => clock.t) };
  }

  /** t=0 에 한 건, 창 안(1분·30분·쿨다운 1ms 전)에 세 건. */
  function fourInWindow(clock: { t: number }, handlers: ReturnType<typeof make>["handlers"]): void {
    for (const at of [0, MIN, 30 * MIN, COOLDOWN - 1]) {
      clock.t = at;
      handlers.unhandledRejection(new Error("tick"));
    }
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["ko", "en"] as const)("CN-01 첫 건은 원문 그대로 (%s)", (locale) => {
    const { handlers, notifyOwner } = clocked(locale);
    handlers.unhandledRejection(new Error("tick"));
    expect(notifyOwner.mock.calls).toEqual([[gatewayText(locale).unhandledRejection]]);
  });

  it("CN-02 창 안 같은 종류는 보내지 않고 로그는 건마다 남는다", () => {
    const { clock, handlers, notifyOwner, error } = clocked();
    fourInWindow(clock, handlers);
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    expect(error.mock.calls.map(([event]) => event)).toEqual(Array(4).fill("process.unhandledRejection"));
  });

  it.each(["ko", "en"] as const)("CN-03 창이 지난 첫 건에 센 건수가 붙는다 (%s)", (locale) => {
    const { clock, handlers, notifyOwner } = clocked(locale);
    fourInWindow(clock, handlers);
    clock.t = COOLDOWN + 1;
    handlers.unhandledRejection(new Error("tick"));
    const t = gatewayText(locale);
    expect(notifyOwner.mock.calls[1]).toEqual([t.unhandledRejection + t.crashRepeatedSuffix(3)]);
  });

  it("CN-04 건수는 붙인 뒤 0 으로 돌고, 창은 마지막으로 보낸 시각부터 잰다", () => {
    const { clock, handlers, notifyOwner } = clocked();
    fourInWindow(clock, handlers);
    const sentAt = COOLDOWN + 1;
    clock.t = sentAt;
    handlers.unhandledRejection(new Error("tick"));
    clock.t = sentAt + COOLDOWN - 1;
    handlers.unhandledRejection(new Error("tick"));
    expect(notifyOwner).toHaveBeenCalledTimes(2);
    clock.t = sentAt + COOLDOWN + 1;
    handlers.unhandledRejection(new Error("tick"));
    const t = gatewayText("ko");
    expect(notifyOwner.mock.calls[2]).toEqual([t.unhandledRejection + t.crashRepeatedSuffix(1)]);
  });

  it("CN-05 종류마다 따로 잰다", () => {
    const { clock, handlers, notifyOwner } = clocked();
    handlers.unhandledRejection(new Error("a"));
    clock.t = MIN;
    handlers.uncaughtException(new Error("b"));
    clock.t = 2 * MIN;
    handlers.uncaughtException(new Error("c"));
    const t = gatewayText("ko");
    expect(notifyOwner.mock.calls).toEqual([[t.unhandledRejection], [t.uncaughtException]]);
  });

  it("CN-06 센 건수도 종류별이다", () => {
    const { clock, handlers, notifyOwner } = clocked();
    handlers.unhandledRejection(new Error("a"));
    handlers.uncaughtException(new Error("b"));
    clock.t = MIN;
    handlers.unhandledRejection(new Error("a"));
    clock.t = 2 * MIN;
    handlers.unhandledRejection(new Error("a"));
    clock.t = COOLDOWN + 1;
    handlers.unhandledRejection(new Error("a"));
    handlers.uncaughtException(new Error("b"));
    const t = gatewayText("ko");
    expect(notifyOwner.mock.calls.slice(2)).toEqual([
      [t.unhandledRejection + t.crashRepeatedSuffix(2)],
      [t.uncaughtException],
    ]);
  });

  it("CN-07 전송이 실패해도 창이 선다", async () => {
    const { clock, handlers, notifyOwner, error } = clocked("en", vi.fn().mockRejectedValue(new Error("channel down")));
    expect(() => handlers.uncaughtException(new Error("crash"))).not.toThrow();
    await flush();
    clock.t = MIN;
    handlers.uncaughtException(new Error("crash"));
    await flush();
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    expect(error.mock.calls.filter(([event]) => event === "process.notify_owner_failed")).toHaveLength(1);
  });

  it("CN-08 묶음 접미어 문구", () => {
    expect(gatewayText("ko").crashRepeatedSuffix(5)).toBe(" (지난 안내 뒤 같은 오류가 5건 더 있었음)");
    expect(gatewayText("en").crashRepeatedSuffix(5)).toBe(" (5 more of the same since the last notice)");
  });

  it("CN-09 쿨다운은 1시간이다", () => {
    expect(CRASH_NOTICE_COOLDOWN_MS).toBe(60 * 60_000);
  });

  it("CN-10 now 를 넘기지 않으면 Date.now 를 쓴다", () => {
    const spy = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const { handlers, notifyOwner } = make("ko");
    handlers.unhandledRejection(new Error("a"));
    handlers.unhandledRejection(new Error("a"));
    spy.mockReturnValue(1_000_000 + COOLDOWN + 1);
    handlers.unhandledRejection(new Error("a"));
    const t = gatewayText("ko");
    expect(notifyOwner.mock.calls).toEqual([[t.unhandledRejection], [t.unhandledRejection + t.crashRepeatedSuffix(1)]]);
  });
});

// N-82 (the entry point only hooks the handlers) reads index.ts as text: test/tooling/entrypoints/gateway/crash-notice.test.ts.
