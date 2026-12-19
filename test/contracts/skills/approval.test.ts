import { describe, it, expect } from "vitest";
import fs from "node:fs";
import { Value } from "@sinclair/typebox/value";
import {
  ApprovalManifestSchema,
  newerApprovalManifestFormat,
  parseApprovalManifest,
} from "../../../src/contracts/skills/approval.js";
import { isSkillApproved } from "../../../src/core/skills/skill-approval.js";
import { SkillDraftStore } from "../../../src/platform/skills/draft-store.js";
import { makeTempDir, cleanupDir } from "../../helpers/temp-dir.js";
import { testApprovalsFileFor } from "../../helpers/skill-approvals.js";

const APPROVED_AT = "2026-09-13T00:00:00.000Z";

describe("parseApprovalManifest", () => {
  it("정상 매니페스트를 통과시킨다", () => {
    const raw = { briefing: { approvedAt: APPROVED_AT } };
    expect(parseApprovalManifest(raw)).toEqual(raw);
  });

  it("빈 매니페스트도 유효하다 — 승인된 것이 없는 정상 상태", () => {
    expect(parseApprovalManifest({})).toEqual({});
  });

  it("모르는 필드가 섞이면 거부한다 — 값 모양을 강제한다", () => {
    expect(
      parseApprovalManifest({ x: { approvedAt: "t", extra: 1 } }),
    ).toBeUndefined();
  });

  it("깨진 파일은 undefined — 빈 객체로 대체하지 않는다", () => {
    expect(parseApprovalManifest(null)).toBeUndefined();
    expect(parseApprovalManifest([])).toBeUndefined();
    expect(parseApprovalManifest({ x: "not-an-object" })).toBeUndefined();
  });
});

describe("승인 항목은 approvedAt 하나 (T-1731)", () => {
  it("record-no-sha256 recordApproval 이 쓴 항목의 칸은 approvedAt 하나이고 스키마를 통과한다", () => {
    const base = makeTempDir("sponge-approval-format-");
    try {
      const store = new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor });
      const recorded = store.recordApproval(base, "crawl", new Date("2026-11-09T00:00:00Z"));
      expect(recorded.ok).toBe(true);
      const raw: unknown = JSON.parse(fs.readFileSync(testApprovalsFileFor(base), "utf-8"));
      expect(Value.Check(ApprovalManifestSchema, raw)).toBe(true);
      const entry = (raw as Record<string, Record<string, unknown>>)["crawl"];
      expect(Object.keys(entry ?? {})).toEqual(["approvedAt"]);
    } finally {
      cleanupDir(base);
    }
  });

  it("approval-approvedAt-only $version 1 과 approvedAt 만 있는 항목은 승인으로 읽힌다", () => {
    const parsed = parseApprovalManifest({ $version: 1, crawl: { approvedAt: APPROVED_AT } });
    expect(parsed).toEqual({ crawl: { approvedAt: APPROVED_AT } });
    expect(isSkillApproved(parsed, "crawl")).toBe(true);
  });

  it("approval-sha256-closed 항목에 sha256 이 남아 있으면 승인이 아니고 더 새 기록(fields)으로 판정된다", () => {
    const raw = { crawl: { sha256: "a".repeat(64), approvedAt: APPROVED_AT } };
    expect(parseApprovalManifest(raw)).toBeUndefined();
    expect(isSkillApproved(parseApprovalManifest(raw), "crawl")).toBe(false);
    expect(newerApprovalManifestFormat(raw)).toEqual({ kind: "fields", paths: ["/crawl/sha256"] });
  });

  it("approval-files-closed 항목에 files 가 남아 있으면 승인이 아니고 더 새 기록(fields)으로 판정된다", () => {
    const raw = { crawl: { approvedAt: APPROVED_AT, files: { "/abs/crawl.py": "b".repeat(64) } } };
    expect(parseApprovalManifest(raw)).toBeUndefined();
    expect(newerApprovalManifestFormat(raw)).toEqual({ kind: "fields", paths: ["/crawl/files"] });
  });
});

describe("승인 기록의 더 새 모양 (T-1542)", () => {
  const entry = { approvedAt: "2026-11-26T00:00:00.000Z" };

  it("T-1542 최상위·항목 안 모르는 칸 어느 쪽도 승인으로 읽지 않는다 — 판정 함수만 newer 를 낸다", () => {
    const nested = { s: { ...entry, futureField: 1 } };
    expect(parseApprovalManifest(nested)).toBeUndefined();
    expect(newerApprovalManifestFormat(nested)).toEqual({ kind: "fields", paths: ["/s/futureField"] });
    expect(newerApprovalManifestFormat({ s: entry })).toBeUndefined();
    expect(newerApprovalManifestFormat({ s: { approvedAt: 5 } })).toBeUndefined();
  });
});

describe("승인 기록의 판 표지 $version — 읽기만 (T-1657)", () => {
  const entry = { approvedAt: "2026-11-27T00:00:00.000Z" };

  it("T-1657 RV-5 $version: 1 은 스킬이 아니다 — 읽은 map 에서 빠지고 newer 도 아니다", () => {
    const raw = { $version: 1, a: entry };
    const parsed = parseApprovalManifest(raw);
    expect(parsed).toEqual({ a: entry });
    expect(Object.keys(parsed ?? {})).toEqual(["a"]);
    expect(isSkillApproved(parsed, "$version")).toBe(false);
    expect(newerApprovalManifestFormat(raw)).toBeUndefined();
  });

  it("T-1657 RV-6 $version 이 없으면 판 1 — 지금 모양 기록·빈 기록은 지금과 같다", () => {
    expect(parseApprovalManifest({ a: entry })).toEqual({ a: entry });
    expect(parseApprovalManifest({})).toEqual({});
  });

  it("T-1657 RV-9 $version: 2 는 항목 모양과 상관없이 판 newer 이고 승인으로 읽지 않는다", () => {
    for (const raw of [{ $version: 2, a: entry }, { $version: 2, a: { shape: "unknown" } }, { $version: 2 }]) {
      expect(newerApprovalManifestFormat(raw)).toEqual({ kind: "version", found: 2, known: 1 });
      expect(parseApprovalManifest(raw)).toBeUndefined();
    }
  });

  it("T-1657 RV-13 $version: 1 + 항목 안 모르는 칸은 fields newer", () => {
    const raw = { $version: 1, a: { ...entry, extra: 1 } };
    expect(parseApprovalManifest(raw)).toBeUndefined();
    expect(newerApprovalManifestFormat(raw)).toEqual({ kind: "fields", paths: ["/a/extra"] });
  });

  it("T-1657 RV-14 낮거나 이상한 $version 은 깨짐", () => {
    for (const marker of [0, "2", 1.5, null, {}]) {
      const raw = { $version: marker, a: entry };
      expect(parseApprovalManifest(raw)).toBeUndefined();
      expect(newerApprovalManifestFormat(raw)).toBeUndefined();
    }
  });

  it("T-1657 RV-15 스킬 이름 version 은 그대로 스킬이다", () => {
    expect(parseApprovalManifest({ version: entry })).toEqual({ version: entry });
    expect(isSkillApproved(parseApprovalManifest({ version: entry }), "version")).toBe(true);
    expect(parseApprovalManifest({ version: 2 })).toBeUndefined();
    expect(newerApprovalManifestFormat({ version: 2 })).toBeUndefined();
  });
});

describe("지금 승인 기록의 읽기 결과는 그대로다 (T-1766)", () => {
  const entry = { approvedAt: APPROVED_AT };

  it("T-1766 RG-3 표지 없는 기록과 빈 기록은 정상이다", () => {
    for (const raw of [{ a: entry }, {}]) {
      expect(parseApprovalManifest(raw)).toStrictEqual(raw);
      expect(newerApprovalManifestFormat(raw)).toBeUndefined();
    }
  });

  it("T-1766 RG-8 한 항목에 모르는 칸이 있으면 다른 항목도 승인되지 않는다 — 아는 부분을 쓰지 않는다", () => {
    const entries = { good: entry, bad: { ...entry, revoked: true } };
    for (const raw of [entries, { $version: 1, ...entries }]) {
      const parsed = parseApprovalManifest(raw);
      expect(parsed).toBeUndefined();
      expect(isSkillApproved(parsed, "good")).toBe(false);
      expect(newerApprovalManifestFormat(raw)).toEqual({ kind: "fields", paths: ["/bad/revoked"] });
    }
  });
});
