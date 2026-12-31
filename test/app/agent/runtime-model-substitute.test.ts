// T-2403 — 대체 모델이 답하기 시작하면 그 대화에 한 번, 원래 모델이 다시 답하면 한 번 알린다.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import type { AttemptCutOff } from "../../../src/contracts/execution.js";
import { ProviderAuthError } from "../../../src/contracts/providers/auth-failure.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import { ProfileStore } from "../../../src/platform/models/profile-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";
import { makeTempDir } from "../../helpers/temp-dir.js";

const A = "cc-sonnet";
const B = "claude-haiku-4-5";
const C = "gemini-3-pro";
const KEY = "project:main:substitute";
const HANGUL = /[ㄱ-ㅎㅏ-ㅣ가-힣]/;

type Locale = "ko" | "en";
type Shows = "text" | "thinking" | "tool";
/** What a model does when called: throw, end cut off, or (absent) answer. `shows` is put on screen first. */
type Behavior = { readonly fail?: () => Error; readonly cutOff?: AttemptCutOff; readonly shows?: Shows };

const http = (status: number) => Object.assign(new Error(`HTTP ${status} raw-body`), { status });
const loginExpired: Behavior = { fail: () => new ProviderAuthError("OAuth session expired raw-body") };
const limited: Behavior = { fail: () => http(429) };

function setup(options: { locale?: Locale; storePath?: string; list?: () => Promise<string[]>; chain?: string[]; stored?: string } = {}) {
  const storePath = options.storePath ?? path.join(makeTempDir("sponge-substitute-"), "profiles.json");
  const profileStore = new ProfileStore(storePath, { cacheTtlMs: 0 });
  const logger = new InMemoryStructuredLogger();
  const sessionStore = new InMemorySessionStore();
  let defaultModel = options.chain?.[0] ?? A;
  const runtime = new SpongeAgentRuntime({
    sessionStore,
    locale: options.locale ?? "ko",
    logger,
    profileStore,
    isSecretStored: (name) => name === options.stored,
    listModelProfileIds: options.list ?? (async () => options.chain ?? [A, B, C]),
    resolveDefaultModelId: async () => defaultModel,
  });
  const events: RuntimeEvent[] = [];
  runtime.onEvent((event) => events.push(event));

  async function run(behaviors: Record<string, Behavior>, params: { models?: string[]; sessionKey?: string } = {}) {
    const { runId } = runtime.run({
      sessionKey: params.sessionKey ?? KEY,
      message: "m",
      ...(params.models !== undefined ? { models: params.models } : {}),
      async runAttempt({ model, onChunk, onThinkingBlock, onToolCall }) {
        const behavior = behaviors[model];
        if (behavior?.shows === "text") onChunk?.("앞 시도의 글");
        if (behavior?.shows === "thinking") onThinkingBlock?.("생각");
        if (behavior?.shows === "tool") onToolCall?.("t1", "bash", { command: "date" });
        if (behavior?.fail) throw behavior.fail();
        if (behavior?.cutOff) return { assistantText: "", cutOff: behavior.cutOff };
        return { assistantText: "ok" };
      },
    });
    const finished = await runtime.wait(runId);
    const own = events.filter((e) => e.runId === runId);
    const of = (kind: string) => own.flatMap((e) => (e.stream === "notice" && e.data.kind === kind ? [e.data] : []));
    return {
      finished,
      own,
      notices: own.flatMap((e) => (e.stream === "notice" ? [e.data.kind] : [])),
      substituted: of("model.substituted"),
      restored: of("model.restored"),
      failover: of("failover"),
      completed: own.flatMap((e) => (e.stream === "run.completed" ? [e.data] : [])),
      failed: own.flatMap((e) => (e.stream === "run.failed" ? [e.data.message] : [])),
      failoverLogs: logger.snapshot().filter((l) => l.event === "agent.run.failover" && JSON.stringify(l).includes(runId)),
    };
  }

  /** Writes are queued, so a later run waits until the file says the model is cooled down (or not). */
  const cooled = async (model: string, expected = true) =>
    vi.waitFor(() => expect(profileStore.isAvailable(model)).toBe(!expected));
  /** Lifts every cooldown, as time passing would. */
  const liftCooldowns = async () => {
    for (const model of [A, B, C]) {
      profileStore.markSucceeded(model);
    }
    await vi.waitFor(() => expect([A, B, C].every((m) => profileStore.isAvailable(m) && profileStore.getState(m).errorCount === 0)).toBe(true));
  };
  return { runtime, sessionStore, storePath, run, cooled, liftCooldowns, setDefault: (m: string) => { defaultModel = m; } };
}

/** A conversation already told that another model answers in place of A, with no cooldown left. */
async function toldConversation() {
  const s = setup();
  expect((await s.run({ [A]: loginExpired })).substituted).toHaveLength(1);
  await s.cooled(A);
  await s.liftCooldowns();
  return s;
}

function writeOldCooldownFile(): string {
  const storePath = path.join(makeTempDir("sponge-substitute-old-"), "profiles.json");
  fs.writeFileSync(storePath, JSON.stringify({ [A]: { profileId: A, errorCount: 1, cooldownUntil: Date.now() + 3_600_000 } }));
  return storePath;
}

describe("SpongeAgentRuntime — 대체 모델 알림 (T-2403)", () => {
  it("S1 기본 모델이 인증 실패하고 다음 모델이 답하면 완료 전에 한 번 알린다", async () => {
    const run = await setup().run({ [A]: loginExpired });
    expect(run.substituted).toHaveLength(1);
    for (const part of [A, B, "auth"]) expect(run.substituted[0]!.message).toContain(part);
    expect(run.substituted[0]!.severity).not.toBe("info");
    expect(run.failover).toHaveLength(1);
    const at = run.own.findIndex((e) => e.stream === "notice" && e.data.kind === "model.substituted");
    expect(at).toBeLessThan(run.own.findIndex((e) => e.stream === "run.completed"));
  });

  it.each(["ko", "en"] as const)("N8 거절된 것이 보관한 키면 대체 알림도 sponge secret set 을 말한다 (T-2433, %s)", async (locale) => {
    const { run } = setup({ locale, chain: ["claude-sonnet-5-5", C], stored: "provider.anthropic" });
    const { substituted } = await run({ "claude-sonnet-5-5": { fail: () => http(401) } });
    expect(substituted[0]?.message).toContain("sponge secret set provider.anthropic");
    expect(substituted[0]?.message).not.toContain("sponge setup");
  });

  it.each([
    ["ko", A, ["Claude Code", "로그인"]],
    ["en", A, ["Claude Code", "log in"]],
    ["ko", "claude-sonnet-5-5", ["Anthropic", "sponge setup"]],
    ["en", "claude-sonnet-5-5", ["Anthropic", "sponge setup"]],
  ] as const)("S2 인증 실패면 할 일이 붙고, 그 모델로 실패한 실행의 문장과 같다 (%s %s)", async (locale, model, words) => {
    const refused: Behavior = { fail: () => new ProviderAuthError("raw-body") };
    const run = await setup({ locale, chain: [model, C] }).run({ [model]: refused });
    const alone = await setup({ locale, chain: [model] }).run({ [model]: refused });
    const [head, ...rest] = run.substituted[0]!.message.split("\n");
    expect(head).toContain(model);
    expect(rest.join("\n")).toBe(alone.failed[0]);
    for (const word of words) expect(rest.join("\n")).toContain(word);
    expect(run.substituted[0]!.message).not.toContain("raw-body");
    if (locale === "en") expect(run.substituted[0]!.message).not.toMatch(HANGUL);
  });

  it.each(["ko", "en"] as const)("S3 인증이 아닌 실패는 이유 코드만 말한다 (%s)", async (locale) => {
    const message = (await setup({ locale }).run({ [A]: limited })).substituted[0]!.message;
    expect(message).toContain("rate_limit");
    for (const wrong of ["로그인", "log in", "sponge setup", "\n"]) expect(message).not.toContain(wrong);
  });

  it.each(["ko", "en"] as const)("S4 이유를 모르는 옛 쿨다운이면 두 모델 이름만 말한다 (%s)", async (locale) => {
    const run = await setup({ locale, storePath: writeOldCooldownFile() }).run({});
    expect(run.substituted).toHaveLength(1);
    expect(run.failover).toHaveLength(0);
    const message = run.substituted[0]!.message;
    for (const part of [A, B]) expect(message).toContain(part);
    for (const wrong of ["undefined", "(", "{", "로그인", "log in", "sponge setup"]) expect(message).not.toContain(wrong);
    if (locale === "en") expect(message).not.toMatch(HANGUL);
  });

  it("S5 쿨다운 동안 대체 모델이 계속 답해도 다시 알리지 않는다", async () => {
    const s = setup();
    expect((await s.run({ [A]: loginExpired })).substituted).toHaveLength(1);
    await s.cooled(A);
    for (let i = 0; i < 2; i += 1) {
      const next = await s.run({ [A]: loginExpired });
      expect((next.finished as Record<string, unknown>)["attempts"]).toBe(1);
      expect(next.notices).toEqual([]);
    }
  });

  it("S6 대체 모델이 바뀌어도 다시 알리지 않는다", async () => {
    const s = await toldConversation();
    const run = await s.run({ [A]: limited, [B]: limited });
    expect((run.finished as Record<string, unknown>)["modelTrace"]).toEqual([A, B, C]);
    expect(run.notices).toEqual([]);
  });

  it("S7 다른 대화는 첫 시도부터 대체 모델이어도 이유와 할 일을 한 번 듣고, 재시작 뒤에도 이유를 안다", async () => {
    const s = setup();
    await s.run({ [A]: loginExpired });
    await s.cooled(A);
    const other = await s.run({}, { sessionKey: "project:main:other" });
    const reopened = await setup({ storePath: s.storePath }).run({}, { sessionKey: "project:main:third" });
    for (const run of [other, reopened]) {
      expect(run.failover).toHaveLength(0);
      expect(run.substituted).toHaveLength(1);
      for (const part of [A, B, "auth", "Claude Code", "로그인"]) expect(run.substituted[0]!.message).toContain(part);
    }
  });

  it("S8 같은 자리라도 새 대화면 다시 알린다", async () => {
    const s = setup();
    await s.run({ [A]: loginExpired });
    await s.cooled(A);
    const before = s.sessionStore.getSession(KEY)?.sessionId;
    await s.sessionStore.resetSession(KEY);
    expect((await s.run({})).substituted).toHaveLength(1);
    expect(s.sessionStore.getSession(KEY)?.sessionId).not.toBe(before);
  });

  it("S9 원래 모델이 다시 답하면 한 번 알리고, 그 뒤의 대체는 새로 알린다", async () => {
    const s = await toldConversation();
    const back = await s.run({});
    expect(back.notices).toEqual(["model.restored"]);
    expect(back.restored[0]).toMatchObject({ severity: "info" });
    expect(back.restored[0]!.message).toContain(A);
    expect((await s.run({})).notices).toEqual([]);
    expect((await s.run({ [A]: limited })).substituted).toHaveLength(1);
  });

  it("S10 기본 모델을 바꾼 것은 돌아온 것이 아니다", async () => {
    const s = await toldConversation();
    s.setDefault(B);
    expect((await s.run({})).notices).toEqual([]);
    s.setDefault(A);
    expect((await s.run({})).notices).toEqual([]);
  });

  it("S11 다른 모델을 고른 뒤 그 모델이 실패하면 그 모델의 대체로 새로 알린다", async () => {
    const s = await toldConversation();
    const run = await s.run({ [B]: limited, [A]: limited }, { models: [B] });
    expect(run.substituted).toHaveLength(1);
    expect(run.substituted[0]!.message).toContain(B);
    expect(run.substituted[0]!.message).toContain(C);
    expect(run.restored).toHaveLength(0);
  });

  it("S12 고른 모델이 답마다 조용히 실패해도 알림은 첫 실행에만 나간다", async () => {
    const s = setup();
    const first = await s.run({ [A]: loginExpired }, { models: [A] });
    expect(first.notices).toEqual(["failover", "model.substituted"]);
    for (let i = 0; i < 2; i += 1) {
      await s.cooled(A);
      const next = await s.run({ [A]: loginExpired }, { models: [A] });
      expect((next.finished as Record<string, unknown>)["modelTrace"]).toEqual([A, B]);
      expect(next.notices).toEqual([]);
    }
  });

  it("S13 알린 대화의 조용한 실패는 로그에만 남는다", async () => {
    const s = await toldConversation();
    const run = await s.run({ [A]: limited, [B]: { cutOff: "empty" } });
    expect(run.failover).toHaveLength(0);
    expect(run.failoverLogs).toHaveLength(2);
  });

  it.each(["text", "thinking", "tool"] as const)("S14 알린 대화라도 화면에 낸 것(%s)이 있으면 넘어간 이유를 말한다", async (shows) => {
    const s = await toldConversation();
    const run = await s.run({ [A]: { ...limited, shows } });
    expect(run.notices).toEqual(["failover"]);
    const notice = run.own.findIndex((e) => e.stream === "notice");
    const starts = run.own.flatMap((e, i) => (e.stream === "lifecycle" && e.data.phase === "attempt.start" ? [i] : []));
    expect(notice).toBeLessThan(starts[1]!);
  });

  it("S15 글을 내다 끊긴 답도 같은 규칙이다", async () => {
    const s = await toldConversation();
    expect((await s.run({ [A]: { cutOff: "incomplete-stream", shows: "text" } })).notices).toEqual(["failover"]);
  });

  it("S16 이유는 원래 모델이 실패한 이유다", async () => {
    const run = await setup().run({ [A]: loginExpired, [B]: limited });
    expect(run.substituted).toHaveLength(1);
    const message = run.substituted[0]!.message;
    for (const part of [A, C, "auth"]) expect(message).toContain(part);
    for (const wrong of [B, "rate_limit"]) expect(message).not.toContain(wrong);
  });

  it.each([
    ["실패", limited],
    ["빈 답", { cutOff: "empty" } as Behavior],
  ])("S17 ① 대체 모델도 %s 로 끝나면 알리지 않고, 답했을 때 알린다", async (_name, last) => {
    const s = setup({ chain: [A, B] });
    const none = await s.run({ [A]: limited, [B]: last });
    expect([...none.substituted, ...none.restored]).toEqual([]);
    await s.cooled(A);
    await s.liftCooldowns();
    expect((await s.run({ [A]: limited })).substituted).toHaveLength(1);
  });

  it("S17 ② 원래 모델이 빈 답으로 끝나면 돌아온 것이 아니다", async () => {
    const s = setup({ chain: [A, B] });
    await s.run({ [A]: limited });
    await s.cooled(A);
    await s.liftCooldowns();
    // A tool ran, so the empty answer ends the run on A instead of moving on.
    const empty = await s.run({ [A]: { cutOff: "empty", shows: "tool" } });
    expect((empty.finished as Record<string, unknown>)["modelTrace"]).toEqual([A]);
    expect([...empty.substituted, ...empty.restored]).toEqual([]);
    expect((await s.run({})).restored).toHaveLength(1);
  });

  it("S18 후보 목록을 읽지 못하면 새 알림이 없다", async () => {
    const run = await setup({ list: async () => { throw new Error("catalog down"); } }).run({});
    expect((run.finished as Record<string, unknown>)["status"]).toBe("complete");
    expect(run.notices).toEqual([]);
  });

  it("S19 호출자가 후보를 여럿 적었으면 지금처럼 failover 만 알린다", async () => {
    expect((await setup().run({ [A]: limited }, { models: [A, B] })).notices).toEqual(["failover"]);
  });

  it("S20 원래 모델이 처음부터 답하면 알림이 없다", async () => {
    expect((await setup().run({})).notices).toEqual([]);
  });
});

describe("SpongeAgentRuntime — run.completed 의 substituted (T-2408)", () => {
  type Ran = { completed: readonly object[] };
  const expectMarked = (run: Ran, expected: { attempt: number; model: string }) => {
    expect(run.completed).toHaveLength(1);
    expect(run.completed[0]).toMatchObject({ ...expected, substituted: true });
  };
  const expectUnmarked = (run: Ran, expected: { attempt?: number; model?: string } = {}) => {
    expect(run.completed).toHaveLength(1);
    expect(run.completed[0]).toMatchObject(expected);
    expect(run.completed[0]).not.toHaveProperty("substituted");
  };

  it("R1 원래 모델이 처음부터 답하면 칸이 없다", async () => {
    expectUnmarked(await setup().run({}), { attempt: 1, model: A });
  });

  it("R2 쿨다운으로 첫 시도부터 대체 모델이 답하면 알림이 없는 run 에도 매번 실린다", async () => {
    const s = setup();
    await s.run({ [A]: limited });
    await s.cooled(A);
    for (let i = 0; i < 2; i += 1) {
      const next = await s.run({});
      expectMarked(next, { attempt: 1, model: B });
      expect(next.notices).toEqual([]);
    }
  });

  it("R3 재시작 뒤 저장된 쿨다운으로 건너뛴 첫 run 에도 실린다", async () => {
    expectMarked(await setup({ storePath: writeOldCooldownFile() }).run({}), { attempt: 1, model: B });
  });

  it("R4 원래 모델이 돌아오면 칸이 사라진다", async () => {
    const s = setup();
    expectMarked(await s.run({ [A]: limited }), { attempt: 2, model: B });
    await s.cooled(A);
    await s.liftCooldowns();
    expectUnmarked(await s.run({}), { attempt: 1, model: A });
  });

  it("R5 호출자가 후보를 여럿 적었으면 쓰려던 모델이 없으므로 싣지 않는다", async () => {
    expectUnmarked(await setup().run({ [A]: limited }, { models: [A, B] }), { attempt: 2, model: B });
  });

  it("R6 후보 목록에 없는 이름을 골라도 싣지 않는다", async () => {
    expectUnmarked(await setup().run({}, { models: ["not-in-the-list"] }));
  });

  it("R7 후보 목록을 읽지 못하면 싣지 않는다", async () => {
    expectUnmarked(await setup({ list: async () => { throw new Error("catalog down"); } }).run({}));
  });

  it("R8 기본 모델이 쿨다운이어도 고른 모델이 답하면 싣지 않는다", async () => {
    const s = setup();
    await s.run({ [A]: limited });
    await s.cooled(A);
    expectUnmarked(await s.run({}, { models: [B] }), { attempt: 1, model: B });
  });

  it("R9 바꾼 기본 모델이 답하면 싣지 않는다", async () => {
    const s = await toldConversation();
    s.setDefault(B);
    expectUnmarked(await s.run({}), { attempt: 1, model: B });
  });

  it("R10 고른 모델이 실패해 다른 모델이 답하면 싣는다", async () => {
    expectMarked(await setup({ chain: [B, C] }).run({ [B]: limited }, { models: [B] }), { attempt: 2, model: C });
  });

  it("R11 대체 모델이 빈 답으로 끝나도 싣는다 — 알림은 없다", async () => {
    const run = await setup({ chain: [A, B] }).run({ [A]: limited, [B]: { cutOff: "empty" } });
    expectMarked(run, { attempt: 2, model: B });
    expect(run.substituted).toHaveLength(0);
  });

  it("R12 원래 모델이 도구를 돌리고 빈 답으로 끝나면 싣지 않는다", async () => {
    expectUnmarked(await setup().run({ [A]: { cutOff: "empty", shows: "tool" } }), { attempt: 1, model: A });
  });
});
