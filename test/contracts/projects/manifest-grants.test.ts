/**
 * 영속 포맷 `grants` — project-fs-boundary Phase B §5 (c) T-B34~T-B36 (D-B5·D-B11-5, R1 영속 포맷).
 *
 * T-B37(grants 는 권한 지문에 넣지 않는다)은 지문과 함께 없어졌다 — 마지막 권한 칸(도구 프로파일)이 빠져
 * 감사기가 project.json 을 더는 보지 않는다(T-1506). run 중 감사가 project.json 변경에 알리지 않는 것은
 * `test/app/security/protected-set-auditor.test.ts` 의 T1506-C62 가 본다.
 */
import { describe, it, expect } from "vitest";
import { validateProjectManifest, type ProjectManifest } from "../../../src/contracts/projects/manifest.js";

const base: ProjectManifest = {
  name: "daily",
  createdAt: "2026-01-01",
  templateVersion: 1,
  agent: {},
};
const grant = { path: "/o", mode: "write", grantedAt: "2026-09-24T00:00:00.000Z", via: "cli" } as const;

describe("ProjectManifest.grants", () => {
  it("T-B34 grants 있음·없음 둘 다 유효", () => {
    expect(validateProjectManifest({ ...base, grants: [grant] }).ok).toBe(true);
    expect(validateProjectManifest(base).ok).toBe(true);
  });

  it("T-B35 잘못된 grant는 거부 — mode delete·path 누락·미지 키", () => {
    expect(validateProjectManifest({ ...base, grants: [{ ...grant, mode: "delete" }] }).ok).toBe(false);
    const { path: _omit, ...noPath } = grant;
    expect(validateProjectManifest({ ...base, grants: [noPath] }).ok).toBe(false);
    expect(validateProjectManifest({ ...base, grants: [{ ...grant, scope: "all" }] }).ok).toBe(false);
  });

  it("T-B36 JSON 왕복에서 grants가 순서대로 보존된다", () => {
    const grants = [grant, { ...grant, path: "/o2", mode: "read" as const }];
    const parsed = validateProjectManifest(JSON.parse(JSON.stringify({ ...base, grants })));
    expect(parsed.ok && parsed.value.grants).toEqual(grants);
  });
});
