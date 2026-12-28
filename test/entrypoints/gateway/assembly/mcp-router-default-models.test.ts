import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * T-130 C-33 — the assembly hands the router factory the live-resolved latest sonnet as the anthropic default
 * model (what `anthropicDefaultModel` used to receive). The router factory is faked to capture its deps.
 */
const captured = vi.hoisted(() => [] as Array<{ credentials: unknown; deps: Record<string, unknown> }>);

vi.mock("../../../../src/app/bootstrap/provider-router.js", () => ({
  createProviderRouter: (credentials: unknown, deps: Record<string, unknown>) => {
    captured.push({ credentials, deps });
    return { providerCount: 1, execute: async () => ({ assistantText: "" }) };
  },
}));

import { assembleMcpAndRouter } from "../../../../src/entrypoints/gateway/assembly/mcp-router.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { TrustClampPolicy } from "../../../../src/app/security/tool-capability-tables.js";
import { CredentialMonitor } from "../../../../src/app/security/credential-monitor.js";
import { HookRegistry } from "../../../../src/app/hooks/hook-registry.js";
import { PictureRefusalMemory } from "../../../../src/adapters/providers/_common/picture-refusal.js";
import { ClaudeCodeSessionEnds } from "../../../../src/adapters/providers/claudecode/session-ends.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";
import { EmptyFolderWatch } from "../../../../src/platform/fs/empty-folder-watch.js";
import { CLAUDECODE_WARM_IDLE_MS } from "../../../../src/adapters/providers/claudecode/warm-cli-processes.js";

/** 조립에 넘기는 데이터 폴더 배치 — 경로만 읽고 폴더는 만들지 않는다. */
const LAYOUT = dataLayout("/tmp/t1884-data");

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  captured.length = 0;
  for (const close of closers.splice(0)) await close();
});

async function assemble(
  aliasMap: Record<string, string>,
  maxOutputTokens: (provider: string, model: string) => number | undefined = () => undefined,
) {
  const { mcpServer } = await assembleMcpAndRouter(
    {
      env: { providers: { anthropic: "sk-test" } } as never,
      logger: new InMemoryStructuredLogger(),
      locale: "ko",
      injectionScan: undefined as never,
      toolPolicy: new TrustClampPolicy() as never,
      hookRegistry: new HookRegistry([]),
      credentialMonitor: new CredentialMonitor(),
      usageAggregator: undefined as never,
      aliasMap,
      learnedContextWindows: { learn: () => undefined } as never,
      profilesAccessor: { maxOutputTokens },
      sandboxAvailability: { kind: "unavailable", reason: "test" },
      dataLayoutPaths: LAYOUT,
      stderr: () => undefined,
    },
    { sessionExecutor: { get: () => undefined } as never },
  );
  closers.push(() => mcpServer.close());
  return captured[0]!;
}

describe("assembleMcpAndRouter — defaultModels 배선 (C-33)", () => {
  it("C-33 anthropic 최신 sonnet 해석값이 defaultModels.anthropic 으로 전달된다", async () => {
    const call = await assemble({ sonnet: "claude-sonnet-9" });
    expect(call.credentials).toEqual({ anthropic: "sk-test" });
    expect(call.deps["defaultModels"]).toEqual({ anthropic: "claude-sonnet-9" });
  });

  it("C-33 해석값이 없으면 defaultModels 는 비어 기술자 fallbackModel 이 쓰인다", async () => {
    const call = await assemble({});
    expect(call.deps["defaultModels"]).toEqual({});
  });
});

describe("assembleMcpAndRouter — Claude Code projects 폴더 배선 (T-1869)", () => {
  it("T20 조립이 CLAUDE_CONFIG_DIR 로 정한 <값>/projects 를 claudeCodeProjectsDir 로 넘긴다", async () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", "/tmp/t1869-cfg");
    const call = await assemble({});
    expect(call.deps["claudeCodeProjectsDir"]).toBe("/tmp/t1869-cfg/projects");
  });

  it("W2 T-2232 조립이 CLAUDE_CODE_TMPDIR 아래의 CLI 임시 폴더를 claudeCodeTempDir 로 넘긴다", async () => {
    vi.stubEnv("CLAUDE_CODE_TMPDIR", "/tmp/t2232");
    const call = await assemble({});
    const uid = process.getuid?.();
    expect(call.deps["claudeCodeTempDir"]).toBe(`/tmp/t2232/${uid === undefined ? "claude" : `claude-${uid}`}`);
  });
});

// T-1884 — 단발 호출의 고정 작업 폴더는 조립이 데이터 폴더 배치에서 읽어 router 에 넘긴다.
describe("assembleMcpAndRouter — 단발 호출 작업 폴더 배선 (T-1884)", () => {
  it("OW-18 조립이 dataLayoutPaths.oneshotCliWorkDir 의 감시(EmptyFolderWatch)를 만들어 claudeCodeOneshotFolder 로 넘긴다", async () => {
    const call = await assemble({});
    const folder = call.deps["claudeCodeOneshotFolder"];
    expect(folder).toBeInstanceOf(EmptyFolderWatch);
    expect((folder as EmptyFolderWatch).dir).toBe("/tmp/t1884-data/state/cli-work/oneshot");
    expect((folder as EmptyFolderWatch).event).toBe("claudecode.oneshot_dir_not_empty");
  });
});

// T-1870 — 그림 거절 기억은 조립이 하나 만들어 router 에 넘긴다. 조립마다 따로다(모듈 상태 아님).
describe("assembleMcpAndRouter — 그림 거절 기억 배선 (T-1870)", () => {
  it("M-1 조립이 PictureRefusalMemory 하나를 넘기고, 두 번 조립하면 서로 다른 기억이다", async () => {
    const first = (await assemble({})).deps["pictureRefusals"];
    captured.length = 0;
    const second = (await assemble({})).deps["pictureRefusals"];
    expect(first).toBeInstanceOf(PictureRefusalMemory);
    expect(second).toBeInstanceOf(PictureRefusalMemory);
    expect(second).not.toBe(first);
  });
});

// T-1878 — CLI 세션 끝 허브도 조립이 하나 만들어 router 에 넘기고 돌려준다(세션 끝·종료 자원이 같은 것을 쓴다).
describe("assembleMcpAndRouter — claudecode 세션 끝 허브 배선 (T-1878)", () => {
  async function assembleWithResult() {
    const result = await assembleMcpAndRouter(
      {
        env: { providers: { anthropic: "sk-test" } } as never,
        logger: new InMemoryStructuredLogger(),
        locale: "ko",
        injectionScan: undefined as never,
        toolPolicy: new TrustClampPolicy() as never,
        hookRegistry: new HookRegistry([]),
        credentialMonitor: new CredentialMonitor(),
        usageAggregator: undefined as never,
        aliasMap: {},
        learnedContextWindows: { learn: () => undefined } as never,
        profilesAccessor: { maxOutputTokens: () => undefined },
        sandboxAvailability: { kind: "unavailable", reason: "test" },
        dataLayoutPaths: LAYOUT,
        stderr: () => undefined,
      },
      { sessionExecutor: { get: () => undefined } as never },
    );
    closers.push(() => result.mcpServer.close());
    const call = captured.at(-1)!;
    return { result, passed: call.deps["claudeCodeSessions"] };
  }

  it("C15 조립이 허브 하나를 router 에 넘기고 같은 것을 돌려주며, 두 번 조립하면 서로 다른 허브다", async () => {
    const first = await assembleWithResult();
    const second = await assembleWithResult();
    expect(first.passed).toBeInstanceOf(ClaudeCodeSessionEnds);
    expect(first.result.claudeCodeSessions).toBe(first.passed);
    expect(second.result.claudeCodeSessions).toBe(second.passed);
    expect(second.passed).not.toBe(first.passed);
  });
});

// T-1918 — 운영 조립은 claudecode 대화가 프로세스를 살려 두도록 1시간 대기 시간을 넘긴다(없으면 꺼진 채다).
describe("assembleMcpAndRouter — claudecode 프로세스 살려 두기 배선 (T-1918)", () => {
  it("WW-2 조립이 claudeCodeWarmIdleMs 로 CLAUDECODE_WARM_IDLE_MS(1시간)를 넘긴다", async () => {
    const call = await assemble({});
    expect(call.deps["claudeCodeWarmIdleMs"]).toBe(CLAUDECODE_WARM_IDLE_MS);
    expect(CLAUDECODE_WARM_IDLE_MS).toBe(60 * 60 * 1000);
  });
});

// T-2057 — 목록이 준 출력 최대치를 묻는 길이 조립에서 이어진다.
describe("assembleMcpAndRouter — 출력 한도 배선 (T-2057)", () => {
  it("T-2057 C15 router 의 maxOutputTokens 는 모델 목록 accessor 의 답이다", async () => {
    const call = await assemble({}, (provider, model) => (provider === "anthropic" && model === "m" ? 128_000 : undefined));
    const ask = call.deps["maxOutputTokens"] as (provider: string, model: string) => number | undefined;
    expect(ask("anthropic", "m")).toBe(128_000);
    expect(ask("minimax", "m")).toBeUndefined();
  });
});
