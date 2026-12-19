/**
 * T-555 D6 — 게이트 입력 타입은 계약의 타입 매개변수로 약속한다(런타임 재단언 없음). 판정은 `typecheck:test`.
 */
import { describe, expectTypeOf, it } from "vitest";
import { BashPermissionGate, type BashGateInput } from "../../../../src/adapters/tools/bash/permission-gate.js";
import type { PermissionGate, PermissionResult } from "../../../../src/contracts/permission/types.js";
import type { ToolDefinition } from "../../../../src/contracts/tools/registry.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

describe("PermissionGate<I> (T-555 D6)", () => {
  it("T555-D6-01 BashPermissionGate 는 PermissionGate<BashGateInput> 에 대입된다", () => {
    const gate: PermissionGate<BashGateInput> = new BashPermissionGate({});
    expectTypeOf(gate.checkTool).parameter(1).toEqualTypeOf<BashGateInput>();
  });

  it("T555-D6-02 BashGateInput 이 아닌 값은 컴파일되지 않는다", () => {
    const gate: PermissionGate<BashGateInput> = new BashPermissionGate({});
    const tool: ToolDefinition = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);
    const check = () =>
      // @ts-expect-error — 모르는 필드뿐인 객체는 BashGateInput 이 아니다
      gate.checkTool(tool, { notACommand: 1 }, { channelId: "c", channelType: "cli" });
    expectTypeOf(check).returns.toEqualTypeOf<Promise<PermissionResult>>();
  });

  it("T-1109 G-B3 leaveToKernel 은 커널 백엔드 이름만 받는다", () => {
    expectTypeOf<NonNullable<BashGateInput["leaveToKernel"]>>().toEqualTypeOf<"macos-seatbelt" | "linux-bwrap">();
    // @ts-expect-error — a backend name outside the union is not a gate input
    const wrong: BashGateInput = { command: "ls", leaveToKernel: "freebsd-jail" };
    expectTypeOf(wrong).toEqualTypeOf<BashGateInput>();
  });

  it("T555-D6-03 타입 인자 없는 PermissionGate 의 입력은 unknown 이다", () => {
    const open: PermissionGate = { checkTool: async () => ({ verdict: "allow" }) };
    expectTypeOf(open.checkTool).parameter(1).toEqualTypeOf<unknown>();
  });
});
