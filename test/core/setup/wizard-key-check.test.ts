// T-2119 — 키 확인의 답은 그 키 단계에서 그 키를 아직 확인 중일 때만 화면을 옮긴다.
import { describe, expect, it } from "vitest";
import type { ProviderId } from "../../../src/contracts/providers/descriptor.js";
import {
  createInitialState,
  currentApikeyProvider,
  isKeyKept,
  reduce,
  validateStep,
  type KeyCheckResult,
  type WizardAction,
  type WizardState,
} from "../../../src/core/setup/wizard-machine.js";

const RESULTS: readonly KeyCheckResult[] = ["accepted", "rejected", "unconfirmed"];
const apply = (state: WizardState, ...actions: WizardAction[]): WizardState => actions.reduce(reduce, state);
const setKey = (provider: ProviderId, key: string): WizardAction => ({ type: "set_api_key", provider, key });
const START: WizardAction = { type: "key_check_started" };
const answer = (provider: ProviderId, key: string, result: KeyCheckResult): WizardAction => ({ type: "key_checked", provider, key, result });

/** On the first key step with these providers picked, in this order. */
function keyStep(...providers: ProviderId[]): WizardState {
  let state: WizardState = { ...createInitialState("Telegram"), step: "provider" };
  for (const provider of providers) state = reduce(state, { type: "toggle_provider", provider });
  return reduce(state, { type: "next" });
}
const checking = (key = "k1", ...providers: ProviderId[]): WizardState =>
  apply(keyStep(...(providers.length > 0 ? providers : (["anthropic"] as ProviderId[]))), setKey(providers[0] ?? "anthropic", key), START);

describe("위자드의 키 확인 상태 (T-2119)", () => {
  it("M1 확인을 시작하면 같은 단계에서 checking 이다", () => {
    expect(checking()).toMatchObject({ step: "apikey", keyCheck: { kind: "checking", provider: "anthropic" } });
  });

  it("M2 accepted 면 다음 단계로 가고 남는 것이 없다", () => {
    const state = reduce(checking(), answer("anthropic", "k1", "accepted"));
    expect(state.step).toBe("model");
    expect(state).not.toHaveProperty("keyCheck");
  });

  it("M3 rejected 면 그 자리에서 키가 비고 업체 이름이 든 이유로 막히며, 새 키를 넣으면 다시 확인할 수 있다", () => {
    const state = reduce(checking(), answer("anthropic", "k1", "rejected"));
    expect(state.step).toBe("apikey");
    expect(state.apiKeys.anthropic ?? "").toBe("");
    expect(validateStep(state)).toContain("Anthropic");
    expect(reduce(state, { type: "next" }).step).toBe("apikey");

    const again = reduce(state, setKey("anthropic", "k2"));
    expect(validateStep(again)).toBeNull();
    expect(apply(again, START, answer("anthropic", "k2", "accepted")).step).toBe("model");
  });

  it("M4 unconfirmed 면 다음 단계로 가고 경고가 그 업체를 가리키며, 움직이면 사라진다", () => {
    const state = reduce(checking(), answer("anthropic", "k1", "unconfirmed"));
    expect(state).toMatchObject({ step: "model", keyCheck: { kind: "unconfirmed", provider: "anthropic" } });
    expect(state.apiKeys.anthropic).toBe("k1");
    const onward = apply(state, { type: "set_model", model: "m" }, { type: "next" });
    expect(onward.step).toBe("tools");
    expect(onward).not.toHaveProperty("keyCheck");
    const back = reduce(state, { type: "prev" });
    expect(back.step).toBe("apikey");
    expect(back).not.toHaveProperty("keyCheck");
  });

  it("M5 확인 중의 next 는 아무것도 하지 않는다", () => {
    const state = checking();
    expect(reduce(state, { type: "next" })).toEqual(state);
  });

  it.each(RESULTS)("M6 확인 중에 돌아갔으면 늦은 %s 는 버린다", (result) => {
    const left = reduce(checking(), { type: "prev" });
    expect(left.step).toBe("provider");
    expect(reduce(left, answer("anthropic", "k1", result))).toEqual(left);
  });

  it.each(RESULTS)("M7 다른 키를 확인 중이면 옛 키의 %s 는 버린다", (result) => {
    const state = apply(checking("k1"), { type: "prev" }, { type: "next" }, setKey("anthropic", "k2"), START);
    expect(state.keyCheck?.kind).toBe("checking");
    expect(reduce(state, answer("anthropic", "k1", result))).toEqual(state);
  });

  it.each(RESULTS)("M8 다음 업체를 확인 중이면 키가 같아도 앞 업체의 %s 는 버린다", (result) => {
    const state = apply(checking("same", "anthropic", "google"), answer("anthropic", "same", "accepted"), setKey("google", "same"), START);
    expect(currentApikeyProvider(state)).toBe("google");
    expect(state.keyCheck).toEqual({ kind: "checking", provider: "google" });
    expect(reduce(state, answer("anthropic", "same", result))).toEqual(state);
  });

  it("M9 저장된 키가 거절되면 그 키로 넘어가지 못하고, 다른 업체의 저장된 키는 그대로다", () => {
    const start = keyStep("anthropic", "google");
    const saved: WizardState = {
      ...start,
      apiKeys: { anthropic: "saved-a", google: "saved-g" },
      keptSecrets: { ...start.keptSecrets, apiKeys: new Set<ProviderId>(["anthropic", "google"]) },
    };
    const state = apply(saved, START, answer("anthropic", "saved-a", "rejected"));
    expect(state.step).toBe("apikey");
    expect(isKeyKept(state, "anthropic")).toBe(false);
    expect(state.apiKeys).toEqual({ google: "saved-g" });
    expect(isKeyKept(state, "google")).toBe(true);
    expect(reduce(state, { type: "next" })).toEqual(state);
  });

  it("M10 빈 키는 전과 같은 이유로 막히고 확인을 시작하지 않는다", () => {
    const state = keyStep("anthropic");
    const reason = validateStep(state);
    expect(reason).not.toBeNull();
    expect(reason).not.toContain("Anthropic");
    expect(reduce(state, START)).toEqual(state);
  });
});
