/** T-1242 RD — CLI 가 읽던 남은 응답(resume·history·skill·project)의 리더: 정상·필드 없음·틀린 타입·null. */
import { describe, expect, it } from "vitest";
import {
  parseProjectSwitchResponse,
  parseSessionHistoryResponse,
  parseSessionsResumeResponse,
  parseSkillApproveResponse,
  parseSkillRestoreResponse,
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
