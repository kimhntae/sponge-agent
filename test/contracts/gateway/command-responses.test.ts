/** T-555 D8 — CLI 슬래시 명령이 그리는 RPC 응답 리더: 틀린 필드·항목만 기본값/제외, 화면 전체는 지킨다. */
import { describe, expect, expectTypeOf, it } from "vitest";
import type { Static } from "@sinclair/typebox";
import {
  UsageRowSchema,
  parseBypassStateResponse,
  parseChatSendResponse,
  readRpcErrorLog,
  parseContextEntries,
  parseContextInspectResponse,
  parseModelSetResponse,
  parseModelsListResponse,
  parseSessionCompactResponse,
  parseUsageAggregates,
  readOkReason,
  readRpcErrorMessage,
  readStringList,
} from "../../../src/contracts/gateway/command-responses.js";
import type { UsageRow } from "../../../src/core/observability/usage-report.js";

const SECTION = { label: "system", tokens: 10, percentOfTotal: 50, group: "base" };
const ROW = {
  sessionKey: "project:a:main",
  model: "m",
  totalInputTokens: 1,
  totalOutputTokens: 2,
  totalCacheReadTokens: 3,
  totalCacheWriteTokens: 4,
};

describe("readRpcErrorMessage", () => {
  it("T555-D8-01 메시지 / 메시지 없음 / 오류 없음", () => {
    expect(readRpcErrorMessage({ error: { message: "m" } })).toBe("m");
    expect(readRpcErrorMessage({ error: {} })).toBe("unknown");
    expect(readRpcErrorMessage({})).toBeUndefined();
  });
});

describe("parseContextInspectResponse", () => {
  const OK = { sections: [SECTION], totalTokens: 20, windowTokens: 100, percentOfWindow: 20, toolCount: 3, messageCount: 4 };

  it("T555-D8-02 정상 응답은 같은 숫자·섹션", () => {
    expect(parseContextInspectResponse(OK)).toEqual(OK);
  });

  it("T555-D8-03 숫자 하나가 문자열이면 0, 틀린 섹션만 빠진다", () => {
    const parsed = parseContextInspectResponse({ ...OK, toolCount: "3", sections: [SECTION, { label: 1 }] });
    expect(parsed.toolCount).toBe(0);
    expect(parsed.sections).toEqual([SECTION]);
    expect(parsed.totalTokens).toBe(20);
    expect(parsed.messageCount).toBe(4);
  });
});

describe("parseUsageAggregates · parseContextEntries · readStringList", () => {
  it("T555-D8-04 틀린 항목만 빠지고, 배열이 아니면 빈 목록", () => {
    expect(parseUsageAggregates({ aggregates: [ROW, { ...ROW, model: 1 }] })).toEqual([ROW]);
    expect(parseUsageAggregates({ aggregates: "x" })).toEqual([]);
  });

  it("T555-D8-05 context.list 의 틀린 항목만 빠진다", () => {
    expect(parseContextEntries({ entries: [{ key: "k", value: "v" }, { key: "k2", value: 2 }] })).toEqual([{ key: "k", value: "v" }]);
  });

  it("T555-D8-06 문자열 항목만 / 키 없음 / 배열 아님", () => {
    expect(readStringList({ active: ["a", 1, "b"] }, "active")).toEqual(["a", "b"]);
    expect(readStringList({}, "active")).toEqual([]);
    expect(readStringList({ active: "a" }, "active")).toEqual([]);
  });

  it("T555-D8-08 core 가 내보내는 UsageRow 는 contracts 스키마의 Static 이다", () => {
    expectTypeOf<UsageRow>().toEqualTypeOf<Static<typeof UsageRowSchema>>();
  });
});

// ── T-578 — CLI 클라이언트가 행동하는 답(모델 목록·전환, session.init 실패, 압축, 초기화) ──

const PROFILE = { profileId: "p1", provider: "anthropic", model: "m1", isDefault: true };
const PROFILE2 = { profileId: "p2", provider: "ollama", model: "m2", isDefault: false, contextWindow: 8000 };
const NON_OBJECTS: unknown[] = [undefined, null, []];

describe("parseModelsListResponse", () => {
  it("T578-R01 정상 목록은 같은 항목·같은 순서", () => {
    expect(parseModelsListResponse({ models: [PROFILE, PROFILE2] })).toEqual([PROFILE, PROFILE2]);
  });

  it("T578-R02 깨진 항목만 빠지고, 목록이 아니거나 답이 객체가 아니면 빈 목록", () => {
    expect(parseModelsListResponse({ models: [PROFILE, { id: 3 }, "x", null] })).toEqual([PROFILE]);
    for (const payload of [{ models: "x" }, {}, ...NON_OBJECTS]) {
      expect(parseModelsListResponse(payload)).toEqual([]);
    }
  });
});

describe("parseModelSetResponse", () => {
  it("T578-R03 정상 답은 profileId·model", () => {
    expect(parseModelSetResponse({ profileId: "p1", model: "m1", provider: "anthropic" })).toEqual({
      profileId: "p1",
      model: "m1",
    });
  });

  it("T578-R04 둘 중 하나라도 비었거나 문자열이 아니면 undefined", () => {
    for (const payload of [{ model: "m1" }, { profileId: "p1", model: "" }, { profileId: 1, model: "m1" }, ...NON_OBJECTS]) {
      expect(parseModelSetResponse(payload)).toBeUndefined();
    }
  });
});

describe("readOkReason", () => {
  it("T578-R05 ok·reason 이 맞는 타입이면 그대로", () => {
    expect(readOkReason({ ok: false, reason: "busy" })).toEqual({ ok: false, reason: "busy" });
    const ok = readOkReason({ ok: true });
    expect(ok).toEqual({ ok: true });
    expect("reason" in ok).toBe(false);
  });

  it("T578-R06 ok 가 불리언이 아니면 없음 — false 로 바뀌지 않는다", () => {
    for (const payload of [{}, { ok: "false", reason: 5 }, { ok: 0 }, ...NON_OBJECTS]) {
      const read = readOkReason(payload);
      expect("ok" in read).toBe(false);
      expect("reason" in read).toBe(false);
    }
  });
});

describe("parseSessionCompactResponse", () => {
  it("T578-R07 ok·compacted 둘 다 true 면 압축됨", () => {
    expect(parseSessionCompactResponse({ ok: true, compacted: true, summary: "요약" })).toEqual({
      kind: "compacted",
      summary: "요약",
    });
  });

  it("T578-R08 ok 만 true 면 건너뜀", () => {
    expect(parseSessionCompactResponse({ ok: true, compacted: false, reason: "too short" })).toEqual({
      kind: "skipped",
      reason: "too short",
    });
    expect(parseSessionCompactResponse({ ok: true, compacted: false })).toEqual({ kind: "skipped" });
  });

  it("T578-R09 ok 가 불리언 true 가 아니면 실패", () => {
    expect(parseSessionCompactResponse({ ok: false, reason: "err" })).toEqual({ kind: "failed", reason: "err" });
    expect(parseSessionCompactResponse({ ok: false })).toEqual({ kind: "failed" });
    for (const payload of [{}, ...NON_OBJECTS, { ok: "true", compacted: true, summary: "s" }]) {
      expect(parseSessionCompactResponse(payload).kind).toBe("failed");
    }
  });

  it("T578-R10 compacted 가 불리언 true 가 아니면 건너뜀, 문자열 아닌 summary 는 빈 문자열", () => {
    expect(parseSessionCompactResponse({ ok: true, compacted: "yes", summary: "s" }).kind).toBe("skipped");
    expect(parseSessionCompactResponse({ ok: true, compacted: true })).toEqual({ kind: "compacted", summary: "" });
    expect(parseSessionCompactResponse({ ok: true, compacted: true, summary: 7 })).toEqual({ kind: "compacted", summary: "" });
  });

  it("T1211-P1 문자열 notice 는 세 갈래 모두에 실린다", () => {
    expect(parseSessionCompactResponse({ ok: true, compacted: true, summary: "s", notice: "n" })).toEqual({
      kind: "compacted",
      summary: "s",
      notice: "n",
    });
    expect(parseSessionCompactResponse({ ok: false, reason: "r", notice: "n" })).toEqual({
      kind: "failed",
      reason: "r",
      notice: "n",
    });
    expect(parseSessionCompactResponse({ ok: true, compacted: false, notice: "n" })).toEqual({
      kind: "skipped",
      notice: "n",
    });
  });

  it("T1211-P2 문자열이 아닌 notice 는 버린다", () => {
    for (const notice of [123, null, {}]) {
      expect(parseSessionCompactResponse({ ok: true, compacted: true, summary: "s", notice })).toEqual({
        kind: "compacted",
        summary: "s",
      });
      expect(parseSessionCompactResponse({ ok: false, reason: "r", notice })).toEqual({ kind: "failed", reason: "r" });
    }
  });

  it("T1211-P3 notice 가 없으면 결과에 키가 더해지지 않는다", () => {
    expect("notice" in parseSessionCompactResponse({ ok: true, compacted: true, summary: "s" })).toBe(false);
    expect("notice" in parseSessionCompactResponse({ ok: true, compacted: false, reason: "r" })).toBe(false);
    expect("notice" in parseSessionCompactResponse({ ok: false })).toBe(false);
  });
});

// ── T-672 — error 레코드와 chat.send 답 ────────────────────────────────────

describe("readRpcErrorLog (T-672)", () => {
  it("T672-E01 정상 오류는 code·message 그대로", () => {
    expect(readRpcErrorLog({ error: { code: "E", message: "m" } })).toEqual({ code: "E", message: "m" });
  });

  it("T672-E02 error 키가 있으면 값과 무관하게 오류, 없거나 답이 레코드가 아니면 undefined", () => {
    const empty = { code: "undefined", message: "undefined" };
    expect(readRpcErrorLog({})).toBeUndefined();
    for (const error of [undefined, null, "x", {}]) expect(readRpcErrorLog({ error })).toEqual(empty);
    for (const payload of [null, "str", 5]) expect(readRpcErrorLog(payload)).toBeUndefined();
  });

  it("T672-E03 문자열이 아닌 필드는 String() 판독", () => {
    expect(readRpcErrorLog({ error: { code: 42, message: false } })).toEqual({ code: "42", message: "false" });
  });
});

describe("readRpcErrorMessage 폴백 (T-672)", () => {
  it("T672-E04 문자열 message 만 문구, 그 밖은 폴백", () => {
    expect(readRpcErrorMessage({ error: {} }, "F")).toBe("F");
    expect(readRpcErrorMessage({ error: { message: "m" } }, "F")).toBe("m");
    expect(readRpcErrorMessage({}, "F")).toBeUndefined();
    expect(readRpcErrorMessage({ error: { message: 5 } }, "F")).toBe("F");
    expect(readRpcErrorMessage({ error: { message: null } }, "F")).toBe("F");
  });

  it("T672-E05 falsy error 와 레코드 아닌 답은 오류 없음", () => {
    for (const error of [undefined, null, false]) expect(readRpcErrorMessage({ error })).toBeUndefined();
    for (const payload of [null, 5]) expect(readRpcErrorMessage(payload)).toBeUndefined();
  });
});

describe("parseChatSendResponse (T-672)", () => {
  const MISMATCH = { ok: false, reason: "default-model-mismatch", savedProfileId: "s", fallbackProfileId: "f" };

  it("T672-S01 수락 답은 runId 만", () => {
    expect(parseChatSendResponse({ ok: true, runId: "r1" })).toEqual({ runId: "r1" });
  });

  it("T672-S02 문자열이 아닌 runId 는 없다", () => {
    expect(parseChatSendResponse({ ok: true, runId: 7 })).toEqual({});
    expect(parseChatSendResponse({ ok: true })).toEqual({});
  });

  it("T672-S03 project-deleted", () => {
    const answer = { ok: false, reason: "project-deleted", projectId: "news", text: "삭제됐어요" };
    expect(parseChatSendResponse(answer)).toEqual({ blocked: { kind: "project-deleted", text: "삭제됐어요" } });
  });

  it("T672-S04 project-deleted 에 문자열 text 가 없으면 blocked 없음", () => {
    expect(parseChatSendResponse({ ok: false, reason: "project-deleted" })).toEqual({});
    expect(parseChatSendResponse({ ok: false, reason: "project-deleted", text: 3 })).toEqual({});
  });

  it("T672-S05 mismatch 정상", () => {
    expect(parseChatSendResponse({ ...MISMATCH, profiles: [PROFILE, PROFILE2] })).toEqual({
      blocked: { kind: "default-model-mismatch", savedProfileId: "s", fallbackProfileId: "f", profiles: [PROFILE, PROFILE2] },
    });
  });

  it("T672-S06 mismatch 의 문자열 아닌 ID 는 빈 문자열", () => {
    const read = parseChatSendResponse({ ok: false, reason: "default-model-mismatch", savedProfileId: 1, profiles: [] });
    expect(read.blocked).toEqual({ kind: "default-model-mismatch", savedProfileId: "", fallbackProfileId: "", profiles: [] });
  });

  it("T672-S07 mismatch profiles 의 깨진 항목은 빠지고, 목록이 아니면 빈 목록", () => {
    const profilesOf = (profiles: unknown) => {
      const blocked = parseChatSendResponse({ ...MISMATCH, profiles }).blocked;
      return blocked?.kind === "default-model-mismatch" ? blocked.profiles : undefined;
    };
    expect(profilesOf([PROFILE, { profileId: 1 }, "x", null, PROFILE2])).toEqual([PROFILE, PROFILE2]);
    expect(profilesOf("x")).toEqual([]);
    expect(profilesOf(undefined)).toEqual([]);
  });

  it("T672-S08 레코드가 아닌 답은 빈 결과", () => {
    for (const payload of [null, "x", []]) expect(parseChatSendResponse(payload)).toEqual({});
  });

  it("T672-S09 모르는 reason 은 blocked 없음", () => {
    expect(parseChatSendResponse({ ok: false, reason: "other" })).toEqual({});
  });
});

describe("parseBypassStateResponse (T-1213)", () => {
  it("C1 boolean on 만 읽는다", () => {
    expect(parseBypassStateResponse({ on: true })).toBe(true);
    expect(parseBypassStateResponse({ on: false })).toBe(false);
  });

  it("C2 on 이 없으면 undefined", () => {
    expect(parseBypassStateResponse({})).toBeUndefined();
  });

  it("C3 문자열·숫자로는 켜지지 않는다", () => {
    expect(parseBypassStateResponse({ on: "true" })).toBeUndefined();
    expect(parseBypassStateResponse({ on: 1 })).toBeUndefined();
  });

  it("C4 객체가 아닌 답은 throw 없이 undefined", () => {
    for (const payload of [null, undefined, [], "on"]) expect(parseBypassStateResponse(payload)).toBeUndefined();
  });
});

describe("parseChatSendResponse — 사진 (T-2395)", () => {
  it("CR1 받은 장수 0 과 없음이 구별된다", () => {
    expect(parseChatSendResponse({ runId: "r", pictures: 2 })).toEqual({ runId: "r", pictures: 2 });
    expect(parseChatSendResponse({ runId: "r", pictures: 0 })).toEqual({ runId: "r", pictures: 0 });
    expect(parseChatSendResponse({ runId: "r" })).toEqual({ runId: "r" });
  });

  it.each([-1, 1.5, "2", null])("CR2 잘못된 pictures(%s)는 없음", (pictures) => {
    expect(parseChatSendResponse({ runId: "r", pictures })).toEqual({ runId: "r" });
  });

  it("CR3·CR4 pictures-owner-only 거절, text 가 없어도 거절로 읽는다", () => {
    const refused = { ok: false, reason: "pictures-owner-only" };
    expect(parseChatSendResponse({ ...refused, text: "소유자만" })).toEqual({ blocked: { kind: "pictures-owner-only", text: "소유자만" } });
    for (const text of [undefined, 3, ""]) {
      expect(parseChatSendResponse({ ...refused, text })).toEqual({ blocked: { kind: "pictures-owner-only" } });
    }
  });
});
