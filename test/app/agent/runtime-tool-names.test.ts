/**
 * T-1177 — the history an attempt sends names tools the way that attempt's model calls them.
 *
 * On claudecode sponge tools are advertised over MCP as `mcp__sponge__<name>`; a history tool line written
 * with the stored internal name (`bash`) leads the model to call a tool that does not exist. Checked through
 * the run path: the direct transcript, the compaction manager's override (the path real runs take), failover
 * moving between providers, and manual compaction's summary input.
 */
import { describe, expect, it } from "vitest";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { CompactionManager } from "../../../src/app/compaction/compaction-manager.js";
import type { ContextEntry } from "../../../src/core/compaction/types.js";
import type { AttemptExecutor } from "../../../src/contracts/execution.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

const logger = new InMemoryStructuredLogger();
const TOOL = "bash";
const PREFIXED = `mcp__sponge__${TOOL}`;
const CC_MODEL = "cc-haiku"; // provider claudecode by model prefix
const API_MODEL = "claude-sonnet-5-5"; // provider anthropic by model prefix

type Sent = { model: string; transcript: string; message: string };

function joined(transcript: ReadonlyArray<{ content: string }> | undefined): string {
  return (transcript ?? []).map((line) => line.content).join("\n");
}

function makeRuntime(withCompaction: boolean, summarise?: (entries: ContextEntry[]) => Promise<ContextEntry[] | null>) {
  return new SpongeAgentRuntime({
    sessionStore: new InMemorySessionStore(),
    locale: "ko",
    logger,
    ...(withCompaction
      ? { compactionManager: new CompactionManager({ strategy: { summarise: summarise ?? (async () => null) } }) }
      : {}),
  });
}

/** A first run that leaves one tool line (and the user line of `channel`) in the conversation. */
async function seedToolLine(runtime: SpongeAgentRuntime, sessionKey: string, channel?: string): Promise<void> {
  const { runId } = runtime.run({
    sessionKey,
    ...(channel !== undefined ? { channel } : {}),
    message: "run it",
    models: ["model-a"],
    // The tool line is written as the tool ends, through the callbacks every executor calls (T-1208).
    async runAttempt({ onToolCall, onToolResult }) {
      onToolCall?.("seed-1", TOOL, { command: "echo hi" });
      onToolResult?.("seed-1", "hi", false);
      return { assistantText: "done" };
    },
  });
  await runtime.wait(runId);
}

async function nextRun(
  runtime: SpongeAgentRuntime,
  sessionKey: string,
  models: string[],
  runAttempt?: AttemptExecutor,
  channel?: string,
): Promise<Sent[]> {
  const sent: Sent[] = [];
  const { runId } = runtime.run({
    sessionKey,
    ...(channel !== undefined ? { channel } : {}),
    message: "again",
    models,
    maxAttempts: models.length,
    async runAttempt(params) {
      sent.push({ model: params.model, transcript: joined(params.history), message: params.turn });
      if (runAttempt) return runAttempt(params);
      return { assistantText: "ok" };
    },
  });
  await runtime.wait(runId);
  return sent;
}

describe("T-1177 시도의 공급자에 맞춘 도구 이름", () => {
  for (const withCompaction of [false, true]) {
    const path = withCompaction ? "압축 관리자 경로" : "직접 경로";

    it(`T-1177 claudecode 시도는 기록 도구 줄을 광고 이름으로 받는다 (${path})`, async () => {
      const runtime = makeRuntime(withCompaction);
      const key = `project:main:t1177-cc-${withCompaction}`;
      await seedToolLine(runtime, key);
      const [sent] = await nextRun(runtime, key, [CC_MODEL]);
      expect(sent!.transcript).toContain(`[tool use: ${PREFIXED}(`);
      expect(sent!.transcript).not.toContain(`[tool use: ${TOOL}(`);
    });

    it(`T-1177 claudecode 가 아닌 공급자는 기록된 이름 그대로 — 접두사가 새지 않는다 (${path})`, async () => {
      const runtime = makeRuntime(withCompaction);
      const key = `project:main:t1177-api-${withCompaction}`;
      await seedToolLine(runtime, key);
      const [sent] = await nextRun(runtime, key, [API_MODEL]);
      expect(sent!.transcript).toContain(`[tool use: ${TOOL}(`);
      expect(sent!.transcript).not.toContain("mcp__sponge__");
      const stored = runtime.getSessionTranscript(normalizeStoreSessionKey(key)).filter((e) => e.role === "tool");
      expect(stored.map((e) => (e.role === "tool" ? e.toolName : ""))).toEqual([TOOL]);
    });

    it(`T-1177 공급자를 모르는 default 시도는 지금처럼 기록된 이름 (${path})`, async () => {
      const runtime = makeRuntime(withCompaction);
      const key = `project:main:t1177-default-${withCompaction}`;
      await seedToolLine(runtime, key);
      const [sent] = await nextRun(runtime, key, ["model-a"]);
      expect(sent!.transcript).toContain(`[tool use: ${TOOL}(`);
      expect(sent!.transcript).not.toContain("mcp__sponge__");
    });
  }

  it("T-1177 압축 관리자 경로도 다른 채널 사용자 줄에 T-1174 채널 꼬리표를 단다 — 직접 경로와 같은 기록", async () => {
    const direct = makeRuntime(false);
    const managed = makeRuntime(true);
    const key = "project:main:t1177-channel";
    await seedToolLine(direct, key, "cli");
    await seedToolLine(managed, key, "cli");
    const [viaDirect] = await nextRun(direct, key, [CC_MODEL], undefined, "telegram");
    const [viaManager] = await nextRun(managed, key, [CC_MODEL], undefined, "telegram");
    expect(viaManager!.transcript).toContain("[cli] run it");
    expect(viaManager!.transcript).toContain(`[tool use: ${PREFIXED}(`);
    expect(viaManager!.transcript).toBe(viaDirect!.transcript);
  });

  it("T-1177 failover 로 공급자가 바뀌면 시도마다 다시 정한다 — 기록과 이월 안내 둘 다", async () => {
    const runtime = makeRuntime(true);
    const key = "project:main:t1177-failover";
    await seedToolLine(runtime, key);
    const failFirst: AttemptExecutor = async ({ model, onToolCall, onToolResult }) => {
      if (model === API_MODEL || model === "anthropic:" + API_MODEL) {
        onToolCall?.("t1", TOOL, { command: "date" });
        onToolResult?.("t1", "x", false);
        throw new Error("provider overloaded");
      }
      return { assistantText: "ok" };
    };
    const sent = await nextRun(runtime, key, [API_MODEL, CC_MODEL], failFirst);
    expect(sent).toHaveLength(2);
    expect(sent[0]!.transcript).toContain(`[tool use: ${TOOL}(`);
    expect(sent[0]!.transcript).not.toContain("mcp__sponge__");
    expect(sent[1]!.transcript).toContain(`[tool use: ${PREFIXED}(`);
    expect(sent[1]!.message).toContain(`- ${PREFIXED} {"command":"date"}`);
    expect(sent[1]!.message).not.toContain(`- ${TOOL} `);
  });

  it("T-1177 반대 방향(claudecode → API 공급자)은 둘째 시도가 기록된 이름으로 돌아온다", async () => {
    const runtime = makeRuntime(true);
    const key = "project:main:t1177-failover-back";
    await seedToolLine(runtime, key);
    const failFirst: AttemptExecutor = async ({ model, onToolCall, onToolResult }) => {
      if (model === CC_MODEL) {
        onToolCall?.("t1", TOOL, { command: "date" });
        onToolResult?.("t1", "x", false);
        throw new Error("provider overloaded");
      }
      return { assistantText: "ok" };
    };
    const sent = await nextRun(runtime, key, [CC_MODEL, API_MODEL], failFirst);
    expect(sent).toHaveLength(2);
    expect(sent[0]!.transcript).toContain(`[tool use: ${PREFIXED}(`);
    expect(sent[1]!.transcript).not.toContain("mcp__sponge__");
    expect(sent[1]!.message).toContain(`- ${TOOL} {"command":"date"}`);
    expect(sent[1]!.message).not.toContain("mcp__sponge__");
  });

  it("T-1177 수동 압축의 요약 입력은 바뀌지 않는다 — 접두사도 채널 꼬리표도 없다", async () => {
    const seen: ContextEntry[][] = [];
    const runtime = makeRuntime(true, async (entries) => {
      seen.push(entries);
      return [{ role: "assistant", content: "summary" }];
    });
    const key = "project:main:t1177-manual-compact";
    await seedToolLine(runtime, key, "cli");
    await runtime.compactSession(normalizeStoreSessionKey(key));
    const input = seen.flat().map((entry) => (typeof entry.content === "string" ? entry.content : "")).join("\n");
    expect(input).toContain(`[tool use: ${TOOL}(`);
    expect(input).not.toContain("mcp__sponge__");
    expect(input).not.toContain("[cli] ");
  });
});
