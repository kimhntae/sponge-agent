import { describe, expect, it, vi } from "vitest";
import { PictureRefusalMemory } from "../../../../src/adapters/providers/_common/picture-refusal.js";
import { forModelSight } from "../../../../src/adapters/providers/_common/turn-pictures.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { unseenPicturesNote } from "../../../../src/core/sessions/turn-input.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";

// T-2230 — 전에 그림을 거부한 모델에는 executor 가 대화를 짓기 전에 사용자 사진을 뺀다.

const PICTURE = { mimeType: "image/png" as const, data: "Qllp", ref: { id: "a" } };

function setup(refused: [string, string] | undefined, pictures: AttemptInput["pictures"]) {
  const refusals = new PictureRefusalMemory();
  if (refused) refusals.remember(...refused);
  const logger = new InMemoryStructuredLogger();
  const unseen = vi.fn();
  const input: AttemptInput = {
    runId: "r1", sessionId: "s1", attempt: 1, provider: "ollama", model: "m", history: [], turn: "뭐야?",
    sessionKey: normalizeStoreSessionKey("project:main:test"), abortSignal: new AbortController().signal, onPicturesUnseen: unseen,
    ...(pictures ? { pictures } : {}),
  };
  return { input, unseen, logger, out: forModelSight(input, { provider: "ollama", model: "m", refusals, logger }) };
}

describe("forModelSight", () => {
  it("C2 거부한 모델 — 사진을 빼고 안내를 붙이고 알린다", () => {
    const t = setup(["ollama", "m"], [PICTURE, PICTURE]);
    expect(t.out.pictures).toBeUndefined();
    expect(t.out.turn).toBe(`뭐야?\n\n${unseenPicturesNote(2)}`);
    expect(t.unseen.mock.calls).toEqual([["model-takes-none"]]);
    expect(t.logger.snapshot()).toMatchObject([{ level: "debug", event: "provider.pictures_as_text", provider: "ollama", model: "m" }]);
    expect(JSON.stringify(t.logger.snapshot())).not.toContain(PICTURE.data);
  });

  it("C3 거부한 적 없거나 다른 모델이 거부했으면 그대로다", () => {
    for (const refused of [undefined, ["ollama", "other"], ["openai", "m"]] as const) {
      const t = setup(refused && [...refused], [PICTURE]);
      expect(t.out).toBe(t.input);
      expect(t.unseen).not.toHaveBeenCalled();
    }
    const { input } = setup(undefined, [PICTURE]);
    expect(forModelSight(input, { provider: "ollama", model: "m" })).toBe(input);
  });

  it("C4 사진이 없는 턴은 거부한 모델이라도 그대로다", () => {
    for (const pictures of [undefined, []]) {
      const t = setup(["ollama", "m"], pictures);
      expect(t.out).toBe(t.input);
      expect(t.unseen).not.toHaveBeenCalled();
    }
  });
});
