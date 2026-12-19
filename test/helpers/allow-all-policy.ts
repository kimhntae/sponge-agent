/**
 * 모든 호출을 통과시키는 도구 정책 대용 — 정책이 아니라 스트리밍·배선·결과 처리를 보는 테스트용.
 *
 * `ExecutorDeps.toolPolicy` 가 필수가 되면서(2026-10-19, T-119) "정책 없음" 이라는 암묵의 허용이
 * 사라졌다. 전에 정책을 빼고 만들던 픽스처는 이 명시적 허용으로 같은 동작을 얻는다 — 판정을 보는
 * 테스트는 이것을 쓰지 않고 실물 엔진이나 거부 스텁을 넘긴다.
 */
import type { ToolPolicy } from "../../src/contracts/security/tool-policy.js";

export function allowAllPolicy(): ToolPolicy {
  return { check: () => "allow" };
}
