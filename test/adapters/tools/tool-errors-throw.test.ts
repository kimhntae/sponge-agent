/**
 * T-1255 — 도구가 할 수 없었던 호출은 던진다. 깔때기(`executeToolCall`)는 던진 호출만 실패로 보므로,
 * 실제 도구를 깔때기·MCP 응답에 물려 화면(`onToolResult` 의 isError)과 claudecode(`isError`)가 실패로 가는지,
 * 사람·신뢰 경계의 거절은 여전히 실패가 아닌지 본다. 모델이 읽는 문장은 깔때기의 `[Tool execution error: …]` 틀
 * 안에 변경 전과 같은 글로 들어간다.
 */
import { describe, it, expect, vi } from "vitest";
import { CommandLaneRegistry } from "../../../src/core/concurrency/command-lane.js";
import { executeToolCall } from "../../../src/adapters/providers/_common/tool-executor.js";
import { answerToolCall, InMemorySessionTokenRegistry, type McpSessionContext } from "../../../src/adapters/mcp/server/index.js";
import { createSkillViewTool } from "../../../src/adapters/tools/skills/skill-view-tool.js";
import { createTelegramMessageTools } from "../../../src/adapters/tools/telegram/message-tools.js";
import { createUserProfileTool } from "../../../src/adapters/tools/projects/user-profile-tool.js";
import type { SkillLoader } from "../../../src/platform/skills/loader.js";
import type { ChannelContext } from "../../../src/contracts/channels/adapter.js";
import type { ChannelMessageOps } from "../../../src/contracts/channels/message-ops.js";
import type { AttemptInput } from "../../../src/contracts/execution.js";
import type { ToolRegistry } from "../../../src/contracts/tools/registry.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { allowAllPolicy } from "../../helpers/allow-all-policy.js";
import { makeLogger } from "../../helpers/logger.js";
import { CompositeToolRegistry } from "../../../src/adapters/tools/composite.js";

const newSkillViewToolRegistry = (...args: Parameters<typeof createSkillViewTool>) =>
  new CompositeToolRegistry([createSkillViewTool(...args)]);

const signal = new AbortController().signal;

const noSkills = newSkillViewToolRegistry({ findEligibleSkill: async () => undefined, isSkillTurnedOff: async () => false } as unknown as SkillLoader);

const telegramWithoutRun = new CompositeToolRegistry(createTelegramMessageTools({
  ops: {} as ChannelMessageOps,
  getChannelContext: () => ({}) as ChannelContext,
}));

const profileFromCron = new CompositeToolRegistry([createUserProfileTool({
  sessionKey: normalizeStoreSessionKey("project:main:cli"),
  store: { read: () => undefined, write: () => ({ ok: true }) },
  getTrust: () => ({ reach: "owner-only", trust: "deferred-owner" }),
  locale: "en",
})]);

function attempt(registry: ToolRegistry, onToolResult: AttemptInput["onToolResult"]): AttemptInput {
  return {
    runId: "run-1",
    sessionId: "session-1",
    attempt: 1,
    provider: "anthropic",
    model: "m",
    history: [],
    turn: "hi",
    sessionKey: normalizeStoreSessionKey("project:main:cli"),
    abortSignal: signal,
    workingDir: "/tmp",
    toolRegistry: registry,
    onToolResult,
  };
}

async function throughFunnel(registry: ToolRegistry, name: string, input: unknown) {
  const logger = makeLogger();
  const onToolResult = vi.fn();
  const outcome = await executeToolCall({ id: "t1", name, input }, attempt(registry, onToolResult), signal, {
    model: "m",
    toolPolicy: allowAllPolicy(),
    logger,
  });
  const executionErrors = logger.error.mock.calls.filter(([event]) => event === "tool.execution.error").length;
  return { outcome, onToolResult, executionErrors };
}

describe("T-1255 던진 도구는 깔때기에서 실패다 — 문장은 그대로", () => {
  it("C20 skill_view 없는 스킬 → isError true · 같은 문장 · tool.execution.error 1회", async () => {
    const { outcome, onToolResult, executionErrors } = await throughFunnel(noSkills, "skill_view", { name: "nope" });
    const text = "[Tool execution error: Unknown skill: nope]";
    expect(outcome.isError).toBe(true);
    expect(outcome.text).toBe(text);
    expect(onToolResult).toHaveBeenCalledWith("t1", text, true, expect.anything());
    expect(executionErrors).toBe(1);
  });

  it("C20 telegram 도구의 { ok:false } 객체 → isError true · 객체 JSON 그대로", async () => {
    const { outcome, onToolResult } = await throughFunnel(telegramWithoutRun, "telegram_delete_message", {});
    const text = `[Tool execution error: ${JSON.stringify({ ok: false, reason: "no active Telegram message for this turn" })}]`;
    expect(outcome.isError).toBe(true);
    expect(outcome.text).toBe(text);
    expect(onToolResult).toHaveBeenCalledWith("t1", text, true, expect.anything());
  });

  it("C21 주인 대화가 아닌 user_profile_update 거절은 실패가 아니다 — isError false · 오류 로그 없음", async () => {
    const { outcome, onToolResult, executionErrors } = await throughFunnel(profileFromCron, "user_profile_update", {
      slot: "timezone",
      value: "Asia/Tokyo",
    });
    expect(outcome.isError).toBe(false);
    expect(outcome.text).toBe(MODEL_COPY.results.userProfileTool.notOwner);
    expect(onToolResult).toHaveBeenCalledWith("t1", MODEL_COPY.results.userProfileTool.notOwner, false, expect.anything());
    expect(executionErrors).toBe(0);
  });

  it("C22 MCP tools/call 응답도 isError true · 같은 틀의 문장 (claudecode 의 is_error)", async () => {
    const tokens = new InMemorySessionTokenRegistry();
    const token = tokens.issue("project:main:cli");
    const session: McpSessionContext = {
      registry: noSkills,
      attemptInput: attempt(noSkills, undefined),
    } as unknown as McpSessionContext;
    const res = await answerToolCall(
      { tokens, deps: { model: "m", toolPolicy: allowAllPolicy() }, bashLanes: new CommandLaneRegistry() },
      token,
      "project:main:cli",
      session,
      "mcp__sponge__skill_view",
      { name: "nope" },
      signal,
    );
    expect(res).toEqual({ content: [{ type: "text", text: "[Tool execution error: Unknown skill: nope]" }], isError: true });
  });
});
