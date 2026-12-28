/**
 * T-115 — provider 등록이 if 체인에서 기술자 + 등록 매핑으로 옮겨져도 executor 가 받는 인자는 같다.
 *
 * executor 모듈을 가짜로 바꿔 생성자 인자를 잡는다. F 계열은 `createProviderRouter` 를 거쳐 부르므로
 * 리팩터 전 코드에서도 같은 기대값으로 통과한다(특성 테스트).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const constructed = vi.hoisted(() => [] as Array<{ provider: string; options: Record<string, unknown>; family?: string }>);

vi.mock("../../../src/adapters/providers/anthropic/executor.js", () => ({
  AnthropicAttemptExecutor: class {
    execute = async () => ({ assistantText: "anthropic" });
    constructor(options: Record<string, unknown>) { constructed.push({ provider: "anthropic", options }); }
  },
}));
vi.mock("../../../src/adapters/providers/openai/executor.js", () => ({
  OpenAIAttemptExecutor: class {
    execute = async () => ({ assistantText: "openai" });
    constructor(options: Record<string, unknown>) { constructed.push({ provider: "openai", options }); }
  },
}));
vi.mock("../../../src/adapters/providers/openai-responses/executor.js", () => ({
  OpenAIResponsesAttemptExecutor: class {
    execute = async () => ({ assistantText: "openai-responses" });
    constructor(options: Record<string, unknown>) { constructed.push({ provider: "openai", options, family: "openai-responses" }); }
  },
}));
vi.mock("../../../src/adapters/providers/gemini/executor.js", () => ({
  GeminiAttemptExecutor: class {
    execute = async () => ({ assistantText: "google" });
    constructor(options: Record<string, unknown>) { constructed.push({ provider: "google", options }); }
  },
}));
vi.mock("../../../src/adapters/providers/claudecode/executor.js", () => ({
  ClaudeCodeAttemptExecutor: class {
    execute = async () => ({ assistantText: "claudecode" });
    constructor(options: Record<string, unknown>) { constructed.push({ provider: "claudecode", options }); }
  },
}));

import { createProviderRouter } from "../../../src/app/bootstrap/provider-router.js";
import type { ProviderCredentials } from "../../../src/contracts/providers/descriptor.js";
import { FAMILY_FACTORIES } from "../../../src/adapters/providers/registrations.js";
import { providerDescriptor } from "../../../src/contracts/providers/descriptor.js";
import { DEFAULT_MODEL_ALIASES } from "../../../src/platform/config/model-alias.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { PictureRefusalMemory } from "../../../src/adapters/providers/_common/picture-refusal.js";
import { ClaudeCodeSessionEnds } from "../../../src/adapters/providers/claudecode/session-ends.js";
import { oneshotFolder } from "../../helpers/work-folders.js";

const toolRegistry = { list: () => [] } as never;
const toolPolicy = { decide: () => ({ allow: true }) } as never;
const credentialMonitor = { scan: () => [] } as never;
const hookRegistry = { emit: () => undefined } as never;
const usageAggregator = { record: () => undefined } as never;
const injectionScan = { enabled: true } as never;
const mcp = { port: 1, issueToken: () => "t", revokeToken: () => undefined };
const onContextWindow = () => undefined;
const pictureRefusals = new PictureRefusalMemory();

function deps(extra: Record<string, unknown> = {}) {
  return {
    locale: "ko" as const,
    logger: new InMemoryStructuredLogger(),
    toolPolicy,
    credentialMonitor,
    hookRegistry,
    toolRegistry,
    usageAggregator,
    injectionScan,
    mcp,
    onContextWindow,
    pictureRefusals,
    claudeCodeFilesDir: "/x/state/cli-files",
    maxOutputTokens: () => undefined,
    ...extra,
  };
}

const optionsOf = (provider: string) => constructed.find((c) => c.provider === provider)?.options;

beforeEach(() => {
  constructed.length = 0;
});

describe("T-115 provider 등록 — executor 생성자 인자", () => {
  it("F1 anthropic — 키·주입한 기본 모델, 없으면 sonnet 별칭 · 도구 의존은 주입 객체 그대로", () => {
    createProviderRouter({ anthropic: "sk-a" }, deps({ defaultModels: { anthropic: "claude-x" } }));
    expect(optionsOf("anthropic")).toMatchObject({ apiKey: "sk-a", model: "claude-x" });
    expect(optionsOf("anthropic")!["toolRegistry"]).toBe(toolRegistry);
    expect(optionsOf("anthropic")!["toolPolicy"]).toBe(toolPolicy);

    constructed.length = 0;
    createProviderRouter({ anthropic: "sk-a" }, deps());
    expect(optionsOf("anthropic")!["model"]).toBe(DEFAULT_MODEL_ALIASES["sonnet"]);
  });

  it("F2 openai — 키 · 기본 모델 gpt-6-luna · 도구 의존 그대로", () => {
    createProviderRouter({ openai: "sk-o" }, deps());
    expect(optionsOf("openai")).toMatchObject({ apiKey: "sk-o", model: "gpt-6-luna" });
    expect(constructed.at(-1)!.family).toBe("openai-responses"); // RS-D2
    expect(optionsOf("openai")!["toolRegistry"]).toBe(toolRegistry);
    expect(optionsOf("openai")!["toolPolicy"]).toBe(toolPolicy);
  });

  it("F3 google — 키 · 기본 모델 gemini-3.5-flash-lite · 도구 의존 그대로", () => {
    createProviderRouter({ google: "g-k" }, deps());
    expect(optionsOf("google")).toMatchObject({ apiKey: "g-k", model: "gemini-3.5-flash-lite" });
    expect(optionsOf("google")!["toolRegistry"]).toBe(toolRegistry);
    expect(optionsOf("google")!["toolPolicy"]).toBe(toolPolicy);
  });

  it("T-1553 R-1 google — 기술자 id 를 providerId 로 받고 baseUrl 은 없으며(기본값 null) 로그 컴포넌트는 계열 이름", () => {
    const logger = new InMemoryStructuredLogger();
    createProviderRouter({ google: "g-k" }, deps({ logger }));
    const options = optionsOf("google")!;
    expect(options).toMatchObject({ apiKey: "g-k", model: "gemini-3.5-flash-lite", providerId: "google" });
    expect("baseUrl" in options).toBe(false);
    (options["logger"] as InMemoryStructuredLogger).info("probe");
    expect(JSON.stringify(logger.snapshot().find((e) => e.event === "probe"))).toContain('"component":"gemini"');
  });

  it("F4 claudecode — locale·mcp·onContextWindow 가 주입값 그대로", () => {
    createProviderRouter({ claudecode: true }, deps());
    const options = optionsOf("claudecode")!;
    expect(options["locale"]).toBe("ko");
    expect(options["mcp"]).toBe(mcp);
    expect(options["onContextWindow"]).toBe(onContextWindow);
    expect(options["credentialMonitor"]).toBe(credentialMonitor);
  });

  it("C14 T-1878 claudecode — claudeCodeSessions 허브가 executor 의 sessionEnds 로 그대로 가고, 없으면 옵션도 없다", () => {
    const hub = new ClaudeCodeSessionEnds();
    createProviderRouter({ claudecode: true }, deps({ claudeCodeSessions: hub }));
    expect(optionsOf("claudecode")!["sessionEnds"]).toBe(hub);
    constructed.length = 0;
    createProviderRouter({ claudecode: true }, deps());
    expect(optionsOf("claudecode")).toBeDefined();
    expect("sessionEnds" in optionsOf("claudecode")!).toBe(false);
  });

  it("WW-1 T-1918 claudecode — claudeCodeWarmIdleMs 가 executor 의 warmIdleMs 로 그대로 가고, 없으면 키가 없다", () => {
    createProviderRouter({ claudecode: true }, deps({ claudeCodeWarmIdleMs: 1234 }));
    expect(optionsOf("claudecode")!["warmIdleMs"]).toBe(1234);
    constructed.length = 0;
    createProviderRouter({ claudecode: true }, deps());
    expect(optionsOf("claudecode")!).not.toHaveProperty("warmIdleMs");
  });

  it("T19 T-1869 claudecode — claudeCodeProjectsDir 가 executor 의 cliProjectsDir 로 그대로 간다", () => {
    createProviderRouter({ claudecode: true }, deps({ claudeCodeProjectsDir: "/x/.claude/projects" }));
    expect(optionsOf("claudecode")!["cliProjectsDir"]).toBe("/x/.claude/projects");
  });

  it("W1 T-2232 claudecode — claudeCodeTempDir 가 executor 의 cliTempDir 로 그대로 가고, 없으면 키가 없다", () => {
    createProviderRouter({ claudecode: true }, deps({ claudeCodeTempDir: "/x/claude-501" }));
    expect(optionsOf("claudecode")!["cliTempDir"]).toBe("/x/claude-501");
    constructed.length = 0;
    createProviderRouter({ claudecode: true }, deps());
    expect(optionsOf("claudecode")!).not.toHaveProperty("cliTempDir");
  });

  it("PM-35 T-2366 claudecode — claudeCodeFilesDir 가 executor 의 childFilesDir 로 그대로 간다", () => {
    createProviderRouter({ claudecode: true }, deps({ claudeCodeFilesDir: "/y/cli-files" }));
    expect(optionsOf("claudecode")!["childFilesDir"]).toBe("/y/cli-files");
  });

  it("OW-17 T-1884 claudecode — claudeCodeOneshotFolder 가 executor 의 oneshotWorkFolder 로 그대로(같은 객체) 가고, 없으면 키가 없다", () => {
    const folder = oneshotFolder("/x/oneshot");
    createProviderRouter({ claudecode: true }, deps({ claudeCodeOneshotFolder: folder }));
    expect(optionsOf("claudecode")!["oneshotWorkFolder"]).toBe(folder);
    constructed.length = 0;
    createProviderRouter({ claudecode: true }, deps());
    expect(optionsOf("claudecode")!).not.toHaveProperty("oneshotWorkFolder");
  });

  it.each<[ProviderCredentials]>([
    [{}],
    [{ anthropic: "", openai: "", google: "" }],
    [{ anthropic: true, openai: true, google: true }],
  ])("F5 꺼짐 — %j 이면 어떤 executor 도 만들지 않는다", (env) => {
    expect(createProviderRouter(env, deps()).providerCount).toBe(0);
    expect(constructed).toEqual([]);
  });

  it("F6 provider 별 생성자 인자 키 집합이 그대로다", () => {
    createProviderRouter(
      { anthropic: "a", openai: "o", google: "g", claudecode: true },
      deps({ defaultModels: { anthropic: "claude-x" } }),
    );
    const keys = (provider: string) => Object.keys(optionsOf(provider)!).sort();
    const keyed = [
      "apiKey", "credentialMonitor", "hookRegistry", "injectionScan",
      "logger", "model", "pictureRefusals", "toolPolicy", "toolRegistry", "usageAggregator",
    ];
    // D5 (A6), T-1553: every API-key family executor also takes the provider id it serves.
    // T-2057 C25: only the anthropic wire requires an output limit, so only it asks for the model's own.
    expect(keys("anthropic")).toEqual([...keyed, "maxOutputTokens", "providerId"].sort());
    expect(keys("openai")).toEqual([...keyed, "providerId"].sort());
    expect(keys("google")).toEqual([...keyed, "providerId"].sort());
    expect(keys("claudecode")).toEqual(
      ["childFilesDir", "credentialMonitor", "locale", "logger", "mcp", "onContextWindow", "usageAggregator"],
    );
  });
});

describe("T-1870 그림 거절 기억 — API 실행기 셋이 같은 기억을 받는다", () => {
  it("F-PR1 anthropic·openai·google 실행기 옵션의 pictureRefusals 가 넘긴 그 인스턴스", () => {
    createProviderRouter({ anthropic: "a", openai: "o", google: "g" }, deps());
    for (const provider of ["anthropic", "openai", "google"]) {
      expect(optionsOf(provider)!["pictureRefusals"]).toBe(pictureRefusals);
    }
  });
});

describe("T-130 provider 층 — 등록 (C-21, C-23)", () => {
  it("C-21 credentials { anthropic:\"\", openai:\"k\" } → anthropic 미등록, openai 등록", () => {
    const router = createProviderRouter({ anthropic: "", openai: "k" }, deps());
    expect(router.providerCount).toBe(1);
    expect(optionsOf("anthropic")).toBeUndefined();
    expect(optionsOf("openai")).toMatchObject({ apiKey: "k" });
  });

  it("C-22 등록(경로) 순서 — 넷 다 켬: claudecode·anthropic·openai·google", () => {
    createProviderRouter({ anthropic: "a", openai: "o", google: "g", claudecode: true }, deps());
    expect(constructed.map((c) => c.provider)).toEqual(["claudecode", "anthropic", "openai", "google"]);
  });

  it("C-23 기본 모델 — openai gpt-6-luna · google gemini-3.5-flash-lite · defaultModels 주입 · 없으면 claude-sonnet-5-6", () => {
    createProviderRouter({ openai: "o", google: "g" }, deps());
    expect(optionsOf("openai")!["model"]).toBe("gpt-6-luna");
    expect(optionsOf("google")!["model"]).toBe("gemini-3.5-flash-lite");

    constructed.length = 0;
    createProviderRouter({ anthropic: "a" }, deps({ defaultModels: { anthropic: "claude-x" } }));
    expect(optionsOf("anthropic")!["model"]).toBe("claude-x");

    constructed.length = 0;
    createProviderRouter({ anthropic: "a" }, deps());
    expect(optionsOf("anthropic")!["model"]).toBe("claude-sonnet-5-6");
  });
});

describe("T-149 anthropic-messages 업체 등록 (W1–W3·W5)", () => {
  const run = async (router: { execute: (input: never) => unknown }, provider: string) =>
    router.execute({ provider, model: "m" } as never);

  it("W1 MINIMAX 키만 있으면 minimax 가 등록되고 anthropic 계열 executor 가 업체 baseURL·id 로 만들어진다", () => {
    const router = createProviderRouter({ minimax: "mm-key" }, deps());
    expect(router.providerCount).toBe(1);
    expect(constructed).toHaveLength(1);
    expect(constructed[0]!.provider).toBe("anthropic");
    expect(constructed[0]!.options).toMatchObject({
      apiKey: "mm-key",
      providerId: "minimax",
      baseUrl: "https://api.minimax.io/anthropic",
      model: "MiniMax-M3.1-Flash",
    });
  });

  it("W2 KIMI 키만 있으면 kimi-coding 이 등록되고 baseURL 은 api.kimi.com/coding", () => {
    const router = createProviderRouter({ "kimi-coding": "kimi-key" }, deps());
    expect(router.providerCount).toBe(1);
    expect(constructed[0]!.provider).toBe("anthropic");
    expect(constructed[0]!.options).toMatchObject({
      apiKey: "kimi-key",
      providerId: "kimi-coding",
      baseUrl: "https://api.kimi.com/coding",
      model: "k3.1-pro",
    });
  });

  it("W2b 경로: 등록된 provider 로 보낸 실행은 그 업체 executor 로 간다", async () => {
    const router = createProviderRouter({ minimax: "mm", "kimi-coding": "kk" }, deps());
    expect(router.providerCount).toBe(2);
    await expect(run(router, "minimax")).resolves.toMatchObject({});
    await expect(run(router, "kimi-coding")).resolves.toMatchObject({});
    await expect(run(router, "deepseek")).rejects.toThrow("No executor registered for provider: deepseek");
  });

  it.each<[ProviderCredentials]>([
    [{}],
    [{ minimax: "", "kimi-coding": "" }],
    [{ minimax: true, "kimi-coding": true }],
  ])("W3 꺼짐 — %j 이면 두 업체 모두 만들지 않는다", (env) => {
    expect(createProviderRouter(env, deps()).providerCount).toBe(0);
    expect(constructed).toEqual([]);
  });

  it("W5 새 키가 없으면 등록 집합·default 행선지는 그대로다 (새 업체는 기술자 뒤라 default 를 가로채지 않는다)", async () => {
    createProviderRouter({ anthropic: "a", openai: "o", google: "g", claudecode: true }, deps());
    expect(constructed.map((c) => c.provider)).toEqual(["claudecode", "anthropic", "openai", "google"]);

    constructed.length = 0;
    const router = createProviderRouter({ anthropic: "a", minimax: "m", "kimi-coding": "k" }, deps());
    expect(constructed.map((c) => (c.options["providerId"] as string | undefined) ?? c.provider)).toEqual([
      "anthropic", "minimax", "kimi-coding",
    ]);
    // default goes to the first registered route: the existing provider, not a new vendor
    await expect(run(router, "default")).resolves.toMatchObject({ assistantText: "anthropic" });
  });
});

describe("T-138 로컬 모델 서버 등록 (L19)", () => {
  it("T-138 L19 defaultModels 에 없어도 등록이 throw 하지 않고 executor 는 model 없이 만들어진다", () => {
    expect(() => createProviderRouter({ ollama: true, lmstudio: true, vllm: true }, deps())).not.toThrow();
    expect(constructed.map((c) => c.options["providerId"])).toEqual(["ollama", "lmstudio", "vllm"]);
    expect(optionsOf("openai")!["apiKey"]).toBe("sponge-local");
    expect("model" in optionsOf("openai")!).toBe(false);
  });

  it("T-138 L19 defaultModels 를 주면 그 이름이 model 이 된다", () => {
    createProviderRouter({ ollama: true }, deps({ defaultModels: { ollama: "llama3.1" } }));
    expect(optionsOf("openai")).toMatchObject({ providerId: "ollama", model: "llama3.1" });
  });

  it("T-138 L19 키 있는 provider 를 키 없이(true) 만들면 기존대로 throw 한다", () => {
    expect(() => FAMILY_FACTORIES["openai-responses"].create(providerDescriptor("openai"), true, deps())).toThrow(/without a key/);
    expect(() => FAMILY_FACTORIES["anthropic-messages"].create(providerDescriptor("anthropic"), true, deps())).toThrow(/without a key/);
  });

  it("T-138 L30 설정 baseUrl 은 executor 생성자의 baseUrl 이 되고, 없으면 기술자 기본값", () => {
    createProviderRouter({ ollama: true }, deps({ providerSettings: { ollama: { baseUrl: "http://10.0.0.9:11434/v1" } } }));
    expect(optionsOf("openai")).toMatchObject({ baseUrl: "http://10.0.0.9:11434/v1" });
    constructed.length = 0;
    createProviderRouter({ ollama: true }, deps());
    expect(optionsOf("openai")).toMatchObject({ baseUrl: "http://127.0.0.1:11434/v1" });
  });
});

describe("T-2057 출력 한도 배선", () => {
  it("T-2057 C14 Anthropic 방식 업체마다 자기 id 와 모델 이름으로 묻는다", () => {
    const asked: Array<[string, string]> = [];
    const maxOutputTokens = (provider: string, model: string) => {
      asked.push([provider, model]);
      return 7;
    };
    createProviderRouter({ anthropic: "a", minimax: "m", "kimi-coding": "k" }, deps({ maxOutputTokens }));
    for (const { options } of constructed) {
      expect((options["maxOutputTokens"] as (model: string) => number | undefined)("x")).toBe(7);
    }
    expect(asked).toEqual([["anthropic", "x"], ["minimax", "x"], ["kimi-coding", "x"]]);
  });
});
