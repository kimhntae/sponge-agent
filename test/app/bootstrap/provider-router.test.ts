import { describe, expect, it, vi } from "vitest";

// Executors are faked: a run answers with the provider that handled it (no network).
vi.mock("../../../src/adapters/providers/anthropic/executor.js", () => ({
  AnthropicAttemptExecutor: class { execute = async () => ({ assistantText: "anthropic" }); },
}));
vi.mock("../../../src/adapters/providers/openai/executor.js", () => ({
  OpenAIAttemptExecutor: class { execute = async () => ({ assistantText: "openai" }); },
}));
vi.mock("../../../src/adapters/providers/openai-responses/executor.js", () => ({
  OpenAIResponsesAttemptExecutor: class { execute = async () => ({ assistantText: "openai" }); },
}));
vi.mock("../../../src/adapters/providers/gemini/executor.js", () => ({
  GeminiAttemptExecutor: class { execute = async () => ({ assistantText: "google" }); },
}));
vi.mock("../../../src/adapters/providers/claudecode/executor.js", () => ({
  ClaudeCodeAttemptExecutor: class { execute = async () => ({ assistantText: "claudecode" }); },
}));

import { createProviderRouter } from "../../../src/app/bootstrap/provider-router.js";
import type { ProviderCredentials } from "../../../src/contracts/providers/descriptor.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { TrustClampPolicy } from "../../../src/app/security/tool-capability-tables.js";
import { CredentialMonitor } from "../../../src/app/security/credential-monitor.js";
import { HookRegistry } from "../../../src/app/hooks/hook-registry.js";
import type { AttemptInput } from "../../../src/contracts/execution.js";
import { stubMcp } from "../../helpers/claudecode-mcp.js";
import { PictureRefusalMemory } from "../../../src/adapters/providers/_common/picture-refusal.js";

const deps = () => ({
  locale: "ko" as const,
  logger: new InMemoryStructuredLogger(),
  toolPolicy: new TrustClampPolicy(),
  credentialMonitor: new CredentialMonitor(),
  hookRegistry: new HookRegistry([]),
  mcp: stubMcp(),
  pictureRefusals: new PictureRefusalMemory(),
  claudeCodeFilesDir: "/x/state/cli-files",
  maxOutputTokens: () => undefined,
});

const inputFor = (provider: string) => ({ provider, model: "" }) as unknown as AttemptInput;

describe("S5 app/bootstrap/provider-router — 키가 있는 provider 만 등록한다 (CLAUDE.md Provider 등록)", () => {
  it.each([
    [{}, 0],
    [{ anthropic: "k" }, 1],
    [{ openai: "k" }, 1],
    [{ google: "k" }, 1],
    [{ claudecode: true }, 1],
    [{ anthropic: "k", openai: "k", google: "k", claudecode: true }, 4],
    [{ anthropic: "" }, 0],
  ] as Array<[ProviderCredentials, number]>)("env %j → provider %i 개", (env, count) => {
    expect(createProviderRouter(env, deps()).providerCount).toBe(count);
  });

  it("등록되지 않은 provider 로 실행하면 명시적인 오류를 던진다", async () => {
    const router = createProviderRouter({ anthropic: "k" }, deps());
    await expect(router.execute(inputFor("openai"))).rejects.toThrow("No executor registered for provider: openai");
  });

  it("아무것도 등록되지 않으면 default 도 찾지 못한다", async () => {
    const router = createProviderRouter({}, deps());
    await expect(router.execute(inputFor("default"))).rejects.toThrow("No executor registered for provider: default");
  });
});

// ---------------------------------------------------------------------------
// T-115 — which providers register and where `default` goes. The order of registration is behavior:
// `default` takes the first registered route. Executors are faked so a run reports who handled it.
// ---------------------------------------------------------------------------

describe("T-115 등록 집합과 default 행선지", () => {
  const ALL = ["claudecode", "anthropic", "openai", "google"] as const;
  const handled = async (env: ProviderCredentials, provider: string) =>
    (await createProviderRouter(env, deps()).execute(inputFor(provider))).assistantText;
  const registered = async (env: ProviderCredentials) => {
    const router = createProviderRouter(env, deps());
    const out: string[] = [];
    for (const provider of ALL) {
      try {
        await router.execute(inputFor(provider));
        out.push(provider);
      } catch (error) {
        expect(String(error)).toContain(`No executor registered for provider: ${provider}`);
      }
    }
    return out;
  };

  it.each([
    [{}, []],
    [{ anthropic: "k" }, ["anthropic"]],
    [{ openai: "k", google: "k" }, ["openai", "google"]],
    [{ anthropic: "k", openai: "k", google: "k" }, ["anthropic", "openai", "google"]],
    [{ claudecode: true }, ["claudecode"]],
    [{ anthropic: "k", openai: "k", google: "k", claudecode: true }, [...ALL]],
  ] as Array<[ProviderCredentials, string[]]>)("R1 env %j → 등록 %j", async (env, expected) => {
    expect(await registered(env)).toEqual(expected);
  });

  it("R2 넷 다 켜지면 default 는 claudecode", async () => {
    expect(await handled({ anthropic: "k", openai: "k", google: "k", claudecode: true }, "default"))
      .toBe("claudecode");
  });

  it("R3 claudecode 가 꺼지면 default 는 anthropic, anthropic 도 없으면 openai", async () => {
    expect(await handled({ anthropic: "k", openai: "k", google: "k" }, "default")).toBe("anthropic");
    expect(await handled({ openai: "k", google: "k" }, "default")).toBe("openai");
  });

  it("R4 이름을 댄 provider 는 그 executor 로 간다", async () => {
    expect(await handled({ anthropic: "k", openai: "k", google: "k", claudecode: true }, "google"))
      .toBe("google");
  });
});

describe("T-130 C-22 default 행선지", () => {
  const handled = async (env: ProviderCredentials) =>
    (await createProviderRouter(env, deps()).execute(inputFor("default"))).assistantText;

  it("C-22 넷 다 켬 → default claudecode / openai·google 만 → default openai", async () => {
    expect(await handled({ anthropic: "k", openai: "k", google: "k", claudecode: true })).toBe("claudecode");
    expect(await handled({ openai: "k", google: "k" })).toBe("openai");
  });
});

describe("T-138 L2 default 행선지 — 로컬 서버는 default 를 가로채지 않는다", () => {
  const handled = async (env: ProviderCredentials) =>
    (await createProviderRouter(env, deps()).execute(inputFor("default"))).assistantText;

  it("T-138 L2 anthropic 키 + ollama 켜짐 → default 는 main 과 같은 anthropic / ollama 만 켜짐 → ollama 가 유일 등록·default", async () => {
    expect(await handled({ anthropic: "k", ollama: true })).toBe("anthropic");
    expect(await handled({ anthropic: "k", openai: "k", google: "k", claudecode: true, ollama: true })).toBe("claudecode");
    const only = createProviderRouter({ ollama: true }, deps());
    expect(only.providerCount).toBe(1);
    // The faked openai-chat executor answers "openai": the only registered route is the one `default` takes.
    expect((await only.execute(inputFor("default"))).assistantText).toBe("openai");
    expect((await only.execute(inputFor("ollama"))).assistantText).toBe("openai");
  });
});
