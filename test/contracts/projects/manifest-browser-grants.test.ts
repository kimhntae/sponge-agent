/**
 * 영속 포맷 `browserGrants` (spec PM-26, T-046 design §4 R-8).
 */
import { describe, expect, it } from "vitest";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import {
  ProjectManifestSchema,
  validateProjectManifest,
  type ProjectManifest,
} from "../../../src/contracts/projects/manifest.js";

const base: ProjectManifest = {
  name: "daily",
  createdAt: "2026-01-01",
  templateVersion: 1,
  agent: {},
};
const grant = { site: "naver.com", domain: true, window: "anonymous", grantedAt: "2026-11-24T00:00:00.000Z", via: "cli" } as const;

describe("ProjectManifest.browserGrants", () => {
  it("PM-26 R-8 ① 없는 기존 파일도 ② 있는 파일도 읽는다", () => {
    expect(validateProjectManifest(base).ok).toBe(true);
    expect(validateProjectManifest({ ...base, browserGrants: [grant] }).ok).toBe(true);
  });

  it.each([
    ["창 종류 오타", { ...grant, window: "incognito" }],
    ["빈 호스트", { ...grant, site: "" }],
    ["모르는 범위 키", { ...grant, scope: "all" }],
    ["도메인 표시 누락", (({ domain: _d, ...rest }) => rest)(grant)],
  ])("PM-26 R-8 ③ 잘못된 항목은 거부 — %s", (_label, bad) => {
    expect(validateProjectManifest({ ...base, browserGrants: [bad] }).ok).toBe(false);
  });

  it("PM-26 R-8 ④ 쓰고 다시 읽으면 같고, 기존 grants 는 그대로", () => {
    const pathGrant = { path: "/o", mode: "read", grantedAt: "2026-01-01T00:00:00.000Z", via: "cli" } as const;
    const written = { ...base, grants: [pathGrant], browserGrants: [grant, { ...grant, site: "fin.land.naver.com", domain: false }] };
    const parsed = validateProjectManifest(JSON.parse(JSON.stringify(written)));
    expect(parsed.ok && parsed.value).toEqual(written);
  });

  it("PM-26 R-8 ⑤ browserGrants 를 지운 객체는 이 변경 전 스키마로도 통과한다 (되돌리기)", () => {
    // 변경 전 스키마 = 지금 스키마에서 browserGrants 만 뺀 닫힌 객체.
    const { browserGrants: _bg, ...beforeProps } = ProjectManifestSchema.properties;
    const before = Type.Object(beforeProps, { additionalProperties: false });
    const withField = { ...base, browserGrants: [grant] };
    expect(Value.Check(before, withField)).toBe(false);
    const { browserGrants: _drop, ...stripped } = withField;
    expect(Value.Check(before, stripped)).toBe(true);
  });
});
