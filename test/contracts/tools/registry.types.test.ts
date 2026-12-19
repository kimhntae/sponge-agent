/**
 * T-1284 — 입력 검사기(`parseInput`) 없는 도구 정의는 컴파일되지 않고, 광고 정의에는 검사기가 없다.
 * 이 파일의 판정은 `pnpm typecheck` 다 — 아래 `@ts-expect-error` 줄이 타입 오류가 아니면 typecheck 가 실패한다.
 */
import { Type, type Static } from "@sinclair/typebox";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { ParseResult } from "../../../src/contracts/parse.js";
import type { AdvertisedToolDefinition, ToolDefinition } from "../../../src/contracts/tools/registry.js";
import { defineTool, implementTool } from "../../../src/adapters/tools/define-tool.js";
import { TEST_TOOL_SECURITY } from "../../helpers/tool-security.js";

describe("T-1284 ToolDefinition.parseInput 은 필수", () => {
  it("R1-a 손으로 쓴 정의(검사기 없음)는 타입 오류", () => {
    // @ts-expect-error — parseInput is required; a definition without an input check does not compile.
    const handWritten: ToolDefinition = { name: "t", description: "d", inputSchema: {} };
    expect(handWritten.name).toBe("t");
  });

  it("R1-b defineTool 결과는 단언 없이 ToolDefinition 이다", () => {
    const defined: ToolDefinition = defineTool("t", "d", Type.Object({ a: Type.String() }), TEST_TOOL_SECURITY);
    expect(defined.parseInput({ a: "x" })).toEqual({ ok: true, value: { a: "x" } });
  });

  it("R2-a 광고 정의에는 parseInput 키가 없다(타입)", () => {
    const advertised: AdvertisedToolDefinition = { name: "t", description: "d", inputSchema: {} };
    // @ts-expect-error — listings never carry the input check.
    expect(advertised.parseInput).toBeUndefined();
  });
});

describe("T-1548 정의가 입력 타입을 지닌다", () => {
  const S = Type.Object({ a: Type.String() }, { additionalProperties: false });

  it("T1548 R1 ToolDefinition<I> 는 ToolDefinition[]·광고 타입에 그대로 들어간다", () => {
    const typed: ToolDefinition<{ a: string }> = defineTool("t", "d", S, TEST_TOOL_SECURITY);
    const list: ToolDefinition[] = [typed];
    const { parseInput: _parse, security: _security, ...advertised } = typed;
    const shown: AdvertisedToolDefinition = advertised;
    expectTypeOf(shown).toEqualTypeOf<AdvertisedToolDefinition>();
    expect(list[0]?.parseInput({ a: "x" })).toEqual({ ok: true, value: { a: "x" } });
  });

  it("T1548 R2 implementTool(defineTool(S), body) 의 입력 타입은 Static<S>, parse 를 준 정의는 그 반환 타입", async () => {
    const plain = defineTool("t", "d", S, TEST_TOOL_SECURITY);
    implementTool(plain, {
      execute: async (input) => {
        expectTypeOf(input).toEqualTypeOf<Static<typeof S>>();
        return input.a;
      },
    });
    const parse = (raw: unknown): ParseResult<{ readonly n: number }> => ({
      ok: true,
      value: { n: typeof raw === "number" ? raw : 0 },
    });
    const refined = defineTool("r", "d", S, TEST_TOOL_SECURITY, parse);
    expectTypeOf(refined).toEqualTypeOf<ToolDefinition<{ readonly n: number }>>();
    const tool = implementTool(refined, {
      execute: async (input) => {
        expectTypeOf(input).toEqualTypeOf<{ readonly n: number }>();
        return input.n;
      },
    });
    expect(await tool.execute(3, new AbortController().signal)).toBe(3);
  });
});

