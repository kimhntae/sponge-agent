/**
 * T-2229 — 런타임이 턴의 사진을 한 번 읽어 모든 시도에 넘기고, 못 본 것은 답한 시도가 못 봤을 때만 한 번 알린다.
 * 시도는 진짜 `ProviderRouter` 를 지난다 — `anthropic:…` 은 사진을 받고 `openai:…` 는 받지 않는다.
 */
import { describe, expect, it, vi } from "vitest";
import { ProviderRouter } from "../../../src/adapters/providers/router.js";
import { CompactionManager } from "../../../src/app/compaction/compaction-manager.js";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { runtimeText } from "../../../src/app/agent/runtime-text.js";
import type { AttemptInput, AttemptOutput, PicturesUnseenReason } from "../../../src/contracts/execution.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import type { TurnPictureStore } from "../../../src/contracts/sessions/turn-picture.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { unseenPicturesNote } from "../../../src/core/sessions/turn-input.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

const KEY = "project:main:pictures";
const REFS = [{ id: "one" }, { id: "two" }];
const DATA: Record<string, string> = { one: "Ynl0ZXMtb25l", two: "Ynl0ZXMtdHdv" };
const TEXT = runtimeText("ko");

type Answer = (input: AttemptInput) => AttemptOutput | Promise<AttemptOutput>;
const ok: Answer = () => ({ assistantText: "답" });
const overloaded: Answer = () => {
  throw new Error("provider overloaded");
};

function setup(answers: Answer[], read?: TurnPictureStore["read"], extra: Partial<ConstructorParameters<typeof SpongeAgentRuntime>[0]> = {}) {
  const reads = vi.fn(read ?? (async (_key, ref) => ({ mimeType: "image/png" as const, data: DATA[ref.id]! })));
  const logger = new InMemoryStructuredLogger();
  const runtime = new SpongeAgentRuntime({
    sessionStore: new InMemorySessionStore(),
    locale: "ko",
    logger,
    turnPictures: { read: reads },
    ...extra,
  });
  const seen: AttemptInput[] = [];
  const executor = async (input: AttemptInput) => {
    seen.push(input);
    return answers.shift()!(input);
  };
  const router = new ProviderRouter([
    { provider: "anthropic", executor, takesTurnPictures: true },
    { provider: "openai", executor },
  ]);
  const events: RuntimeEvent[] = [];
  runtime.onEvent((event) => events.push(event));
  const run = async (models: string[], message = "[사진 2장] 뭐야?", pictures: typeof REFS = REFS) => {
    const { runId } = runtime.run({
      sessionKey: KEY,
      message,
      models,
      maxAttempts: models.length,
      runAttempt: router.execute,
      ...(pictures.length > 0 ? { pictures } : {}),
    });
    await runtime.wait(runId);
    return runId;
  };
  const notices = () => events.flatMap((e) => (e.stream === "notice" && e.data.kind.startsWith("pictures.") ? [e.data.message] : []));
  return { runtime, reads, logger, seen, events, run, notices };
}
const dataOf = (input: AttemptInput | undefined) => input?.pictures?.map((p) => p.data);

describe("런타임 — 턴의 사진 (T-2229)", () => {
  it("N1 못 보는 provider 가 답하면 답이 끝난 뒤 알림 한 번", async () => {
    const t = setup([ok]);
    await t.run(["openai:m"]);
    expect(t.notices()).toEqual([TEXT.picturesUnseen("openai:m")]);
    const at = (test: (e: RuntimeEvent) => boolean) => t.events.findIndex(test);
    const answered = at((e) => e.stream === "assistant");
    expect(answered).toBeGreaterThanOrEqual(0);
    expect(at((e) => e.stream === "notice")).toBeGreaterThan(answered);
  });

  it("N2 못 보는 후보 둘 — 알림은 run 에 한 번, 모델 안내는 시도마다 한 번", async () => {
    const t = setup([overloaded, ok]);
    await t.run(["openai:a", "openai:b"]);
    expect(t.notices()).toEqual([TEXT.picturesUnseen("openai:b")]);
    expect(t.seen.map((i) => i.turn.split(unseenPicturesNote(2)).length - 1)).toEqual([1, 1]);
  });

  it("N3 한 장을 읽지 못하면 읽은 장은 가고, 로그·알림·모델 안내가 있다", async () => {
    const t = setup([ok], async (_key, ref) => (ref.id === "one" ? undefined : { mimeType: "image/png", data: DATA["two"]! }));
    await t.run(["anthropic:m"]);
    expect(dataOf(t.seen[0])).toEqual([DATA["two"]]);
    expect(t.seen[0]!.turn.endsWith(unseenPicturesNote(1))).toBe(true);
    expect(t.logger.snapshot().filter((r) => r.event === "agent.run.picture_unreadable")).toHaveLength(1);
    expect(t.notices()).toEqual([TEXT.picturesUnreadable]);
  });

  it("N4 모두 읽지 못해도 글만으로 답하고, 못 보는 provider 의 알림이 겹치지 않는다", async () => {
    const t = setup([ok], async () => {
      throw new Error("EACCES");
    });
    const runId = await t.run(["openai:m"]);
    expect((await t.runtime.wait(runId)).status).toBe("complete");
    expect(t.seen[0]!.pictures).toBeUndefined();
    expect(t.seen[0]!.turn.endsWith(unseenPicturesNote(2))).toBe(true);
    expect(t.notices()).toEqual([TEXT.picturesUnreadable]);
  });

  it("N5 failover 뒤에도 같은 바이트가 가고 보관소는 장마다 한 번만 읽는다", async () => {
    const t = setup([overloaded, ok]);
    await t.run(["anthropic:a", "anthropic:b"]);
    expect(t.seen.map(dataOf)).toEqual([[DATA["one"], DATA["two"]], [DATA["one"], DATA["two"]]]);
    expect(t.reads).toHaveBeenCalledTimes(2);
    expect(t.notices()).toEqual([]);
  });

  it("N6 못 본 후보가 실패하고 본 후보가 답하면 알리지 않는다", async () => {
    const t = setup([overloaded, ok]);
    await t.run(["openai:a", "anthropic:b"]);
    expect(dataOf(t.seen[1])).toEqual([DATA["one"], DATA["two"]]);
    expect(t.seen[1]!.turn).not.toContain(unseenPicturesNote(2));
    expect(t.notices()).toEqual([]);
  });

  it("N6b 본 후보가 실패하고 못 보는 후보가 답하면 알린다", async () => {
    const t = setup([overloaded, ok]);
    await t.run(["anthropic:a", "openai:b"]);
    expect(t.notices()).toEqual([TEXT.picturesUnseen("openai:b")]);
  });

  it("N6c 실패로 끝난 run 에는 알리지 않는다", async () => {
    const t = setup([overloaded]);
    await t.run(["openai:a"]);
    expect(t.events.some((e) => e.stream === "run.failed")).toBe(true);
    expect(t.notices()).toEqual([]);
  });

  it("F2 사진을 받는 provider 의 모델이 거부하고 글로 답하면 한 번 알리고, 거부한 뒤 실패해 다음 후보가 보고 답하면 알리지 않는다 (T-2230)", async () => {
    const refusing = (then: typeof ok): typeof ok => (input) => {
      input.onPicturesUnseen?.("model-takes-none");
      return then(input);
    };
    const answered = setup([refusing(ok)]);
    await answered.run(["anthropic:a"]);
    expect(answered.notices()).toEqual([TEXT.picturesUnseen("anthropic:a")]);

    const failedOver = setup([refusing(overloaded), ok]);
    await failedOver.run(["anthropic:a", "anthropic:b"]);
    expect(failedOver.notices()).toEqual([]);
  });

  const REASONS: PicturesUnseenReason[] = ["model-takes-none", "refused-this-time"];
  const OTHER: Record<PicturesUnseenReason, PicturesUnseenReason> = {
    "model-takes-none": "refused-this-time",
    "refused-this-time": "model-takes-none",
  };
  const lineOf = (reason: PicturesUnseenReason, model: string, text = TEXT) =>
    reason === "model-takes-none" ? text.picturesUnseen(model) : text.picturesNotDelivered(model);
  const unseenThen = (reason: PicturesUnseenReason, then: Answer): Answer => (input) => {
    input.onPicturesUnseen?.(reason);
    return then(input);
  };

  it.each(REASONS.flatMap((reason) => (["ko", "en"] as const).map((locale) => [reason, locale] as const)))(
    "T-2258 K8 이유 %s(%s)의 알림이 답 뒤에 한 번, kind 는 pictures.unseen",
    async (reason, locale) => {
      const t = setup([unseenThen(reason, ok)], undefined, { locale });
      await t.run(["anthropic:a"]);
      expect(t.notices()).toEqual([lineOf(reason, "anthropic:a", runtimeText(locale))]);
      expect(t.events.flatMap((e) => (e.stream === "notice" ? [e.data.kind] : []))).toEqual(["pictures.unseen"]);
      expect(t.events.findIndex((e) => e.stream === "notice")).toBeGreaterThan(t.events.findIndex((e) => e.stream === "assistant"));
    },
  );

  it.each(REASONS)("T-2258 K9 실패한 후보의 이유 %s 는 다음 후보로 새지 않는다", async (reason) => {
    const t = setup([unseenThen(reason, overloaded), unseenThen(OTHER[reason], ok)]);
    await t.run(["anthropic:a", "anthropic:b"]);
    expect(t.notices()).toEqual([lineOf(OTHER[reason], "anthropic:b")]);
  });

  it("T-2258 K10 못 전한 후보가 실패하고 다음 후보가 보고 답하면 알리지 않는다", async () => {
    const t = setup([unseenThen("refused-this-time", overloaded), ok]);
    await t.run(["anthropic:a", "anthropic:b"]);
    expect(t.notices()).toEqual([]);
  });

  it("T-2258 K11 이번만 전하지 못한 문구는 모델의 능력을 말하지 않는다", () => {
    expect(TEXT.picturesNotDelivered("openai:m")).toBe("이번 사진은 답한 모델(openai:m)에 전하지 못했습니다 — 글만 보고 답했습니다");
    expect(runtimeText("en").picturesNotDelivered("openai:m")).toBe(
      "This time the pictures could not be delivered to the model that answered (openai:m) — it answered from the text alone",
    );
  });

  /** 같은 후보의 첫 호출이 `first` 를 싣고 문맥 초과로 실패한 뒤, 압축한 재시도가 `retry` 로 답한다. */
  async function compacted(first: PicturesUnseenReason, retry: Answer) {
    const summarise = vi.fn(async () => [{ role: "assistant" as const, content: "요약" }]);
    const overflow: Answer = () => {
      throw new Error("context length exceeded");
    };
    const t = setup([ok, unseenThen(first, overflow), retry], undefined, {
      compactionManager: new CompactionManager({ strategy: { summarise } }),
    });
    await t.run(["anthropic:m"], `이전 말 ${"가".repeat(4000)}`, []);
    const runId = await t.run(["anthropic:m"]);
    expect((await t.runtime.wait(runId)).status).toBe("complete");
    expect(t.seen.slice(1).map(dataOf)).toEqual([[DATA["one"], DATA["two"]], [DATA["one"], DATA["two"]]]);
    expect(summarise).toHaveBeenCalled();
    return t;
  }

  it.each(REASONS)("T-2258 K13 압축 뒤 재시도가 사진을 보고 답하면 앞 호출의 %s 는 알리지 않는다", async (reason) => {
    const t = await compacted(reason, ok);
    expect(t.notices()).toEqual([]);
  });

  it.each(REASONS)("T-2258 K14 압축 뒤 재시도도 못 전하면 재시도의 이유로 알린다 (첫 호출 %s)", async (reason) => {
    const t = await compacted(reason, unseenThen(OTHER[reason], ok));
    expect(t.notices()).toEqual([lineOf(OTHER[reason], "anthropic:m")]);
  });

  it("N7 넘쳐서 압축한 뒤의 재시도에도 사진이 있고, 압축에는 바이트가 가지 않는다", async () => {
    const summarized: string[] = [];
    const t = setup(
      [
        ok,
        () => {
          throw new Error("context length exceeded");
        },
        ok,
      ],
      undefined,
      {
        compactionManager: new CompactionManager({
          strategy: {
            summarise: async (entries) => {
              summarized.push(JSON.stringify(entries));
              return [{ role: "assistant", content: "요약" }];
            },
          },
        }),
      },
    );
    await t.run(["anthropic:m"], `이전 말 ${"가".repeat(4000)}`, []);
    await t.run(["anthropic:m"]);
    const attempts = t.seen.slice(1);
    expect(attempts.length).toBeGreaterThanOrEqual(2);
    for (const input of attempts) expect(dataOf(input)).toEqual([DATA["one"], DATA["two"]]);
    expect(summarized.join()).not.toContain(DATA["one"]);
  });

  it("N8·N9 기록에는 id 와 글만 남고, 다음 턴은 글로만 이어진다", async () => {
    const t = setup([ok, ok]);
    const runId = await t.run(["anthropic:m"]);
    const lines = t.runtime.getSessionTranscript(normalizeStoreSessionKey(KEY));
    expect(lines[0]).toMatchObject({ role: "user", text: "[사진 2장] 뭐야?", pictures: REFS });
    const { abortController: _a, waiters: _w, ...record } = t.runtime.runStore.getRecord(runId)!;
    for (const kept of [JSON.stringify(lines), JSON.stringify({ ...record, timeoutHandle: null })]) expect(kept).not.toContain(DATA["one"]);

    await t.run(["anthropic:m"], "그럼 이건?", []);
    expect(t.seen[1]!.pictures).toBeUndefined();
    expect(t.seen[1]!.history).toEqual([
      { role: "user", content: "[사진 2장] 뭐야?" },
      { role: "assistant", content: "답" },
    ]);
    expect("pictures" in t.runtime.getSessionTranscript(normalizeStoreSessionKey(KEY))[2]!).toBe(false);
  });
});
