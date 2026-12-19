import { describe, it, expect } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import {
  buildCachedSystem,
  applyToolCacheControl,
  applyConversationCacheControl,
  MAX_CACHE_BREAKPOINTS,
  CONVERSATION_BREAKPOINTS,
} from "../../../../src/adapters/providers/anthropic/cache.js";

type Block = { type: string; cache_control?: { type: string }; text?: string };

describe("anthropic cache breakpoints", () => {
  describe("buildCachedSystem", () => {
    it("TC-1: 정상 문자열 → cache_control 포함 단일 text 블록", () => {
      const out = buildCachedSystem("You are sponge");
      expect(out).toHaveLength(1);
      expect(out![0]).toMatchObject({ type: "text", text: "You are sponge" });
      expect(out![0]!.cache_control).toEqual({ type: "ephemeral" });
    });

    it("TC-2: undefined/빈 문자열 → undefined", () => {
      expect(buildCachedSystem(undefined)).toBeUndefined();
      expect(buildCachedSystem("")).toBeUndefined();
    });

    it("TC-3 (T-1366): system 은 stable 한 블록뿐 — variable 은 system 에 오지 않는다", () => {
      const out = buildCachedSystem("STABLE_PREFIX")!;
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ type: "text", text: "STABLE_PREFIX" });
      expect(out[0]!.cache_control).toEqual({ type: "ephemeral" });
    });

    it("TC-4 (T-1366): 같은 stable 이면 블록이 바이트 동일 (prefix 캐시 생존)", () => {
      const a = buildCachedSystem("STABLE_PREFIX")!;
      const b = buildCachedSystem("STABLE_PREFIX")!;
      expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    });

    it("TC-5: system의 breakpoint 소비는 1개 (예산 ≤4 유지)", () => {
      const out = buildCachedSystem("stable")!;
      const breakpoints = out.filter((b) => b.cache_control).length;
      expect(breakpoints).toBe(1);
    });
  });

  describe("applyToolCacheControl", () => {
    const tool = (name: string): Anthropic.Messages.Tool => ({
      name,
      description: "",
      input_schema: { type: "object" } as Anthropic.Messages.Tool["input_schema"],
    });

    it("TC-3: 마지막 tool에만 cache_control 부착", () => {
      const out = applyToolCacheControl([tool("a"), tool("b"), tool("c")]);
      expect((out[0] as { cache_control?: unknown }).cache_control).toBeUndefined();
      expect((out[1] as { cache_control?: unknown }).cache_control).toBeUndefined();
      expect((out[2] as { cache_control?: unknown }).cache_control).toEqual({ type: "ephemeral" });
    });

    it("TC-4: 빈 배열 그대로 + 원본 불변", () => {
      expect(applyToolCacheControl([])).toEqual([]);
      const tools = [tool("a"), tool("b")];
      applyToolCacheControl(tools);
      expect((tools[1] as { cache_control?: unknown }).cache_control).toBeUndefined();
    });
  });

  describe("applyConversationCacheControl (T-1366)", () => {
    const userMsg = (text: string): Anthropic.Messages.MessageParam => ({ role: "user", content: text });
    const asstMsg = (text: string): Anthropic.Messages.MessageParam => ({ role: "assistant", content: text });
    const toolResult = (id: string): Anthropic.Messages.MessageParam => ({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, content: "r" }],
    });

    function ccOf(msg: Anthropic.Messages.MessageParam): { type: string } | undefined {
      const c = msg.content;
      if (typeof c === "string") return undefined;
      const last = c[c.length - 1] as Block;
      return last.cache_control;
    }

    it("TC-5 (T-1366): 마지막 기록 메시지(역할 무관)에 표지, 이번 턴에는 없음", () => {
      // history = u1 a1 u2 a2 (4), this turn = u3
      const msgs = [userMsg("u1"), asstMsg("a1"), userMsg("u2"), asstMsg("a2"), userMsg("u3")];
      const out = applyConversationCacheControl(msgs, 4);
      expect(ccOf(out[3]!)).toEqual({ type: "ephemeral" }); // a2 — end of history
      expect(ccOf(out[4]!)).toBeUndefined(); // this turn carries the variable context
      expect(ccOf(out[0]!)).toBeUndefined();
      expect(ccOf(out[1]!)).toBeUndefined();
      expect(ccOf(out[2]!)).toBeUndefined();
    });

    it("TC-5b (T-1366): 도구 루프 — 기록 끝과 이번 run 의 마지막 tool_result 둘, 그 이전 결과엔 없음", () => {
      const msgs = [
        userMsg("u1"), asstMsg("a1"), // history (2)
        userMsg("turn"), asstMsg("call 1"), toolResult("t1"), asstMsg("call 2"), toolResult("t2"),
      ];
      const out = applyConversationCacheControl(msgs, 2);
      expect(ccOf(out[1]!)).toEqual({ type: "ephemeral" }); // a1 — end of history
      expect(ccOf(out[6]!)).toEqual({ type: "ephemeral" }); // last tool_result
      expect(ccOf(out[4]!)).toBeUndefined();
      expect(ccOf(out[2]!)).toBeUndefined(); // this turn
      expect(out.filter((m) => ccOf(m)).length).toBeLessThanOrEqual(CONVERSATION_BREAKPOINTS);
    });

    it("TC-8 (T-1834): 기록 끝이 빈 assistant 줄(안전 거절 뒤)이면 표지는 그 앞의 빈 아닌 블록으로", () => {
      // history = u1 "" (refusal), this turn = u2
      const msgs = [userMsg("u1"), asstMsg(""), userMsg("u2")];
      const out = applyConversationCacheControl(msgs, 2);
      expect(ccOf(out[0]!)).toEqual({ type: "ephemeral" });
      expect(out[1]!.content).toBe(""); // empty line is left untouched
      expect(ccOf(out[2]!)).toBeUndefined();
    });

    it("TC-8b (T-1834): 빈 text 블록 배열·공백 문자열도 건너뛰고, 앞 블록이 있으면 같은 메시지의 그 블록에", () => {
      const emptyBlocks: Anthropic.Messages.MessageParam = { role: "assistant", content: [{ type: "text", text: "" }] };
      const mixed: Anthropic.Messages.MessageParam = {
        role: "assistant",
        content: [{ type: "text", text: "kept" }, { type: "text", text: "  " }],
      };
      const out = applyConversationCacheControl([userMsg("u1"), emptyBlocks, userMsg("u2")], 2);
      expect(ccOf(out[0]!)).toEqual({ type: "ephemeral" });
      expect(out[1]).toEqual(emptyBlocks);
      const out2 = applyConversationCacheControl([userMsg("u1"), mixed, userMsg("u2")], 2);
      const blocks = out2[1]!.content as Block[];
      expect(blocks[0]!.cache_control).toEqual({ type: "ephemeral" });
      expect(blocks[1]!.cache_control).toBeUndefined();
    });

    it("TC-8c (T-1834): 기록 전체가 비어 있으면 기록 표지 0건 — 이번 run 의 tool_result 표지는 그대로", () => {
      const out = applyConversationCacheControl([asstMsg(""), userMsg("turn"), toolResult("t1")], 1);
      expect(ccOf(out[0]!)).toBeUndefined();
      expect(ccOf(out[2]!)).toEqual({ type: "ephemeral" });
    });

    it("TC-6: string content → cache_control 포함 text 블록으로 변환", () => {
      const out = applyConversationCacheControl([userMsg("hi"), userMsg("turn")], 1);
      const content = out[0]!.content as Block[];
      expect(Array.isArray(content)).toBe(true);
      expect(content[0]).toMatchObject({ type: "text", text: "hi" });
      expect(content[0]!.cache_control).toEqual({ type: "ephemeral" });
    });

    it("TC-7 (T-1366): 기록이 없고 도구 결과도 없으면 부착 0건 + 원본 불변", () => {
      const original = [userMsg("turn")];
      const out = applyConversationCacheControl(original, 0);
      expect(ccOf(out[0]!)).toBeUndefined();
      expect(typeof original[0]!.content).toBe("string"); // 원본 변형 없음

      const history = [userMsg("u1"), asstMsg("a1"), userMsg("turn")];
      applyConversationCacheControl(history, 2);
      expect(typeof history[1]!.content).toBe("string"); // 원본 변형 없음
    });

    it("TC-7b: 배열 content는 마지막 블록에만 부착", () => {
      const msg: Anthropic.Messages.MessageParam = {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: "r1" },
          { type: "text", text: "follow up" },
        ],
      };
      const out = applyConversationCacheControl([msg, userMsg("turn")], 1);
      const content = out[0]!.content as Block[];
      expect(content[0]!.cache_control).toBeUndefined();
      expect(content[1]!.cache_control).toEqual({ type: "ephemeral" });
      // 원본 불변
      expect((msg.content as Block[])[1]!.cache_control).toBeUndefined();
    });
  });

  it("budget 상수: prefix(2) + conversation(2) ≤ MAX", () => {
    expect(2 + CONVERSATION_BREAKPOINTS).toBeLessThanOrEqual(MAX_CACHE_BREAKPOINTS);
  });
});
