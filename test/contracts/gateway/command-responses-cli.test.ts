/** T-1242 RD — CLI 가 읽던 남은 응답(resume·history·skill·project)의 리더: 정상·필드 없음·틀린 타입·null. */
import { describe, expect, it } from "vitest";
import {
  parseBuiltinSkills,
  parseUnmetSkills,
  parseProjectSwitchResponse,
  parseSessionHistoryResponse,
  parseSessionsResumeResponse,
  parseSkillApproveResponse,
  parseSkillRestoreResponse,
  parseSkillSetEnabledResponse,
  parseSkillShowResponse,
  readTranscriptLines,
} from "../../../src/contracts/gateway/command-responses.js";

const LINE = { role: "user", text: "안녕", runId: "r1" };

describe("RD-1 parseSessionsResumeResponse", () => {
  it("정상 — 줄과 버린 수", () => {
    expect(parseSessionsResumeResponse({ ok: true, messages: [LINE, { bad: 1 }] })).toEqual({
      ok: true,
      messages: [LINE],
      dropped: 1,
      newerLines: 0,
    });
  });
  it("T-1752 NL-10 newerLines 3 은 그대로 읽는다", () => {
    expect(parseSessionsResumeResponse({ ok: true, messages: [LINE], newerLines: 3 })).toMatchObject({ ok: true, messages: [LINE], newerLines: 3 });
  });
  it("T-1752 NL-11 칸이 없거나(옛 Gateway) 틀린 값이면 0, 줄은 그대로", () => {
    expect(parseSessionsResumeResponse({ ok: true, messages: [LINE] })).toMatchObject({ messages: [LINE], newerLines: 0 });
    for (const bad of [-1, "3", 1.5, null]) {
      expect(parseSessionsResumeResponse({ ok: true, messages: [LINE], newerLines: bad })).toMatchObject({ messages: [LINE], newerLines: 0 });
    }
  });
  it("null · ok 가 true 아님 · 사유 비문자열 → invalid_response", () => {
    expect(parseSessionsResumeResponse(null)).toEqual({ ok: false, reason: "invalid_response" });
    expect(parseSessionsResumeResponse({ ok: "yes" })).toEqual({ ok: false, reason: "invalid_response" });
    expect(parseSessionsResumeResponse({ ok: false, reason: 3 })).toEqual({ ok: false, reason: "invalid_response" });
    expect(parseSessionsResumeResponse({ ok: false, reason: "busy" })).toEqual({ ok: false, reason: "busy" });
  });
});

describe("RD-2 readTranscriptLines", () => {
  it("정상 배열은 순서대로, 배열 아니면 빈 목록", () => {
    expect(readTranscriptLines([LINE, LINE])).toEqual({ messages: [LINE, LINE], dropped: 0 });
    expect(readTranscriptLines("x")).toEqual({ messages: [], dropped: 0 });
    expect(readTranscriptLines(undefined)).toEqual({ messages: [], dropped: 0 });
  });
});

describe("RD-3 parseSkillShowResponse", () => {
  it.each<[unknown, { tier?: string; content: string }]>([
    [{ tier: "user", content: "b" }, { tier: "user", content: "b" }],
    [{ tier: 3, content: "b" }, { content: "b" }],
    [{ tier: "active" }, { tier: "active", content: "" }],
    [{ content: 5 }, { content: "5" }],
    [null, { content: "" }],
  ])("%j", (payload, expected) => {
    expect(parseSkillShowResponse(payload)).toEqual(expected);
  });
});

describe("RD-4 parseSkillApproveResponse", () => {
  it.each<[unknown, { userPromoted: boolean; userPromotionError?: string }]>([
    [{ userPromoted: 1 }, { userPromoted: true }],
    [{ userPromoted: 0 }, { userPromoted: false }],
    [{}, { userPromoted: false }],
    [{ userPromotionError: "x" }, { userPromoted: false, userPromotionError: "x" }],
    [{ userPromotionError: 42 }, { userPromoted: false, userPromotionError: "42" }],
    [{ userPromotionError: null }, { userPromoted: false }],
    [null, { userPromoted: false }],
  ])("%j", (payload, expected) => {
    expect(parseSkillApproveResponse(payload)).toEqual(expected);
  });
});

describe("RD-5 parseSkillRestoreResponse", () => {
  it("문자열만 이름으로", () => {
    expect(parseSkillRestoreResponse({ skillName: "s" })).toEqual({ skillName: "s" });
    expect(parseSkillRestoreResponse({ skillName: 7 })).toEqual({});
    expect(parseSkillRestoreResponse({})).toEqual({});
    expect(parseSkillRestoreResponse(null)).toEqual({});
  });
});

describe("RD-6 parseProjectSwitchResponse", () => {
  it("빈·비문자열 키와 kickoff 는 없음, text 는 문자열 아니면 빈 줄", () => {
    expect(parseProjectSwitchResponse({ sessionKey: "", kickoff: 3 })).toEqual({ text: "" });
    expect(parseProjectSwitchResponse({ sessionKey: "k", kickoff: "go", text: "t" })).toEqual({ sessionKey: "k", kickoff: "go", text: "t" });
    expect(parseProjectSwitchResponse(null)).toEqual({ text: "" });
  });
});

describe("RD-7 parseSessionHistoryResponse", () => {
  it("모양이 틀린 항목은 빼고, channel·current 는 있을 때만", () => {
    expect(
      parseSessionHistoryResponse({
        sessions: [
          { sessionId: "a", closedAt: "t", preview: "p", channel: "telegram", current: true },
          { sessionId: "", closedAt: "t" },
          { sessionId: "b", closedAt: 1 },
          null,
          { sessionId: "c", closedAt: "t", preview: 3, current: "yes" },
        ],
      }),
    ).toEqual([
      { sessionId: "a", closedAt: "t", preview: "p", channel: "telegram", current: true },
      { sessionId: "c", closedAt: "t", preview: "" },
    ]);
    expect(parseSessionHistoryResponse({})).toEqual([]);
    expect(parseSessionHistoryResponse(null)).toEqual([]);
  });
});

describe("RD-3 parseSkillShowResponse — unused (T-2388)", () => {
  const state = { enabled: false, missingBins: ["gh"], missingEnvs: [] };
  it("맞는 모양은 그대로 싣는다", () => {
    expect(parseSkillShowResponse({ tier: "bundled", content: "b", unused: state })).toEqual({ tier: "bundled", content: "b", unused: state });
  });
  it.each([["x"], [null], [[]], [{}], [{ ...state, enabled: "no" }], [{ ...state, missingBins: "gh" }], [{ ...state, missingBins: [3] }]])(
    "틀린 모양 %j 은 그 칸만 버린다",
    (unused) => {
      expect(parseSkillShowResponse({ tier: "bundled", content: "b", unused })).toEqual({ tier: "bundled", content: "b" });
    },
  );
});

describe("내장 스킬을 가린 스킬이 못 갖춘 것 (T-2389)", () => {
  const base = { name: "weather", enabled: true, missingBins: [], missingEnvs: ["OWN"] };
  const shadowUnmet = { missingBins: ["gh"], missingEnvs: ["KEY"] };
  /** 같은 항목을 `skill.list` 와 `skill.setEnabled` 답으로 읽는다. */
  const read = (item: Record<string, unknown>) => [
    parseBuiltinSkills({ builtin: [item] })[0],
    parseSkillSetEnabledResponse({ ...item, changed: true }),
  ];

  it("P1 맞는 칸은 그대로 실린다", () => {
    for (const got of read({ ...base, shadowedBy: "user", shadowUnmet })) expect(got).toMatchObject({ ...base, shadowedBy: "user", shadowUnmet });
  });

  it.each([
    "x", null, [], {}, { missingBins: "gh", missingEnvs: [] }, { missingBins: [3], missingEnvs: [] }, { missingBins: ["gh"] },
    { missingBins: [], missingEnvs: [] }, undefined,
  ])("P2·P4 틀리거나 없는 칸(%j)만 버리고 항목은 남긴다", (broken) => {
    for (const got of read({ ...base, shadowedBy: "project", shadowUnmet: broken })) {
      expect(got).toMatchObject({ ...base, shadowedBy: "project" });
      expect(got).not.toHaveProperty("shadowUnmet");
    }
  });

  it.each([{}, { shadowedBy: "elsewhere" }])("P3 가린 층을 모르면(%j) 칸도 없다", (shadow) => {
    for (const got of read({ ...base, ...shadow, shadowUnmet })) {
      expect(got).toMatchObject(base);
      expect(got).not.toHaveProperty("shadowedBy");
      expect(got).not.toHaveProperty("shadowUnmet");
    }
  });
});

describe("skill.list 의 unmet (T-2420)", () => {
  it.each([undefined, null, "x", 3, [], {}, { unmet: null }, { unmet: "x" }, { unmet: { name: "a" } }])("G2 칸이 없거나 목록이 아니면(%j) 빈 목록", (payload) => {
    expect(parseUnmetSkills(payload)).toEqual([]);
  });

  it("G3 틀린 항목만 빠진다", () => {
    const good = { name: "a", source: "user", missingBins: ["gh"], missingEnvs: [] };
    const { name: _name, ...nameless } = good;
    const unmet = [
      nameless, { ...good, name: "" }, { ...good, name: 3 }, { ...good, source: "bundled" }, { ...good, source: "elsewhere" },
      { ...good, missingBins: "gh" }, { ...good, missingEnvs: [3] }, null, "a", good,
    ];
    expect(parseUnmetSkills({ unmet })).toEqual([good]);
  });
});
