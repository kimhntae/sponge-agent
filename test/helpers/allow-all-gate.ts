/**
 * 모든 명령을 통과시키는 bash 게이트 대용 — 배선·커널 반영만 보고 권한은 보지 않는 테스트용.
 *
 * 실물 `BashPermissionGate` 는 등급 입력(`sandbox`·`pathGrants`)이 없으면 묻지 않고 거부한다(2026-10-14).
 * 예전에는 `onConfirm: async () => true` 로 "항상 승인" 게이트를 만들었지만 그 경로가 사라졋다.
 */
import type { PermissionGate } from "../../src/contracts/permission/types.js";

export function allowAllGate(): PermissionGate {
  return { checkTool: async () => ({ verdict: "allow" }) };
}
