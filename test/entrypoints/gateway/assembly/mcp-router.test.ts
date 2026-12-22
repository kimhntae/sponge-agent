/**
 * T-115 — 등록된 provider 가 0개일 때의 시작 경고. 키 이름이 기술자에서 와도 문장은 그대로다.
 */
import { afterEach, describe, expect, it } from "vitest";
import { assembleMcpAndRouter, noProvidersWarning } from "../../../../src/entrypoints/gateway/assembly/mcp-router.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { TrustClampPolicy } from "../../../../src/app/security/tool-capability-tables.js";
import { CredentialMonitor } from "../../../../src/app/security/credential-monitor.js";
import { HookRegistry } from "../../../../src/app/hooks/hook-registry.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";

const BASE_WARNING =
  "[warn] No API keys found. Set at least one of ANTHROPIC_API_KEY, OPENAI_API_KEY, GOOGLE_API_KEY, OPENROUTER_API_KEY, DEEPSEEK_API_KEY, GROQ_API_KEY, TOGETHER_API_KEY, FIREWORKS_API_KEY, MINIMAX_API_KEY, or KIMI_API_KEY.\n";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/** T-401 — 한국어 설정의 경고. 기대값은 손으로 쓴다(구현과 같은 Intl.ListFormat 으로 만들면 동어반복). */
const KO_WARNING =
  "[warn] API 키가 없습니다. ANTHROPIC_API_KEY, OPENAI_API_KEY, GOOGLE_API_KEY, OPENROUTER_API_KEY, DEEPSEEK_API_KEY, GROQ_API_KEY, TOGETHER_API_KEY, FIREWORKS_API_KEY, MINIMAX_API_KEY 또는 KIMI_API_KEY 중 하나 이상을 설정해 주세요.\n";

async function assemble(env: Record<string, unknown>, locale: "ko" | "en" = "ko"): Promise<string[]> {
  const written: string[] = [];
  const { mcpServer } = await assembleMcpAndRouter(
    {
      env: env as never,
      logger: new InMemoryStructuredLogger(),
      locale,
      injectionScan: undefined as never,
      // The assembly is typed with the layered engine; only its ToolPolicy surface is used here.
      toolPolicy: new TrustClampPolicy() as never,
      hookRegistry: new HookRegistry([]),
      credentialMonitor: new CredentialMonitor(),
      usageAggregator: undefined as never,
      aliasMap: {},
      learnedContextWindows: { learn: () => undefined } as never,
      profilesAccessor: { maxOutputTokens: () => undefined },
      dataLayoutPaths: dataLayout("/tmp/t1884-data"),
      stderr: (text) => written.push(text),
    },
    { sessionExecutor: { get: () => undefined } as never },
  );
  closers.push(() => mcpServer.close());
  return written;
}

describe("T-115 provider 0개 경고", () => {
  it("G1 영어 설정 — 문장은 리팩터 전과 바이트가 같다", () => {
    expect(noProvidersWarning("en")).toBe(BASE_WARNING);
  });

  it("G3 T-401 한국어 설정 — 경고 문장이 한국어, 키 이름은 식별자 그대로", () => {
    const warning = noProvidersWarning("ko");
    expect(warning).toBe(KO_WARNING);
    expect(warning).not.toContain(" or ");
  });

  it("G4 등록 0개 — 설정 언어의 경고가 한 번", async () => {
    expect(await assemble({ providers: {} }, "ko")).toEqual([KO_WARNING]);
    expect(await assemble({ providers: {} }, "en")).toEqual([BASE_WARNING]);
  });

  it("G2 하나라도 등록되면 경고 없음 (두 언어)", async () => {
    expect(await assemble({ providers: { anthropic: "sk-test" } }, "ko")).toEqual([]);
    expect(await assemble({ providers: { anthropic: "sk-test" } }, "en")).toEqual([]);
  });
});
