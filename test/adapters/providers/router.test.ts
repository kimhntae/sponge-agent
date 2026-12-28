import { describe, expect, it, vi } from "vitest";
import { PROVIDER_DESCRIPTORS } from "../../../src/contracts/providers/descriptor.js";
import { unseenPicturesNote } from "../../../src/core/sessions/turn-input.js";
import { ProviderRouter } from "../../../src/adapters/providers/router.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";

function makeInput(provider: string, model: string): AttemptInput {
  return {
    runId: "run-1",
    sessionId: "sess-1",
    attempt: 1,
    provider,
    model,
    history: [], turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
  };
}

describe("ProviderRouter", () => {
  it("미등록 provider면 오류 throw", async () => {
    const router = new ProviderRouter([
      { provider: "openai", executor: async () => ({}) as AttemptOutput },
    ]);
    await expect(router.execute(makeInput("anthropic", "claude-sonnet-5"))).rejects.toThrow(
      "No executor registered for provider: anthropic",
    );
  });

  it("provider 정확 매칭으로 올바른 executor 호출", async () => {
    const output: AttemptOutput = { assistantText: "hello" };
    const router = new ProviderRouter([
      { provider: "anthropic", executor: async () => output },
      { provider: "openai", executor: async () => { throw new Error("wrong executor"); } },
    ]);
    const result = await router.execute(makeInput("anthropic", "claude-sonnet-5"));
    expect(result).toBe(output);
  });

  it("provider='default'이면 첫 번째 route로 fallback", async () => {
    const output: AttemptOutput = { assistantText: "fallback" };
    const router = new ProviderRouter([
      { provider: "anthropic", executor: async () => output },
    ]);
    const result = await router.execute(makeInput("default", "default"));
    expect(result).toBe(output);
  });

  it("동일 provider 중 첫 번째 route만 사용", async () => {
    const called: string[] = [];
    const router = new ProviderRouter([
      {
        provider: "anthropic",
        executor: async () => { called.push("first"); return {} as AttemptOutput; },
      },
      {
        provider: "anthropic",
        executor: async () => { called.push("second"); return {} as AttemptOutput; },
      },
    ]);
    await router.execute(makeInput("anthropic", "claude-sonnet-5"));
    expect(called).toEqual(["first"]);
  });

  it("google provider로 gemini executor 호출", async () => {
    const output: AttemptOutput = { assistantText: "gemini" };
    const router = new ProviderRouter([
      { provider: "openai", executor: async () => { throw new Error("wrong"); } },
      { provider: "google", executor: async () => output },
    ]);
    const result = await router.execute(makeInput("google", "gemini-2.5-flash"));
    expect(result).toBe(output);
  });

  it("providerCount — 등록된 provider가 없으면 0", () => {
    expect(new ProviderRouter([]).providerCount).toBe(0);
  });

  it("providerCount — claudecode 하나만 등록되면 1", () => {
    const router = new ProviderRouter([
      { provider: "claudecode", executor: async () => ({}) as AttemptOutput },
    ]);
    expect(router.providerCount).toBe(1);
  });

  it("providerCount — 여러 개면 등록한 개수", () => {
    const router = new ProviderRouter([
      { provider: "anthropic", executor: async () => ({}) as AttemptOutput },
      { provider: "openai", executor: async () => ({}) as AttemptOutput },
      { provider: "google", executor: async () => ({}) as AttemptOutput },
    ]);
    expect(router.providerCount).toBe(3);
  });
});

describe("ProviderRouter — 고른 경로의 provider: 접두사를 executor 에 넘기기 전에 뗀다 (T-137 D2)", () => {
  function capturing(provider: string, seen: AttemptInput[]) {
    return {
      provider,
      executor: async (input: AttemptInput): Promise<AttemptOutput> => {
        seen.push(input);
        return {} as AttemptOutput;
      },
    };
  }

  it("R1 openrouter 경로에 openrouter:openai/gpt-4o → executor 는 openai/gpt-4o 를 받고 다른 칸은 그대로다", async () => {
    const seen: AttemptInput[] = [];
    const router = new ProviderRouter([capturing("openai", []), capturing("openrouter", seen)]);
    const input = makeInput("openrouter", "openrouter:openai/gpt-4o");
    await router.execute(input);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({ ...input, model: "openai/gpt-4o" });
    expect(input.model).toBe("openrouter:openai/gpt-4o");
  });

  it("R2 openai 경로에 gpt-4o → 그대로 gpt-4o", async () => {
    const seen: AttemptInput[] = [];
    await new ProviderRouter([capturing("openai", seen)]).execute(makeInput("openai", "gpt-4o"));
    expect(seen[0]!.model).toBe("gpt-4o");
  });

  it("R3 default 경로(접두사 없는 이름)는 첫 등록 provider 로 가고 model 은 원문 그대로다", async () => {
    const seen: AttemptInput[] = [];
    const router = new ProviderRouter([capturing("anthropic", seen), capturing("openai", [])]);
    await router.execute(makeInput("default", "some-unknown-model"));
    expect(seen).toHaveLength(1);
    expect(seen[0]!.model).toBe("some-unknown-model");
  });

  it.each([
    ["anthropic", "anthropic:claude-haiku-4-5", "claude-haiku-4-5"],
    ["google", "google:gemini-2.5-flash", "gemini-2.5-flash"],
  ])("R4 %s 경로의 %s → %s", async (provider, raw, expected) => {
    const seen: AttemptInput[] = [];
    await new ProviderRouter([capturing(provider, seen)]).execute(makeInput(provider, raw));
    expect(seen[0]!.model).toBe(expected);
  });

  it("R4b 남의 provider 접두사는 떼지 않는다", async () => {
    const seen: AttemptInput[] = [];
    await new ProviderRouter([capturing("openrouter", seen)]).execute(makeInput("openrouter", "groq:llama-x"));
    expect(seen[0]!.model).toBe("groq:llama-x");
  });

  it("R6 openrouter: 처럼 접두사만 있으면 빈 model 을 그대로 넘기고 오류도 대체값도 없다", async () => {
    const seen: AttemptInput[] = [];
    await new ProviderRouter([capturing("openrouter", seen)]).execute(makeInput("openrouter", "openrouter:"));
    expect(seen[0]!.model).toBe("");
  });
});

describe("ProviderRouter — 사용자 사진 (T-2229)", () => {
  const PICTURES = ["a", "b"].map((id) => ({ mimeType: "image/png" as const, data: id, ref: { id } }));
  const NOTE = unseenPicturesNote(2);

  /** 기술자 그대로 만든 라우터. 받은 입력을 모은다. */
  function routed(only?: string) {
    const got: AttemptInput[] = [];
    const router = new ProviderRouter(
      PROVIDER_DESCRIPTORS.filter((d) => only === undefined || d.id === only).map((d) => ({
        provider: d.id,
        executor: async (input) => {
          got.push(input);
          return {} as AttemptOutput;
        },
        ...(d.takesTurnPictures ? { takesTurnPictures: true as const } : {}),
      })),
    );
    return { router, got };
  }

  it("U1 사진 없는 턴은 모든 provider 에 글자 그대로 가고 콜백이 없다", async () => {
    const { router, got } = routed();
    const onPicturesUnseen = vi.fn();
    for (const { id } of PROVIDER_DESCRIPTORS) await router.execute({ ...makeInput(id, "m"), onPicturesUnseen });
    expect(got.map((i) => i.turn)).toEqual(PROVIDER_DESCRIPTORS.map(() => "hello"));
    expect(onPicturesUnseen).not.toHaveBeenCalled();
  });

  const BLIND = ["minimax", "kimi-coding"];

  it.each(PROVIDER_DESCRIPTORS.map((d) => d.id).filter((id) => !BLIND.includes(id)))("U2 %s 은 두 장을 순서대로 받고 안내가 없다", async (id) => {
    const { router, got } = routed();
    const onPicturesUnseen = vi.fn();
    await router.execute({ ...makeInput(id, "m"), pictures: PICTURES, onPicturesUnseen });
    expect(got[0]).toMatchObject({ turn: "hello", pictures: PICTURES });
    expect(onPicturesUnseen).not.toHaveBeenCalled();
  });

  it.each(BLIND)("U3 %s 에는 사진을 빼고 턴 끝에 안내를 붙인다", async (id) => {
    const { router, got } = routed();
    const onPicturesUnseen = vi.fn();
    await router.execute({ ...makeInput(id, "m"), pictures: PICTURES, onPicturesUnseen });
    expect(got[0]?.pictures).toBeUndefined();
    expect(got[0]?.turn.startsWith("hello")).toBe(true);
    expect(got[0]?.turn.endsWith(NOTE)).toBe(true);
    expect(onPicturesUnseen.mock.calls).toEqual([["model-takes-none"]]);
  });

  it("U4 default 는 풀린 provider 를 따른다", async () => {
    const sees = routed("anthropic");
    await sees.router.execute({ ...makeInput("default", "default"), pictures: PICTURES });
    expect(sees.got[0]).toMatchObject({ turn: "hello", pictures: PICTURES });
    const blind = routed("minimax");
    // U7: 콜백이 없어도 던지지 않고 안내는 붙는다.
    await blind.router.execute({ ...makeInput("default", "default"), pictures: PICTURES });
    expect(blind.got[0]?.pictures).toBeUndefined();
    expect(blind.got[0]?.turn.endsWith(NOTE)).toBe(true);
  });
});
