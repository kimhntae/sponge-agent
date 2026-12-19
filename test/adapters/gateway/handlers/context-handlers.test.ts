import { describe, it, expect } from "vitest";
import { buildContextHandlers } from "../../../../src/adapters/gateway/handlers/context-handlers.js";
import type { AgentServiceLike } from "../../../../src/contracts/runtime.js";
import { makeLogger } from "../../../helpers/logger.js";
import { normalizeStoreSessionKey, type StoreSessionKey } from "../../../../src/core/routing/session-key.js";
import type { SessionTrust } from "../../../../src/contracts/projects/context.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import type { TranscriptLine } from "../../../../src/contracts/gateway/transcript-line.js";
import { estimateTokens } from "../../../../src/core/compaction/token-estimate.js";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ProjectContextService } from "../../../../src/app/projects/project-context-service.js";
import { ProjectStore } from "../../../../src/platform/projects/store.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { realBlockPrompts } from "../../../helpers/prompt-templates.js";

const logger = makeLogger();

function agentServiceStub(messages: TranscriptLine[] = []): AgentServiceLike {
  return {
    getChatHistory: () => ({ status: "ok", sessionKey: "k", messages: messages as never }),
    getSession: () => ({ usage: { lastModel: "claude-sonnet-5" } }) as never,
  } as unknown as AgentServiceLike;
}

const SECRET = "TOP-SECRET-MEMORY-BODY";

describe("context.inspect", () => {
  it("sessionKey가 없으면 에러를 돌려준다 (throw 아님)", async () => {
    const handlers = buildContextHandlers({ locale: "ko", agentService: agentServiceStub(), logger });
    const result = (await handlers["context.inspect"]!({})) as { error?: { message: string } };
    expect(result.error?.message).toContain("sessionKey");
  });

  it("시스템 프롬프트 파트를 섹션으로 계측한다", async () => {
    const handlers = buildContextHandlers({ locale: "ko",
      agentService: agentServiceStub(),
      logger,
      getSessionTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      contextParts: {
        assembleWithParts: async () => ({
          stable: { runtimePrompt: "r".repeat(400), projectMd: "p".repeat(800) },
          personal: { memoryMd: "m".repeat(200) },
        }),
      },
    });
    const result = (await handlers["context.inspect"]!({ sessionKey: "project:x:cli" })) as {
      sections: Array<{ id: string }>;
    };
    expect(result.sections.map((s) => s.id)).toEqual(["runtimePrompt", "projectMd", "memoryMd"]);
  });

  it("일일 요약을 일일 로그와 따로 stable 행으로 계측한다 (일일 요약 D10)", async () => {
    const handlers = buildContextHandlers({ locale: "ko",
      agentService: agentServiceStub(),
      logger,
      getSessionTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      contextParts: {
        assembleWithParts: async () => ({
          stable: { runtimePrompt: "r".repeat(400) },
          personal: { memoryMd: "m".repeat(200), dailySummary: "s".repeat(200), dailyLogs: "d".repeat(200) },
        }),
      },
    });
    const result = (await handlers["context.inspect"]!({ sessionKey: "project:x:cli" })) as {
      sections: Array<{ id: string; group: string }>;
    };
    expect(result.sections.map((s) => [s.id, s.group])).toEqual([
      ["runtimePrompt", "stable"],
      ["memoryMd", "stable"],
      ["dailySummary", "stable"],
      ["dailyLogs", "variable"],
    ]);
  });

  it("도구 정의와 히스토리를 섹션에 포함한다", async () => {
    const handlers = buildContextHandlers({ locale: "ko",
      agentService: agentServiceStub([{ role: "user", text: "hello ".repeat(100), runId: "r1" }]),
      logger,
      getSessionToolContext: () => ({
        registry: {
          listTools: async () => [
            defineTool("bash", "run a shell command", Type.Object({}), TEST_TOOL_SECURITY),
          ],
          executeTool: async () => undefined,
        },
      }),
    });
    const result = (await handlers["context.inspect"]!({ sessionKey: "project:x:cli" })) as {
      sections: Array<{ id: string }>;
      toolCount: number;
      messageCount: number;
    };
    expect(result.sections.map((s) => s.id)).toContain("tools");
    expect(result.sections.map((s) => s.id)).toContain("history");
    expect(result.toolCount).toBe(1);
    expect(result.messageCount).toBe(1);
  });

  it("T-1307 대화 기록 토큰은 text·input·result 칸 추정값의 합이다 (메타 칸 제외)", async () => {
    const toolResult = { files: ["a.ts", "b.ts"], note: "가나다".repeat(50) };
    const handlers = buildContextHandlers({ locale: "ko",
      agentService: agentServiceStub([
        { role: "user", text: "hello ".repeat(100), runId: "r1", at: "2026-11-14T00:00:00Z", channel: "cli" },
        { role: "assistant", text: "답변 ".repeat(40), runId: "r1", model: "claude-sonnet-5" },
        { role: "tool", toolName: "bash", input: { command: "ls -la" }, result: toolResult, runId: "r1", callNo: 1 },
        { role: "tool", toolName: "bash", input: "pwd", result: "/tmp/work", runId: "r1", callNo: 2 },
        { role: "tool", toolName: "bash", runId: "r1", callNo: 3 },
      ]),
      logger,
    });
    const result = (await handlers["context.inspect"]!({ sessionKey: "project:x:cli" })) as {
      sections: Array<{ id: string; tokens: number }>;
    };
    const expected =
      estimateTokens("hello ".repeat(100)) +
      estimateTokens("답변 ".repeat(40)) +
      estimateTokens(JSON.stringify({ command: "ls -la" })) +
      estimateTokens(JSON.stringify(toolResult)) +
      estimateTokens("pwd") +
      estimateTokens("/tmp/work");
    const history = result.sections.find((s) => s.id === "history");
    expect(history?.tokens).toBeGreaterThan(0);
    expect(history?.tokens).toBe(expected);
  });

  it("★ 컨텍스트 본문을 반환 페이로드에 담지 않는다 (개인층 격리)", async () => {
    const handlers = buildContextHandlers({ locale: "ko",
      agentService: agentServiceStub([{ role: "user", text: SECRET, runId: "r1" }]),
      logger,
      getSessionTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      contextParts: {
        assembleWithParts: async () => ({
          stable: { projectMd: SECRET.repeat(10) },
          personal: { memoryMd: SECRET.repeat(10), todoMd: SECRET.repeat(10) },
        }),
      },
    });
    const result = await handlers["context.inspect"]!({ sessionKey: "project:x:cli" });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("신뢰 좌표 미설정 시 가장 좁은 값으로 취급한다 (fail-closed)", async () => {
    let seen: string | undefined;
    const handlers = buildContextHandlers({ locale: "ko",
      agentService: agentServiceStub(),
      logger,
      contextParts: {
        assembleWithParts: async (params) => {
          seen = params.reach;
          return { stable: { projectMd: "p".repeat(100) } };
        },
      },
    });
    await handlers["context.inspect"]!({ sessionKey: "project:x:cli" });
    expect(seen).toBe("third-party");
  });

  it("출력이 제3자에게 닿는 세션에서는 개인층 섹션이 표에 나오지 않는다", async () => {
    const handlers = buildContextHandlers({ locale: "ko",
      agentService: agentServiceStub(),
      logger,
      getSessionTrust: () => ({ reach: "third-party", trust: "third-party" }),
      contextParts: {
        assembleWithParts: async () => ({ stable: { projectMd: "p".repeat(400) } }),
      },
    });
    const result = (await handlers["context.inspect"]!({ sessionKey: "project:x:tg" })) as {
      sections: Array<{ group: string }>;
    };
    expect(result.sections.every((s) => s.group !== "variable")).toBe(true);
  });

  it("모델 contextWindow를 분모로 점유율을 낸다", async () => {
    const handlers = buildContextHandlers({ locale: "ko",
      agentService: agentServiceStub([{ role: "user", text: "x".repeat(4000), runId: "r1" }]),
      logger,
      modelProfiles: [
        { profileId: "p", provider: "anthropic", model: "claude-sonnet-5", contextWindow: 2000 } as never,
      ],
    });
    const result = (await handlers["context.inspect"]!({ sessionKey: "project:x:cli" })) as {
      windowTokens: number;
      percentOfWindow: number;
    };
    expect(result.windowTokens).toBe(2000);
    expect(result.percentOfWindow).toBeGreaterThan(0);
  });

  it("의존성이 하나도 없어도 동작한다 (부분 계측)", async () => {
    const handlers = buildContextHandlers({ locale: "ko", agentService: agentServiceStub(), logger });
    const result = (await handlers["context.inspect"]!({ sessionKey: "project:x:cli" })) as {
      sections: unknown[];
      totalTokens: number;
    };
    expect(Array.isArray(result.sections)).toBe(true);
    expect(result.totalTokens).toBe(0);
  });
});

// ── T-211 context RPC 의 입구 정규화 ───────────────────────────────────────────
// 실행기는 세션 사실·context 를 정규 키로만 담는다 — 대역도 정규 키 Map 이다.
describe("T-211 context RPC — 비정규 키는 입구에서 정규 키가 된다", () => {
  const CANON = "project:daily:cli:main";
  const RAW = "PROJECT:Daily:CLI:main";

  function contextStore() {
    const entries = new Map<StoreSessionKey, Map<string, string>>();
    return {
      setSessionContext(sessionKey: StoreSessionKey, key: string, value: string) {
        const slot = entries.get(sessionKey) ?? new Map<string, string>();
        slot.set(key, value);
        entries.set(sessionKey, slot);
        return { ok: true as const };
      },
      listSessionContext: (sessionKey: StoreSessionKey) =>
        [...(entries.get(sessionKey) ?? new Map<string, string>())].map(([key, value]) => ({ key, value })) as never,
      clearSessionContext: (sessionKey: StoreSessionKey) => void entries.delete(sessionKey),
    };
  }

  it("X1 비정규 키로 context.set 한 항목이 정규 키의 context.list 에 보인다", async () => {
    const handlers = buildContextHandlers({ locale: "ko", agentService: agentServiceStub(), logger, sessionContext: contextStore() });
    await handlers["context.set"]!({ sessionKey: RAW, key: "topic", value: "릴리스" });
    const listed = (await handlers["context.list"]!({ sessionKey: CANON })) as { entries: Array<{ key: string; value: string }> };
    expect(listed.entries).toEqual([{ key: "topic", value: "릴리스" }]);
  });

  it("X2 비정규 키로 context.clear 하면 정규 키의 context.list 가 비어 있다", async () => {
    const handlers = buildContextHandlers({ locale: "ko", agentService: agentServiceStub(), logger, sessionContext: contextStore() });
    await handlers["context.set"]!({ sessionKey: CANON, key: "topic", value: "릴리스" });
    await handlers["context.clear"]!({ sessionKey: RAW });
    const listed = (await handlers["context.list"]!({ sessionKey: CANON })) as { entries: unknown[] };
    expect(listed.entries).toEqual([]);
  });

  it("X3 PM-16 비정규 표기 제3자 세션 키의 context.inspect 는 정규 표기와 같은 신뢰(제3자)를 보인다", async () => {
    const GROUP = "project:daily:telegram:group:1";
    const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };
    const recorded = new Map<StoreSessionKey, SessionTrust>([[normalizeStoreSessionKey(GROUP), THIRD]]);
    const handlers = buildContextHandlers({
      locale: "ko",
      agentService: agentServiceStub(),
      logger,
      getSessionTrust: (key) => recorded.get(key),
    });
    const canonical = (await handlers["context.inspect"]!({ sessionKey: GROUP })) as { trust: SessionTrust };
    const raw = (await handlers["context.inspect"]!({ sessionKey: "PROJECT:Daily:Telegram:group:1" })) as { trust: SessionTrust };
    expect(canonical.trust).toEqual(THIRD);
    expect(raw.trust).toEqual(canonical.trust);
  });
});

describe("context.inspect 와 STRUCTURE.md 되돌림 신호 (T-1899)", () => {
  it("H1 실제 조립으로 분해 화면을 두 번 열어도 한 번뿐인 되돌림 신호가 남는다", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "sponge-context-reverted-"));
    try {
      const store = new ProjectStore({ dataDir });
      store.createProject({ name: "stocks", purpose: "배당주 포트폴리오 관리", tone: "concise and natural." });
      const pending = new Set(["stocks"]);
      const service = new ProjectContextService({
        blockPrompts: realBlockPrompts(),
        store,
        skillsPrompt: async () => undefined,
        logger: new InMemoryStructuredLogger(),
        structureRevertedPending: (projectId) => pending.has(projectId),
      });
      const handlers = buildContextHandlers({
        locale: "ko",
        agentService: agentServiceStub(),
        logger,
        getSessionTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
        contextParts: service,
      });
      for (let i = 0; i < 2; i++) {
        const result = (await handlers["context.inspect"]!({ sessionKey: "project:stocks:cli" })) as {
          sections?: Array<{ id: string }>;
          error?: unknown;
        };
        expect(result.error).toBeUndefined();
        expect(result.sections?.map((s) => s.id)).toContain("projectHealth");
        expect(pending.has("stocks")).toBe(true);
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
