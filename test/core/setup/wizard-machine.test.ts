import { describe, it, expect } from "vitest";
import {
  createInitialState,
  reduce,
  validateStep,
  currentApikeyProvider,
  apikeyProviderCount,
  type WizardAction,
  type WizardState,
} from "../../../src/core/setup/wizard-machine.js";
import { telegramSetupDescriptor } from "../../../src/adapters/channels/telegram/setup-descriptor.js";

describe("wizard-machine", () => {
  describe("createInitialState", () => {
    it("폴백(§5 7행) OS 언어도 저장된 설정도 없으면 기본 언어는 폴백 언어 en 이다", () => {
      expect(createInitialState("Telegram").language).toBe("en");
    });

    it("W-01 starts at language step", () => {
      expect(createInitialState(telegramSetupDescriptor.displayName).step).toBe("language");
    });
  });

  describe("provider selection", () => {
    it("toggles provider on", () => {
      const s = reduce(createInitialState(telegramSetupDescriptor.displayName), { type: "toggle_provider", provider: "anthropic" });
      expect(s.selectedProviders.has("anthropic")).toBe(true);
    });

    it("toggles provider off and clears its key", () => {
      let s = reduce(createInitialState(telegramSetupDescriptor.displayName), { type: "toggle_provider", provider: "anthropic" });
      s = reduce(s, { type: "set_api_key", provider: "anthropic", key: "sk-test" });
      s = reduce(s, { type: "toggle_provider", provider: "anthropic" });
      expect(s.selectedProviders.has("anthropic")).toBe(false);
      expect(s.apiKeys["anthropic"]).toBeUndefined();
    });
  });

  describe("validateStep", () => {
    it("returns error on provider step if no provider selected", () => {
      const s = { ...createInitialState(telegramSetupDescriptor.displayName), step: "provider" as const };
      expect(validateStep(s)).not.toBeNull();
    });

    it("returns null on provider step if at least one selected", () => {
      let s = createInitialState(telegramSetupDescriptor.displayName);
      s = { ...s, step: "provider" as const };
      s = reduce(s, { type: "toggle_provider", provider: "openai" });
      s = { ...s, step: "provider" as const };
      expect(validateStep(s)).toBeNull();
    });

    it("returns error on apikey step if key is empty", () => {
      let s = createInitialState(telegramSetupDescriptor.displayName);
      s = reduce(s, { type: "toggle_provider", provider: "anthropic" });
      s = { ...s, step: "apikey" as const, apiKeyIndex: 0 };
      expect(validateStep(s)).not.toBeNull();
    });

    it("returns null on apikey step if key is set", () => {
      let s = createInitialState(telegramSetupDescriptor.displayName);
      s = reduce(s, { type: "toggle_provider", provider: "anthropic" });
      s = reduce(s, { type: "set_api_key", provider: "anthropic", key: "sk-test" });
      s = { ...s, step: "apikey" as const, apiKeyIndex: 0 };
      expect(validateStep(s)).toBeNull();
    });

    it("returns error on channel step if telegram enabled but no token", () => {
      const s = {
        ...createInitialState(telegramSetupDescriptor.displayName),
        step: "channel" as const,
        channel: { enabled: true, token: "" },
      };
      expect(validateStep(s)).not.toBeNull();
    });

    it("returns null on channel step if telegram enabled with token", () => {
      const s = {
        ...createInitialState(telegramSetupDescriptor.displayName),
        step: "channel" as const,
        channel: { enabled: true, token: "bot123:abc" },
      };
      expect(validateStep(s)).toBeNull();
    });
  });

  describe("step navigation", () => {
    it("does not advance if validation fails", () => {
      const s = { ...createInitialState(telegramSetupDescriptor.displayName), step: "provider" as const };
      const next = reduce(s, { type: "next" });
      expect(next.step).toBe("provider");
    });

    it("advances from welcome to provider", () => {
      const s = reduce({ ...createInitialState(telegramSetupDescriptor.displayName), step: "welcome" }, { type: "next" });
      expect(s.step).toBe("provider");
    });

    it("advances through apikey steps one provider at a time", () => {
      let s = createInitialState(telegramSetupDescriptor.displayName);
      s = reduce(s, { type: "toggle_provider", provider: "anthropic" });
      s = reduce(s, { type: "toggle_provider", provider: "openai" });
      s = { ...s, step: "apikey" as const, apiKeyIndex: 0 };
      s = reduce(s, { type: "set_api_key", provider: "anthropic", key: "sk-a" });
      s = reduce(s, { type: "next" });
      expect(s.step).toBe("apikey");
      expect(s.apiKeyIndex).toBe(1);
    });

    it("advances from last apikey to model", () => {
      let s = createInitialState(telegramSetupDescriptor.displayName);
      s = reduce(s, { type: "toggle_provider", provider: "anthropic" });
      s = reduce(s, { type: "set_api_key", provider: "anthropic", key: "sk-a" });
      s = { ...s, step: "apikey" as const, apiKeyIndex: 0 };
      s = reduce(s, { type: "next" });
      expect(s.step).toBe("model");
    });

    it("goes back from apikey step 1 to apikey step 0", () => {
      let s: WizardState = {
        ...createInitialState(telegramSetupDescriptor.displayName),
        step: "apikey" as const,
        apiKeyIndex: 1,
        selectedProviders: new Set(["anthropic", "openai"] as const),
      };
      s = reduce(s, { type: "prev" });
      expect(s.step).toBe("apikey");
      expect(s.apiKeyIndex).toBe(0);
    });

    it("goes back from apikey step 0 to provider", () => {
      const s = {
        ...createInitialState(telegramSetupDescriptor.displayName),
        step: "apikey" as const,
        apiKeyIndex: 0,
      };
      const prev = reduce(s, { type: "prev" });
      expect(prev.step).toBe("provider");
    });
  });

  describe("telegram owner claim step navigation", () => {
    it("advances from channel to telegram_claim when telegram is enabled", () => {
      const s = {
        ...createInitialState(telegramSetupDescriptor.displayName),
        step: "channel" as const,
        channel: { enabled: true, token: "bot123:abc" },
      };
      const next = reduce(s, { type: "next" });
      expect(next.step).toBe("owner_claim");
    });

    it("skips telegram_claim from channel to runmode when telegram is disabled", () => {
      const s = {
        ...createInitialState(telegramSetupDescriptor.displayName),
        step: "channel" as const,
        channel: { enabled: false, token: "" },
      };
      const next = reduce(s, { type: "next" });
      expect(next.step).toBe("runmode");
    });

    it("goes back from runmode to telegram_claim when telegram is enabled", () => {
      const s = {
        ...createInitialState(telegramSetupDescriptor.displayName),
        step: "runmode" as const,
        channel: { enabled: true, token: "bot123:abc" },
      };
      const prev = reduce(s, { type: "prev" });
      expect(prev.step).toBe("owner_claim");
    });

    it("skips telegram_claim from runmode to channel when telegram is disabled", () => {
      const s = {
        ...createInitialState(telegramSetupDescriptor.displayName),
        step: "runmode" as const,
        channel: { enabled: false, token: "" },
      };
      const prev = reduce(s, { type: "prev" });
      expect(prev.step).toBe("channel");
    });

    it("PM-31 C2 advances from telegram_claim to runmode only by confirming the owner", () => {
      const s = {
        ...createInitialState(telegramSetupDescriptor.displayName),
        step: "owner_claim" as const,
        channel: { enabled: true, token: "bot123:abc" },
      };
      expect(reduce(s, { type: "next" })).toBe(s);
      expect(reduce(s, { type: "confirm_channel_owner", ownerId: 123456 }).step).toBe("runmode");
    });

    it("goes back from telegram_claim to channel", () => {
      const s = {
        ...createInitialState(telegramSetupDescriptor.displayName),
        step: "owner_claim" as const,
        channel: { enabled: true, token: "bot123:abc" },
      };
      const prev = reduce(s, { type: "prev" });
      expect(prev.step).toBe("channel");
    });

    it("PM-31 C1 confirm_channel_owner stores the id only in the claim step, without touching other channel fields", () => {
      const s = {
        ...createInitialState(telegramSetupDescriptor.displayName),
        step: "owner_claim" as const,
        channel: { enabled: true, token: "bot123:abc" },
      };
      for (const step of STEP_ORDER.filter((name) => name !== "owner_claim")) {
        const elsewhere = { ...s, step };
        expect(reduce(elsewhere, { type: "confirm_channel_owner", ownerId: 123456 }), step).toBe(elsewhere);
      }
      const next = reduce(s, { type: "confirm_channel_owner", ownerId: 123456 });
      expect(next.ownerConfirmed).toBe(true);
      expect(next.channel.ownerId).toBe(123456);
      expect(next.channel.enabled).toBe(true);
      expect(next.channel.token).toBe("bot123:abc");
    });

    it("clears telegramOwnerId when telegram is toggled off", () => {
      let s = createInitialState(telegramSetupDescriptor.displayName);
      s = reduce(s, { type: "toggle_channel" });
      s = reduce(s, { type: "set_channel_token", token: "bot123:abc" });
      s = reduce({ ...s, step: "owner_claim" }, { type: "confirm_channel_owner", ownerId: 123456 });
      expect(s.channel.ownerId).toBe(123456);
      s = reduce(s, { type: "toggle_channel" });
      expect(s.channel.enabled).toBe(false);
      expect(s.channel.ownerId).toBeUndefined();
    });

  });

  describe("currentApikeyProvider / apikeyProviderCount", () => {
    it("returns correct provider at index", () => {
      const s = {
        ...createInitialState(telegramSetupDescriptor.displayName),
        selectedProviders: new Set(["anthropic", "openai"] as const),
        apiKeyIndex: 1,
      };
      expect(currentApikeyProvider(s)).toBe("openai");
    });

    it("returns count of selected providers", () => {
      const s = {
        ...createInitialState(telegramSetupDescriptor.displayName),
        selectedProviders: new Set(["anthropic", "google"] as const),
      };
      expect(apikeyProviderCount(s)).toBe(2);
    });
  });

  describe("web_search 기본값 (D9)", () => {
    it("기본 상태에서 webSearch는 켜져 있다 — auto 백엔드라 키 입력이 전제 조건이 아니다", () => {
      expect(createInitialState(telegramSetupDescriptor.displayName).tools.webSearch.enabled).toBe(true);
    });

    it("검색 API 키는 여전히 비어있는 채로 시작한다 (고급 옵션, 필수 아님)", () => {
      expect(createInitialState(telegramSetupDescriptor.displayName).tools.webSearch.apiKeys).toEqual({});
    });
  });
});

// ── 3단계: 실행 방식·재시작·적용 스텝 ─────────────────────────────────────

import {
  asksRestart,
  restartAnswer,
  selectedRunMode,
  stepProgress,
  type WizardStep,
} from "../../../src/core/setup/wizard-machine.js";
import type { SetupEnvironment } from "../../../src/core/setup/run-mode.js";
import { prefillFromRaw } from "../../helpers/wizard-prefill.js";

const env = (over: Partial<SetupEnvironment> = {}): SetupEnvironment => ({
  installed: false,
  gatewayRunning: false,
  service: { available: true },
  ...over,
});

/** 검증을 통과하도록 채운 상태에서 한 스텝씩 간다. */
function filled(environment: SetupEnvironment, options: { apikey: boolean; telegram: boolean }): WizardState {
  // 맨 앞의 언어 단계를 지나 welcome 에서 시작한다.
  let s = reduce(createInitialState(telegramSetupDescriptor.displayName, environment), { type: "next" });
  s = reduce(s, { type: "toggle_provider", provider: options.apikey ? "anthropic" : "claudecode" });
  if (options.apikey) s = reduce(s, { type: "set_api_key", provider: "anthropic", key: "sk-test" });
  s = reduce(s, { type: "set_model", model: "m" });
  if (options.telegram) {
    s = reduce(s, { type: "toggle_channel" });
    s = reduce(s, { type: "set_channel_token", token: "1:abc" });
  }
  return s;
}

/** 앞으로 갈 때 owner 확인 단계는 확인해야만 지나간다. */
function walk(start: WizardState, action: "next" | "prev", until: WizardStep): WizardStep[] {
  const path: WizardStep[] = [start.step];
  let s = start;
  for (let i = 0; i < 30 && s.step !== until; i += 1) {
    const confirming = action === "next" && s.step === "owner_claim";
    s = reduce(s, confirming ? { type: "confirm_channel_owner", ownerId: 77 } : { type: action });
    path.push(s.step);
  }
  return path;
}

describe("실행 방식 스텝 (3단계)", () => {
  const asking = env({ installed: true, gatewayRunning: true });

  it("S-19 D1 모든 스텝이 보이는 구성의 순서", () => {
    let s = filled(asking, { apikey: true, telegram: true });
    const path = walk(s, "next", "applying");
    s = { ...s, step: "applying" };
    expect([...path, reduce(s, { type: "apply_done" }).step]).toEqual([
      "welcome", "provider", "apikey", "model", "tools", "skills", "channel", "owner_claim",
      "runmode", "secretplace", "review", "applying", "done",
    ]);
  });

  it("S-20 D1 재시작을 물을 필요가 없으면 runmode 다음이 review", () => {
    const s = { ...filled(env(), { apikey: false, telegram: false }), step: "runmode" as const };
    expect(reduce(s, { type: "next" }).step).toBe("review");
  });

  it("S-21 D4 질문 대상이면 runmode → restart → review", () => {
    const s = { ...filled(asking, { apikey: false, telegram: false }), step: "runmode" as const };
    const restart = reduce(s, { type: "next" });
    expect(restart.step).toBe("restart");
    expect(reduce(restart, { type: "next" }).step).toBe("review");
  });

  it.each([
    [env({ installed: true, gatewayRunning: true }), "session", "service"],
    [env({ installed: false, gatewayRunning: true }), "service", "session"],
  ] as const)("S-22 D4 건너뜀은 지금 고른 실행 방식으로 정해진다", (environment, flipped, original) => {
    let s: WizardState = { ...filled(environment, { apikey: false, telegram: false }), step: "runmode" };
    expect(asksRestart(s)).toBe(true);
    s = reduce(s, { type: "set_run_mode", mode: flipped });
    expect(reduce(s, { type: "next" }).step).toBe("review");
    s = reduce(s, { type: "set_run_mode", mode: original });
    expect(reduce(s, { type: "next" }).step).toBe("restart");
  });

  it("S-23 W7 review에서 뒤로 — 질문이 있으면 restart, 없으면 runmode", () => {
    const withQuestion = { ...filled(asking, { apikey: false, telegram: false }), step: "review" as const };
    expect(reduce(withQuestion, { type: "prev" }).step).toBe("restart");
    const without = { ...filled(env(), { apikey: false, telegram: false }), step: "review" as const };
    expect(reduce(without, { type: "prev" }).step).toBe("runmode");
  });

  it("S-24 W7 restart에서 뒤로 runmode, runmode에서 뒤로 telegram_claim 또는 channel", () => {
    const restart = { ...filled(asking, { apikey: false, telegram: true }), step: "restart" as const };
    expect(reduce(restart, { type: "prev" }).step).toBe("runmode");
    const withTelegram = { ...filled(env(), { apikey: false, telegram: true }), step: "runmode" as const };
    expect(reduce(withTelegram, { type: "prev" }).step).toBe("owner_claim");
    const withoutTelegram = { ...filled(env(), { apikey: false, telegram: false }), step: "runmode" as const };
    expect(reduce(withoutTelegram, { type: "prev" }).step).toBe("channel");
  });

  it("S-25 W7 기존 건너뛰기가 그대로다", () => {
    const channel = { ...filled(env(), { apikey: false, telegram: false }), step: "channel" as const };
    expect(reduce(channel, { type: "next" }).step).toBe("runmode");
    const model = { ...filled(env(), { apikey: false, telegram: false }), step: "model" as const };
    expect(reduce(model, { type: "prev" }).step).toBe("provider");
  });

  const configs = [true, false].flatMap((apikey) =>
    [true, false].flatMap((telegram) => [true, false].map((restart) => [apikey, telegram, restart] as const)),
  );

  it.each(configs)("S-26 W7 왕복 불변 apikey=%s telegram=%s restart=%s", (apikey, telegram, restart) => {
    const start = filled(restart ? asking : env({ installed: true }), { apikey, telegram });
    const forward = walk(start, "next", "review");
    expect(forward.at(-1)).toBe("review");
    expect(forward.includes("apikey")).toBe(apikey);
    expect(forward.includes("owner_claim")).toBe(telegram);
    // owner 확인이 도는 구성은 질문 없이 재시작한다 — restart 스텝이 없다.
    expect(forward.includes("restart")).toBe(restart && !telegram);
    expect(new Set(forward).size).toBe(forward.length);
    const back = walk({ ...start, step: "review" }, "prev", "welcome");
    expect(back).toEqual([...forward].reverse());
  });

  it("S-27 D2 기본값은 초깃값일 뿐 — 고른 값이 남는다", () => {
    let s: WizardState = { ...filled(env({ installed: true }), { apikey: false, telegram: false }), step: "runmode" };
    expect(selectedRunMode(s)).toBe("service");
    s = reduce(s, { type: "set_run_mode", mode: "session" });
    s = reduce(reduce(s, { type: "prev" }), { type: "next" });
    expect(s.step).toBe("runmode");
    expect(selectedRunMode(s)).toBe("session");
    s = reduce(s, { type: "set_restart", answer: "keep" });
    expect(s.restartChoice).toBe("keep");
  });

  it("S-27 D2 등록이 없으면 Telegram을 켰을 때만 상시가 기본이다", () => {
    expect(selectedRunMode(filled(env(), { apikey: false, telegram: true }))).toBe("service");
    expect(selectedRunMode(filled(env(), { apikey: false, telegram: false }))).toBe("session");
  });

  it("S-28 인자 없는 createInitialState — 기본 세션, 재시작 질문 없음", () => {
    const s = createInitialState(telegramSetupDescriptor.displayName);
    expect(selectedRunMode(s)).toBe("session");
    expect(asksRestart(s)).toBe(false);
    expect(restartAnswer(s)).toBeUndefined();
  });

  it("S-29 D3 W6 등록할 수 없는 환경에서는 상시로 바꿀 수 없다", () => {
    const no = env({ service: { available: false, reason: "unsupported-platform" } });
    const s = { ...createInitialState(telegramSetupDescriptor.displayName, no), step: "runmode" as const };
    expect(reduce(s, { type: "set_run_mode", mode: "service" })).toBe(s);
    const ok = { ...createInitialState(telegramSetupDescriptor.displayName, env()), step: "runmode" as const };
    expect(selectedRunMode(reduce(ok, { type: "set_run_mode", mode: "service" }))).toBe("service");
  });

  it("S-30 D1 review → applying → done, applying에서는 next·prev를 무시한다", () => {
    const review = { ...filled(env(), { apikey: false, telegram: false }), step: "review" as const };
    const applying = reduce(review, { type: "next" });
    expect(applying.step).toBe("applying");
    expect(reduce(applying, { type: "prev" })).toBe(applying);
    expect(reduce(applying, { type: "next" })).toBe(applying);
    expect(reduce(applying, { type: "apply_done" }).step).toBe("done");
    // 적용 중이 아닐 때의 apply_done은 무시한다.
    expect(reduce(review, { type: "apply_done" })).toBe(review);
  });

  it("S-30 D4 재시작 답은 질문을 받았을 때만 넘어간다", () => {
    const asked = filled(asking, { apikey: false, telegram: false });
    expect(restartAnswer(asked)).toBe("restart");
    expect(restartAnswer(reduce(asked, { type: "set_restart", answer: "keep" }))).toBe("keep");
    expect(restartAnswer(reduce(asked, { type: "set_run_mode", mode: "session" }))).toBeUndefined();
  });

  it("S-32 owner 확인이 돈 setup은 떠 있는 Gateway를 묻지 않고 재시작한다 (같은 토큰 폴링 충돌 409)", () => {
    const s = { ...filled(asking, { apikey: false, telegram: true }), step: "runmode" as const };
    expect(asksRestart(s)).toBe(false);
    expect(restartAnswer(s)).toBe("restart");
    // 사용자가 예전에 "그대로 두기"를 골라 뒀어도 따르지 않는다.
    expect(restartAnswer(reduce(s, { type: "set_restart", answer: "keep" }))).toBe("restart");
    expect(reduce(s, { type: "next" }).step).toBe("secretplace");
  });

  it("S-33 owner 확인이 돈 setup이어도 Gateway가 꺼져 있거나 질문 대상이 아니면 재시작을 넘기지 않는다", () => {
    const off = filled(env({ installed: true, gatewayRunning: false }), { apikey: false, telegram: true });
    expect(restartAnswer(off)).toBeUndefined();
    const sessionVsInstalled = reduce(filled(asking, { apikey: false, telegram: true }), { type: "set_run_mode", mode: "session" });
    expect(restartAnswer(sessionVsInstalled)).toBeUndefined();
  });

  it("S-34 owner 확인을 건너뛴 setup(토큰 유지·owner 있음)은 기존대로 묻는다", () => {
    const s = createInitialState(telegramSetupDescriptor.displayName, 
      asking,
      prefillFromRaw({ channels: { telegram: { enabled: true, botToken: "1:abc", ownerId: 42 } } }, telegramSetupDescriptor),
    );
    expect(asksRestart(s)).toBe(true);
    expect(restartAnswer(s)).toBe("restart");
    expect(restartAnswer(reduce(s, { type: "set_restart", answer: "keep" }))).toBe("keep");
  });

  it("S-31 D1 헤더 번호 — runmode·restart 7, review 8, 전체 8", () => {
    expect(stepProgress("provider")).toEqual([1, 8]);
    expect(stepProgress("channel")).toEqual([6, 8]);
    expect(stepProgress("runmode")).toEqual([7, 8]);
    expect(stepProgress("restart")).toEqual([7, 8]);
    expect(stepProgress("review")).toEqual([8, 8]);
    for (const step of ["welcome", "owner_claim", "applying", "done"] as const) {
      expect(stepProgress(step)).toBeUndefined();
    }
  });

  it("T-2120 키 단계를 건너뛰면 번호와 총수에서 뺀다 — 거치는 단계만 센다", () => {
    const keyless = { selectedProviders: new Set(["claudecode" as const]) };
    const keyed = { selectedProviders: new Set(["anthropic" as const]) };
    expect(stepProgress("provider", keyless)).toEqual([1, 7]);
    expect(stepProgress("model", keyless)).toEqual([2, 7]);
    expect(stepProgress("channel", keyless)).toEqual([5, 7]);
    expect(stepProgress("restart", keyless)).toEqual([6, 7]);
    expect(stepProgress("review", keyless)).toEqual([7, 7]);
    expect(stepProgress("model", keyed)).toEqual([3, 8]);
    expect(stepProgress("review", keyed)).toEqual([8, 8]);
    expect(stepProgress("owner_claim", keyless)).toBeUndefined();
  });
});

// ── 언어 단계 (맨 앞, 번호 없음) ─────────────────────────────────────────

import { STEP_NUMBER, STEP_ORDER, TOTAL_STEPS } from "../../../src/core/setup/wizard-machine.js";

describe("언어 단계", () => {
  it("W-02 맨 앞이고 번호가 없다 — 기존 단계의 번호와 전체 수는 그대로다", () => {
    expect(STEP_ORDER[0]).toBe("language");
    expect(STEP_ORDER[1]).toBe("welcome");
    expect(STEP_ORDER).toEqual([
      "language", "welcome", "provider", "apikey", "model", "tools", "skills", "channel", "owner_claim",
      "runmode", "restart", "secretplace", "review", "applying", "done",
    ]);
    expect(STEP_NUMBER.language).toBeUndefined();
    expect(stepProgress("language")).toBeUndefined();
    expect(TOTAL_STEPS).toBe(8);
    expect(STEP_NUMBER).toEqual({
      provider: 1, apikey: 2, model: 3, tools: 4, skills: 5, channel: 6, runmode: 7, restart: 7, secretplace: 7, review: 8,
    });
  });

  it("W-03 language 에서 next 한 번은 welcome 까지만 간다", () => {
    const welcome = reduce(createInitialState(telegramSetupDescriptor.displayName), { type: "next" });
    expect(welcome.step).toBe("welcome");
    expect(reduce(welcome, { type: "next" }).step).toBe("provider");
  });

  it("W-04 welcome 에서 뒤로 가면 language 이고 고른 언어가 남는다", () => {
    let s = reduce(createInitialState(telegramSetupDescriptor.displayName), { type: "set_language", language: "ko" });
    s = reduce(s, { type: "next" });
    const back = reduce(s, { type: "prev" });
    expect(back.step).toBe("language");
    expect(back.language).toBe("ko");
  });

  it("W-05 language 에서 뒤로는 갈 곳이 없다 — 상태가 그대로다 (취소는 화면이 처리한다)", () => {
    const start = createInitialState(telegramSetupDescriptor.displayName);
    expect(reduce(start, { type: "prev" })).toEqual(start);
  });

  it("W-06 고른 언어는 끝까지 남고 다른 필드를 건드리지 않는다", () => {
    const before = filled(env(), { apikey: true, telegram: false });
    const chosen = reduce(before, { type: "set_language", language: "ko" });
    expect(chosen).toEqual({ ...before, language: "ko" });
    let s = reduce(reduce(chosen, { type: "next" }), { type: "prev" });
    for (let i = 0; i < 30 && s.step !== "review"; i += 1) s = reduce(s, { type: "next" });
    expect(s.step).toBe("review");
    expect(s.language).toBe("ko");
  });
});

describe("owner 확인 (T-1806, PM-31)", () => {
  const TOKEN = "123456:saved";
  const withSaved = (telegram: Record<string, unknown>, environment = env()) =>
    createInitialState(
      telegramSetupDescriptor.displayName,
      environment,
      prefillFromRaw({ channels: { telegram } }, telegramSetupDescriptor),
    );
  const confirmed = (start: WizardState, ownerId = 77) =>
    reduce({ ...start, step: "owner_claim" }, { type: "confirm_channel_owner", ownerId });

  it.each<[string, WizardAction[]]>([
    ["같은 토큰 입력", [{ type: "set_channel_token", token: TOKEN }]],
    ["다른 토큰 입력", [{ type: "set_channel_token", token: "1:other" }]],
    ["끄기", [{ type: "toggle_channel" }]],
    ["껐다 켜기", [{ type: "toggle_channel" }, { type: "toggle_channel" }, { type: "set_channel_token", token: TOKEN }]],
  ])("C3 PM-31 확인한 뒤 %s: owner 와 확인 표시를 지우고 다시 확인하게 한다", (_name, actions) => {
    let s = confirmed(withSaved({ enabled: true, botToken: TOKEN }));
    expect(s).toMatchObject({ ownerConfirmed: true, channel: { ownerId: 77 } });
    for (const action of actions) s = reduce(s, action);
    expect(s.ownerConfirmed).toBe(false);
    expect(s.channel.ownerId).toBeUndefined();
    if (s.channel.enabled) expect(reduce({ ...s, step: "channel" }, { type: "next" }).step).toBe("owner_claim");
  });

  it("C3 PM-31 저장된 owner 도 토큰을 다시 입력하면 지운다", () => {
    const s = reduce(withSaved({ enabled: true, botToken: TOKEN, ownerId: 4242 }), { type: "set_channel_token", token: TOKEN });
    expect(s.channel.ownerId).toBeUndefined();
    expect(reduce({ ...s, step: "channel" }, { type: "next" }).step).toBe("owner_claim");
  });

  it("C4 PM-31 저장된 토큰을 두고 확인한 뒤 뒤로 가면, 버린 사람으로 건너뛰거나 저장하지 않는다", () => {
    let s = confirmed(withSaved({ enabled: true, botToken: TOKEN }));
    expect(s.step).toBe("runmode");
    const steps: WizardStep[] = [];
    for (const type of ["prev", "prev", "next"] as const) {
      s = reduce(s, { type });
      steps.push(s.step);
      expect(s.ownerConfirmed).toBe(false);
      expect(s.channel.ownerId).toBeUndefined();
    }
    expect(steps).toEqual(["owner_claim", "channel", "owner_claim"]);
  });

  it("C5 PM-31 저장된 owner 로 건너뛰었으면 runmode 에서 뒤로 가도 그대로다", () => {
    const channel: WizardState = { ...withSaved({ enabled: true, botToken: TOKEN, ownerId: 4242 }), step: "channel" };
    const runmode = reduce(channel, { type: "next" });
    expect(runmode.step).toBe("runmode");
    const back = reduce(runmode, { type: "prev" });
    expect(back.step).toBe("channel");
    expect(back.channel.ownerId).toBe(4242);
  });

  it.each([true, false])("C6 PM-31 확인했으면 묻지 않고 재시작하고, 나머지 조합은 전과 같다 — Gateway 실행=%s", (gatewayRunning) => {
    const environment = env({ installed: true, gatewayRunning });
    const answer = (s: WizardState) => [asksRestart(s), restartAnswer(s)];
    const forced = gatewayRunning ? [false, "restart"] : [false, undefined];
    const asked = gatewayRunning ? [true, "restart"] : [false, undefined];
    // 저장된 토큰을 두고 owner 만 확인 — 전에는 물었다.
    expect(answer(confirmed(withSaved({ enabled: true, botToken: TOKEN }, environment)))).toEqual(forced);
    // 새 토큰으로 확인
    expect(answer(confirmed(reduce(withSaved({}, environment), { type: "toggle_channel" })))).toEqual(forced);
    // 저장된 owner 로 건너뜀
    expect(answer(withSaved({ enabled: true, botToken: TOKEN, ownerId: 4242 }, environment))).toEqual(asked);
    // 확인해야 하지만 아직 안 함
    expect(answer(withSaved({ enabled: true, botToken: TOKEN }, environment))).toEqual(forced);
    // 채널을 끔
    expect(answer(withSaved({}, environment))).toEqual(asked);
  });
});

describe("T-2118 업체를 바꾸면 옛 업체의 모델을 기본값으로 두지 않는다", () => {
  const at = (selected: WizardState["selectedProviders"], defaultModel: string): WizardState => ({
    ...createInitialState(telegramSetupDescriptor.displayName),
    step: "provider",
    selectedProviders: selected,
    defaultModel,
  });
  const run = (state: WizardState, ...actions: WizardAction[]) => actions.reduce(reduce, state);
  const next: WizardAction = { type: "next" };
  const toggle = (provider: "anthropic" | "claudecode" | "openai"): WizardAction => ({ type: "toggle_provider", provider });

  it("T-2118 키 단계를 건너뛰는 길: 고르지 않은 업체의 저장 모델은 next 에서 비워진다", () => {
    const s = run(at(new Set(["anthropic"]), "claude-sonnet-5-5"), toggle("anthropic"), toggle("claudecode"), next);
    expect(s).toMatchObject({ step: "model", defaultModel: "" });
  });

  it("T-2118 키 단계를 거치는 길도 같다", () => {
    const s = run(at(new Set(["anthropic"]), "claude-sonnet-5-5"), toggle("anthropic"), toggle("openai"), next);
    expect(s).toMatchObject({ step: "apikey", defaultModel: "" });
  });

  it("T-2118 이번에 고른 모델도 돌아가 업체를 바꾸면 비워진다", () => {
    const picked = run(at(new Set(["claudecode"]), ""), next, { type: "set_model", model: "cc-opus" }, next);
    expect(picked).toMatchObject({ step: "tools", defaultModel: "cc-opus" });
    const back = run(picked, { type: "prev" }, { type: "prev" });
    expect(back.step).toBe("provider");
    expect(run(back, toggle("claudecode"), toggle("openai"), next).defaultModel).toBe("");
  });

  it("T-2118 '<업체>:<모델>' 로 적힌 모델도 앞의 업체로 판정한다", () => {
    expect(run(at(new Set(["claudecode"]), "ollama:llama3.1"), next).defaultModel).toBe("");
    expect(run(at(new Set(["ollama"]), "ollama:llama3.1"), next).defaultModel).toBe("ollama:llama3.1");
  });

  it("T-2118 고른 업체의 모델은 목록에 없어도 next 에서 남는다", () => {
    expect(run(at(new Set(["claudecode"]), "cc-retired-model"), next).defaultModel).toBe("cc-retired-model");
  });

  it.each(["sonnet", "unknownvendor:x"])("T-2118 업체를 알 수 없는 이름(%s)은 next 에서 그대로 둔다", (model) => {
    expect(run(at(new Set(["claudecode"]), model), next).defaultModel).toBe(model);
  });

  it("T-2118 업체를 껐다 next 전에 다시 켜면 저장 모델이 남는다", () => {
    const s = run(at(new Set(["claudecode"]), "cc-opus"), toggle("claudecode"), toggle("claudecode"), next);
    expect(s.defaultModel).toBe("cc-opus");
  });

  it("T-2118 여러 업체 중 모델의 업체가 남아 있으면 유지하고, 그 업체만 끄면 비운다", () => {
    const both = at(new Set(["anthropic", "claudecode"]), "claude-sonnet-5-5");
    expect(run(both, next).defaultModel).toBe("claude-sonnet-5-5");
    expect(run(both, toggle("anthropic"), next).defaultModel).toBe("");
  });
});

describe("T-2235 스킬 선택 스텝", () => {
  const at = (step: WizardStep): WizardState => ({ ...filled(env(), { apikey: false, telegram: false }), step });
  const toggle = (s: WizardState, name: string, saved: boolean) => reduce(s, { type: "toggle_skill", name, saved });

  it("T-2235 M1·M2 도구와 채널 사이의 5번 스텝이고, 키 없는 업체면 4번이다", () => {
    expect(STEP_ORDER.indexOf("skills")).toBe(STEP_ORDER.indexOf("tools") + 1);
    expect(STEP_ORDER.indexOf("channel")).toBe(STEP_ORDER.indexOf("skills") + 1);
    expect(stepProgress("skills")).toEqual([5, 8]);
    expect(stepProgress("skills", { selectedProviders: new Set(["claudecode" as const]) })).toEqual([4, 7]);
  });

  it("T-2235 M3 앞뒤 이동이 대칭이고 바꾼 값이 남는다", () => {
    const switched = toggle(reduce(at("tools"), { type: "next" }), "weather", true);
    expect(switched.step).toBe("skills");
    const forward = reduce(switched, { type: "next" });
    expect(forward.step).toBe("channel");
    const back = reduce(forward, { type: "prev" });
    expect(back.step).toBe("skills");
    expect(back.skillSwitches).toEqual({ weather: false });
    expect(reduce(back, { type: "prev" }).step).toBe("tools");
  });

  it("T-2235 M4·M5 저장된 값과 달라진 것만 기록하고, 두 번 누르면 빠진다", () => {
    const off = toggle(at("skills"), "weather", true);
    expect(off.skillSwitches).toEqual({ weather: false });
    expect(toggle(off, "github", false).skillSwitches).toEqual({ weather: false, github: true });
    expect(toggle(off, "weather", true).skillSwitches).toEqual({});
  });
});
