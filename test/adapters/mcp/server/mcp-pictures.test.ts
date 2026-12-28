import { CommandLaneRegistry } from "../../../../src/core/concurrency/command-lane.js";
import { describe, it, expect, vi } from "vitest";
import {
  answerToolCall,
  InMemorySessionTokenRegistry,
  MCP_MAX_TOOL_CALLS_PER_RUN,
  type McpSessionContext,
} from "../../../../src/adapters/mcp/server/index.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { fillTemplate } from "../../../../src/core/text/template.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { listKnownTools } from "../../../helpers/listed-tools.js";
import { makeLogger } from "../../../helpers/logger.js";

// T-1481 — MCP 응답: 글이 먼저, 그림마다 [안내 text, image]. claudecode CLI 는 이 image 블록을 모델에 넘긴다
// (2026-12-04 실측 — run 20261204_t1481-screenshot-image §2).

const signal = new AbortController().signal;

function sessionOf(registry: ToolRegistry, onToolResult?: (id: string, result: unknown) => void): McpSessionContext {
  return {
    registry,
    attemptInput: {
      runId: "r",
      sessionId: "s",
      attempt: 1,
      provider: "claudecode",
      model: "cc-x",
      history: [],
      turn: "",
      sessionKey: normalizeStoreSessionKey("project:p:cli"),
      abortSignal: signal,
      channelType: "cli",
      isOwner: true,
      workingDir: "/work",
      ...(onToolResult ? { onToolResult } : {}),
    },
  };
}

function setup(result: unknown) {
  const tokens = new InMemorySessionTokenRegistry();
  const token = tokens.issue("project:p:cli");
  const registry: ToolRegistry = { listTools: listKnownTools, executeTool: vi.fn(async () => result) };
  const recorded: unknown[] = [];
  const session = sessionOf(registry, (_id, value) => recorded.push(value));
  const answer = () =>
    answerToolCall({ tokens, deps: { model: "m", toolPolicy: allowAllPolicy() }, logger: makeLogger(), bashLanes: new CommandLaneRegistry() }, token, "project:p:cli", session, "mcp__sponge__bash", { command: "ls" }, signal);
  return { tokens, token, answer, recorded };
}

describe("CallTool 응답 — 그림 (T-1481)", () => {
  it("MP1 그림 결과 → [글, 안내, image] · 안내의 도구 이름은 MCP 이름 · 기록엔 글만", async () => {
    const { answer, recorded } = setup(new PictureToolResult("Saved to /p/x.png", [{ mimeType: "image/jpeg", data: "TUNQ" }]));
    const res = await answer();
    expect(res.isError).toBe(false);
    expect(res.content).toHaveLength(3);
    expect(res.content[0]).toEqual({ type: "text", text: "Saved to /p/x.png" });
    const notice = res.content[1] as { type: string; text: string };
    expect(notice.type).toBe("text");
    expect(notice.text).toContain("mcp__sponge__bash");
    expect(notice.text).toContain("not checked");
    expect(res.content[2]).toEqual({ type: "image", data: "TUNQ", mimeType: "image/jpeg" });
    expect(JSON.stringify(recorded)).not.toContain("TUNQ");
  });

  it("MP3 그림 12장도 같은 순서로 모두 나가고 기록에는 글만 남는다 (T-1979)", async () => {
    const data = Array.from({ length: 12 }, (_, i) => Buffer.from(`picture-${String(i + 1)}`).toString("base64"));
    const { answer, recorded } = setup(new PictureToolResult("Took 12", data.map((d) => ({ mimeType: "image/jpeg", data: d }))));
    const res = await answer();
    expect(res.content.flatMap((block) => (block.type === "image" ? [block.data] : []))).toEqual(data);
    for (const d of data) expect(JSON.stringify(recorded)).not.toContain(d);
  });

  it("PN5 사용자가 보낸 그림 → [글, 사용자 사진 안내, image], 도구 이름은 MCP 이름 (T-2231)", async () => {
    const { answer } = setup(new PictureToolResult("Picture x", [{ mimeType: "image/png", data: "TUNQ" }], undefined, "user"));
    const res = await answer();
    expect(res.content).toEqual([
      { type: "text", text: "Picture x" },
      { type: "text", text: fillTemplate(MODEL_COPY.results.toolPicture.userNotice, { tool: "mcp__sponge__bash" }) },
      { type: "image", data: "TUNQ", mimeType: "image/png" },
    ]);
  });

  it("MP2 상한 초과 응답에는 그림이 없다", async () => {
    const { tokens, token, answer } = setup(new PictureToolResult("Saved", [{ mimeType: "image/jpeg", data: "TUNQ" }]));
    for (let i = 0; i < MCP_MAX_TOOL_CALLS_PER_RUN; i++) tokens.recordToolCall(token);
    const res = await answer();
    expect(res.isError).toBe(true);
    expect(res.content).toHaveLength(1);
    expect(res.content[0]!.type).toBe("text");
  });
});
