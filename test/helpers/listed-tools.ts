/**
 * 가짜 레지스트리의 `listTools` — 이 런타임이 아는 도구 이름 전부를 어떤 입력이든 받는 정의로 나열한다.
 *
 * `executeToolCall` 은 경로 선언·정책보다 먼저 이름이 레지스트리 목록에 있는지 본다(T-1219). 정책·승인·훅을 보려는
 * 테스트의 가짜 레지스트리가 `listTools: async () => []` 로 아무것도 나열하지 않으면 모든 호출이 "unknown tool" 로
 * 끝나 정책까지 가지 못한다. 운영 레지스트리(`CompositeToolRegistry`)는 나열하지 않은 이름을 실행하지 않으므로
 * 그 배치는 운영에 없는 모양이었다. 이 함수로 나열만 채운다 — 정의는 운영처럼 `defineTool` 로 만들고(T-1284 —
 * 검사기 없는 정의는 컴파일되지 않는다), 스키마는 `Type.Unknown()` 이라 입력 검증에 걸리지 않아 그 테스트가 보던
 * 판정은 그대로다.
 */
import { Type } from "@sinclair/typebox";
import type { ToolDefinition } from "../../src/contracts/tools/registry.js";
import { TOOL_CATALOG } from "../../src/adapters/tools/catalog.js";
import { defineTool } from "../../src/adapters/tools/define-tool.js";

/** 이름과 보안 사실은 정규 도구 목록(`TOOL_CATALOG`, T-1516)의 것 — 경로 선언·면제 두 목록의 이름과 같은 집합이다. */
export async function listKnownTools(): Promise<ToolDefinition[]> {
  return TOOL_CATALOG.map((entry) => defineTool(entry.name, "", Type.Unknown(), entry.security));
}
