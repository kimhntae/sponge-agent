// T-2057 — OpenAI 호환 서버 중 한도를 빼면 모델 최대치가 된다고 문서로 확인한 업체만 max_tokens 를 보내지 않는다.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { isLocalModelServer, providerDescriptor, type ProviderId } from "../../../../src/contracts/providers/descriptor.js";
import { createProviderRouter } from "../../../../src/app/bootstrap/provider-router.js";
import { PictureRefusalMemory } from "../../../../src/adapters/providers/_common/picture-refusal.js";
import { CredentialMonitor } from "../../../../src/app/security/credential-monitor.js";
import { HookRegistry } from "../../../../src/app/hooks/hook-registry.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { makeTextStream } from "../../../fixtures/mock-openai-stream.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { stubMcp } from "../../../helpers/claudecode-mcp.js";

const create = vi.fn();
vi.mock("openai", () => ({
  default: vi.fn().mockImplementation(function () {
    return { chat: { completions: { create } } };
  }),
}));

async function requestOf(provider: ProviderId): Promise<Record<string, unknown>> {
  const router = createProviderRouter(
    { [provider]: isLocalModelServer(providerDescriptor(provider)) ? true : "k" },
    {
      locale: "ko",
      logger: new InMemoryStructuredLogger(),
      toolPolicy: allowAllPolicy(),
      credentialMonitor: new CredentialMonitor(),
      hookRegistry: new HookRegistry([]),
      mcp: stubMcp(),
      pictureRefusals: new PictureRefusalMemory(),
      claudeCodeFilesDir: "/x/state/cli-files",
      maxOutputTokens: () => undefined,
    },
  );
  await router.execute({
    runId: "r1", sessionId: "s1", attempt: 1, provider, model: "m", history: [], turn: "hello",
    sessionKey: "project:main:test", abortSignal: new AbortController().signal,
  } as unknown as AttemptInput);
  expect(create).toHaveBeenCalledTimes(1);
  return create.mock.calls[0]![0] as Record<string, unknown>;
}

describe("OpenAI 호환 서버의 출력 한도 (T-2057)", () => {
  beforeEach(() => {
    create.mockReset();
    create.mockImplementation(() => makeTextStream(["x"]));
  });

  it("T-2057 C23 ollama 는 한도 칸 없이 보낸다", async () => {
    const request = await requestOf("ollama");
    expect("max_tokens" in request).toBe(false);
    expect("max_completion_tokens" in request).toBe(false);
    expect(request).toMatchObject({ model: "m", stream_options: { include_usage: true } });
  });

  it.each(["openrouter", "deepseek", "groq", "together", "fireworks", "lmstudio", "vllm"] as const)(
    "T-2057 C23 %s 는 확인되지 않아 4096 그대로",
    async (provider) => {
      expect((await requestOf(provider))["max_tokens"]).toBe(4096);
    },
  );
});
