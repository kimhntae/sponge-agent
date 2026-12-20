/**
 * T-130 C-42 — the key steps follow the order the providers were picked (keyless claudecode has none), and the
 * review screen lists the picked providers by the same rule as before the descriptor-driven wizard.
 */
import React from "react";
import { renderToString } from "ink";
import { describe, expect, it } from "vitest";
import { ReviewStep } from "../../../../../../src/adapters/channels/cli/components/setup/ReviewStep.js";
import { setupText } from "../../../../../../src/adapters/channels/cli/components/setup/setup-text.js";
import type { ProviderId } from "../../../../../../src/contracts/providers/descriptor.js";
import {
  apikeyProviderCount,
  createInitialState,
  currentApikeyProvider,
  reduce,
  type WizardState,
} from "../../../../../../src/core/setup/wizard-machine.js";
import { telegramSetupDescriptor } from "../../../../../../src/adapters/channels/telegram/setup-descriptor.js";

const noop = () => {};

function pickAll(order: ProviderId[]): WizardState {
  let state: WizardState = { ...createInitialState(telegramSetupDescriptor.displayName), step: "provider" };
  for (const provider of order) state = reduce(state, { type: "toggle_provider", provider });
  return state;
}

describe("provider 선택 순서와 키 단계 (C-42)", () => {
  it("C-42 claudecode·anthropic·google 선택 → 키 단계는 anthropic(1/2)·google(2/2), claudecode 는 키 단계 없음", () => {
    let state = reduce(pickAll(["claudecode", "anthropic", "google"]), { type: "next" });
    expect(state.step).toBe("apikey");
    expect(apikeyProviderCount(state)).toBe(2);
    expect([state.apiKeyIndex, currentApikeyProvider(state)]).toEqual([0, "anthropic"]);

    state = reduce(state, { type: "set_api_key", provider: "anthropic", key: "sk-ant-aaa" });
    state = reduce(state, { type: "next" });
    expect(state.step).toBe("apikey");
    expect([state.apiKeyIndex, currentApikeyProvider(state)]).toEqual([1, "google"]);

    state = reduce(state, { type: "set_api_key", provider: "google", key: "AIzaaaa" });
    expect(reduce(state, { type: "next" }).step).toBe("model");
  });

  it("C-42 키 단계 순서는 고른 순서다 — google 을 먼저 고르면 google 이 먼저", () => {
    const state = reduce(pickAll(["google", "claudecode", "anthropic"]), { type: "next" });
    expect(currentApikeyProvider(state)).toBe("google");
  });

  it("C-42 리뷰 화면 Provider: 값은 고른 provider 를 ', ' 로 이은 같은 규칙", () => {
    const state = { ...pickAll(["claudecode", "anthropic", "google"]), step: "review" as const, defaultModel: "claude-x" };
    const out = renderToString(
      React.createElement(ReviewStep, {
        state,
        configPath: "/elsewhere/sponge.config.json",
        onConfirm: noop,
        onPrev: noop,
        text: setupText("ko"),
      }),
      { columns: 100 },
    );
    // T-337: the label follows the language (it was hard-coded English before).
    expect(out).toContain("공급자:        claudecode, anthropic, google");
  });
});
