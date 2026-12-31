// T-2430 G5·G6·G8 — 보관한 키를 못 읽어 끝난 시도: 쿨다운 없이 다른 업체로 가고, 없으면 키체인을 풀라고 말한다.
import { describe, expect, it } from "vitest";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import { ProviderKeyUnreadableError } from "../../../src/contracts/providers/key-unreadable.js";
import { classifyError } from "../../../src/core/models/failover.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { ProfileStore } from "../../../src/platform/models/profile-store.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

const CLAUDE = "claude-sonnet-5-5";
const GEMINI = "gemini-3-pro";

async function run(locale: "ko" | "en", models: string[], failing: Record<string, () => Error>) {
  const cooled: string[] = [];
  const profileStore = {
    sortByAvailability: (ids: string[]) => ids,
    markSucceeded: () => undefined,
    markFailure: (_id: string, reason: string) => cooled.push(reason),
    isAvailable: () => true,
  } as unknown as ProfileStore;
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale, profileStore, logger: new InMemoryStructuredLogger() });
  const events: RuntimeEvent[] = [];
  runtime.onEvent((event) => events.push(event));
  const tried: string[] = [];
  const { runId } = runtime.run({
    message: "m",
    models,
    async runAttempt(input) {
      tried.push(input.model);
      const error = failing[input.model];
      if (error) throw error();
      return { assistantText: "ok" };
    },
  });
  const result = (await runtime.wait(runId)) as { status?: string };
  return { result, tried, cooled, failed: events.flatMap((e) => (e.stream === "run.failed" ? [e.data] : [])) };
}

const unreadable = () => new ProviderKeyUnreadableError("Anthropic");

describe("보관한 키를 못 읽은 run (T-2430)", () => {
  it("G5 다음 업체가 답하며, 쿨다운이 없다", async () => {
    const r = await run("ko", [CLAUDE, GEMINI], { [CLAUDE]: unreadable });
    expect([r.tried, r.cooled, r.failed]).toEqual([[CLAUDE, GEMINI], [], []]);
  });

  it.each([
    ["ko", /키체인/, /다시 넣/],
    ["en", /keychain/i, /enter .*again|re-enter/i],
  ] as const)("G6 다른 업체가 없으면 푸는 법을 말하고 다시 넣으라고 하지 않는다 (%s)", async (locale, says, never) => {
    const r = await run(locale, [CLAUDE], { [CLAUDE]: unreadable });
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]?.message).toMatch(says);
    expect(r.failed[0]?.message).not.toMatch(never);
    expect(r.cooled).toEqual([]);
  });

  it("G8 업체가 401 로 거절한 것은 지금처럼 auth 와 쿨다운이다", async () => {
    const refused = () => Object.assign(new Error("HTTP 401"), { status: 401 });
    expect([classifyError(unreadable()), classifyError(refused())]).toEqual(["key_unreadable", "auth"]);
    expect((await run("ko", [CLAUDE], { [CLAUDE]: refused })).cooled).toEqual(["auth"]);
  });
});
