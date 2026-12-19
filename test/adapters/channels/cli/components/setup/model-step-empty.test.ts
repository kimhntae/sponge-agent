/**
 * T-138 D10 — the model step says why Enter does nothing when there is no model to choose (§5 L26): picking only a
 * local server that listed no model left the wizard stuck with no explanation.
 */
import React from "react";
import { renderToString } from "ink";
import { describe, expect, it } from "vitest";
import { ModelStep } from "../../../../../../src/adapters/channels/cli/components/setup/ModelStep.js";
import { setupText } from "../../../../../../src/adapters/channels/cli/components/setup/setup-text.js";
import type { Locale } from "../../../../../../src/contracts/config/locale.js";
import type { ModelProfileEntry } from "../../../../../../src/contracts/gateway/payloads.js";

const noop = () => {};

function draw(locale: Locale, models: ModelProfileEntry[], loading = false): string {
  return renderToString(
    React.createElement(ModelStep, {
      models,
      currentModel: "",
      onSelect: noop,
      onNext: noop,
      onPrev: noop,
      error: null,
      attempted: false,
      loading,
      text: setupText(locale).model,
    }),
    { columns: 140 },
  );
}

const llama: ModelProfileEntry = { profileId: "ollama:llama3.1", provider: "ollama", model: "llama3.1", isDefault: false };

describe("ModelStep — 후보 0개 (T-138 L26)", () => {
  it.each<Locale>(["ko", "en"])("T-138 L26 [%s] 후보 0개면 modelEmpty 한 줄, 1개 이상이면 없음", (locale) => {
    const text = setupText(locale).model;
    const empty = draw(locale, []);
    expect(empty.split(text.modelEmpty).length - 1).toBe(1);
    expect(draw(locale, [llama])).not.toContain(text.modelEmpty);
  });

  it.each<Locale>(["ko", "en"])("T-138 L26 [%s] 목록을 받는 중이면 빈 후보 문구 대신 loading", (locale) => {
    const text = setupText(locale).model;
    const out = draw(locale, [], true);
    expect(out).toContain(text.loading);
    expect(out).not.toContain(text.modelEmpty);
  });
});
