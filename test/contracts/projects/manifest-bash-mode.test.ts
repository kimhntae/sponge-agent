import { describe, it, expect } from "vitest";
import { CURRENT_TEMPLATE_VERSION, validateProjectManifest } from "../../../src/contracts/projects/manifest.js";

/**
 * `agent` 는 필수·열린 객체다. 은퇴한 키(`bashMode` 2026-09-26, `toolProfile` 2026-11-25, `model`·`tone` T-553)는 더 이상
 * 벗기지도 경고하지도 않는다(T-1731) — 열린 객체라 남아 있어도 로드되고 아무것도 읽지 않는다.
 */
function manifest(agent: unknown, extra: Record<string, unknown> = {}) {
  return {
    name: "daily",
    createdAt: "2026-08-29T00:00:00.000Z",
    templateVersion: CURRENT_TEMPLATE_VERSION,
    agent,
    ...extra,
  };
}

describe("ProjectManifest — agent 칸", () => {
  it.each([null, "문자열", 42, [], undefined])("C-02 G3 agent가 %j여도 throw하지 않고 검증이 거부한다", (agent) => {
    expect(() => validateProjectManifest(manifest(agent))).not.toThrow();
    expect(validateProjectManifest(manifest(agent)).ok).toBe(false);
  });

  it("C-04 G3 agent의 미지 키는 여전히 통과한다 — 스키마를 조이지 않는다(영속 포맷 되돌리기 어려운 방향)", () => {
    const result = validateProjectManifest(manifest({ foo: 1 }));
    expect(result.ok).toBe(true);
  });

  it("C-05 T-1542 최상위 미지 키는 쓰기 가능한 값으로 통과하지 않는다 — 더 새 빌드의 칸으로 읽기 전용", () => {
    const result = validateProjectManifest(manifest({}, { unknownRoot: 1 }));
    expect(result.ok && result.readOnly).toEqual({ kind: "fields", paths: ["/unknownRoot"] });
    if (result.ok) expect("unknownRoot" in result.value).toBe(false);
  });

  it("C-07 정상 매니페스트는 그대로 통과한다", () => {
    const raw = manifest({});
    const result = validateProjectManifest(raw);
    expect(result).toEqual({ ok: true, value: raw });
  });

  it("T1506-C24 agent 칸이 아예 없으면 지금과 같이 실패한다 (agent 필수 유지)", () => {
    const { agent: _omit, ...noAgent } = manifest({});
    expect(validateProjectManifest(noAgent).ok).toBe(false);
  });
});
