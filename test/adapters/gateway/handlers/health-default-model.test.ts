/** T-2167 — `status` 의 기본 모델은 대화와 같고, 목록 조회가 늦거나 실패해도 `status` 는 답한다. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGatewayMethodHandlers } from "../../../../src/adapters/gateway/method-handlers.js";
import type { ProfilesAccessor } from "../../../../src/contracts/models/profiles-accessor.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { InMemorySessionStore } from "../../../helpers/in-memory-session-store.js";

const claude = { profileId: "claude-sonnet-5-6", provider: "anthropic", model: "claude-sonnet-5-6" };
const gemini = { profileId: "gemini-3.8-flash", provider: "google", model: "gemini-3.8-flash" };

function statusWith(getProfiles: ProfilesAccessor["getProfiles"]) {
  const logger = new InMemoryStructuredLogger();
  const handlers = buildGatewayMethodHandlers({
    locale: "ko",
    logger,
    agentService: {} as never,
    sessionStore: new InMemorySessionStore(),
    // The start-up list marks another model: it must not be the answer.
    modelProfiles: [{ ...claude, isDefault: true }],
    profilesAccessor: { getProfiles, getContextWindow: () => undefined } as never,
  });
  return { logger, status: () => handlers["status"]!({}) as Promise<Record<string, unknown>> };
}
afterEach(() => vi.useRealTimers());

describe("status.defaultModel (T-2167)", () => {
  it("H1 업체 둘 — 시작 목록의 표시가 아니라 대화의 기본 모델이다", async () => {
    const { status } = statusWith(async () => ({
      profiles: [{ ...claude, isDefault: false }, { ...gemini, isDefault: true }],
      defaultModelMismatch: { matched: true },
    }));
    expect((await status())["defaultModel"]).toBe("gemini-3.8-flash");
  });

  it("H2 목록 조회가 실패하면 칸을 비우고 답하며 경고 1건을 남긴다", async () => {
    const { status, logger } = statusWith(async () => { throw new Error("list down"); });
    const answer = await status();
    expect(answer["ok"]).toBe(true);
    expect(answer["defaultModel"]).toBeUndefined();
    expect(logger.snapshot().filter((e) => e.event === "gateway.status.default-model-unavailable")).toHaveLength(1);
  });

  it("H3 목록 조회가 늦으면 1초만 기다린다 — CLI 의 status 제한(3초)을 넘기지 않는다", async () => {
    vi.useFakeTimers();
    const { status } = statusWith(() => new Promise(() => undefined));
    const answer = status();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await answer).toMatchObject({ ok: true, defaultModel: undefined });
  });
});
