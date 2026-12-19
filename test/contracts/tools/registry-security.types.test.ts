/**
 * T-1516 — 보안 사실(`security`)은 필수이고 광고 정의에는 없다.
 * 이 파일의 판정은 `pnpm typecheck` 다 — 아래 `@ts-expect-error` 줄이 타입 오류가 아니면 typecheck 가 실패한다.
 */
import { Type } from "@sinclair/typebox";
import { describe, expect, it } from "vitest";
import type { AdvertisedToolDefinition } from "../../../src/contracts/tools/registry.js";
import { defineTool } from "../../../src/adapters/tools/define-tool.js";
import { TEST_TOOL_SECURITY } from "../../helpers/tool-security.js";

describe("T1516 ToolDefinition.security 는 필수이고 광고되지 않는다", () => {
  it("T1516 S1 defineTool 의 3인자 호출은 타입 오류", () => {
    // @ts-expect-error — the security facts are a required argument.
    const missing = defineTool("t", "d", Type.Object({}));
    expect(missing.name).toBe("t");
  });

  it("T1516 S2 사실 한 칸을 뺀 객체는 타입 오류", () => {
    const { mutates: _dropped, ...partial } = TEST_TOOL_SECURITY;
    // @ts-expect-error — every fact field is required.
    const defined = defineTool("t", "d", Type.Object({}), partial);
    expect(defined.name).toBe("t");
  });

  it("T1516 S3 사실 칸에 undefined 는 타입 오류", () => {
    // @ts-expect-error — a fact is a boolean, never left undecided.
    const defined = defineTool("t", "d", Type.Object({}), { ...TEST_TOOL_SECURITY, mutates: undefined });
    expect(defined.name).toBe("t");
  });

  it("T1571 S5 probeRunsReal 칸을 빼거나 undefined 로 두면 타입 오류", () => {
    const { probeRunsReal: _dropped, ...partial } = TEST_TOOL_SECURITY;
    // @ts-expect-error — the pre-check fact is required like every other field.
    const missing = defineTool("t", "d", Type.Object({}), partial);
    // @ts-expect-error — the pre-check fact is a boolean, never left undecided.
    const undecided = defineTool("t", "d", Type.Object({}), { ...TEST_TOOL_SECURITY, probeRunsReal: undefined });
    expect([missing.name, undecided.name]).toEqual(["t", "t"]);
  });

  it("T1516 S4 광고 정의 타입에는 security 키가 없다", () => {
    const advertised: AdvertisedToolDefinition = { name: "t", description: "d", inputSchema: {} };
    // @ts-expect-error — listings never carry the security facts.
    expect(advertised.security).toBeUndefined();
  });
});
