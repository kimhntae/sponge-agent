/** T-555 D3 — 모델 캐시 파일의 경계 검사: 바깥이 틀리면 null, 항목은 틀린 것만 뺀다. */
import { describe, expect, it } from "vitest";
import { parseModelCacheFile } from "../../../src/contracts/models/model-cache-file.js";
import { parseProfileStateFile } from "../../../src/contracts/models/profile-state.js";

const ENTRY = { profileId: "a", provider: "anthropic", model: "claude-sonnet-5-5", isDefault: true, contextWindow: 200000 };

describe("parseModelCacheFile", () => {
  it("T555-D3-01 정상 파일은 같은 값", () => {
    const file = { fetchedAt: 1, profiles: [ENTRY] };
    expect(parseModelCacheFile(file)).toEqual(file);
  });

  it("T555-D3-02 바깥 모양이 틀리면 null", () => {
    for (const raw of [{ fetchedAt: 1, profiles: {} }, { fetchedAt: "1", profiles: [] }, [ENTRY], null, "x"]) {
      expect(parseModelCacheFile(raw), JSON.stringify(raw)).toBeNull();
    }
  });

  it("T555-D3-03 틀린 항목만 빠진다", () => {
    const { profileId: _drop, ...noId } = ENTRY;
    const parsed = parseModelCacheFile({ fetchedAt: 1, profiles: [ENTRY, noId, { ...ENTRY, profileId: "b", isDefault: false }] });
    expect(parsed?.profiles.map((p) => p.profileId)).toEqual(["a", "b"]);
  });
});

describe("parseModelCacheFile — unlisted (T-2042)", () => {
  it("적힌 provider 를 읽고, 틀린 값은 그 칸만 뺀다", () => {
    const file = { fetchedAt: 1, profiles: [ENTRY] };
    expect(parseModelCacheFile({ ...file, unlisted: ["anthropic"] })).toEqual({ ...file, unlisted: ["anthropic"] });
    expect(parseModelCacheFile({ ...file, unlisted: "anthropic" })).toEqual(file);
    expect(parseModelCacheFile({ ...file, unlisted: ["openai", 3] })).toEqual({ ...file, unlisted: ["openai"] });
  });
});

describe("parseProfileStateFile", () => {
  it("T555-D3-06 정상 상태 맵은 같은 값", () => {
    const file = { p1: { profileId: "p1", errorCount: 2, cooldownUntil: 5 } };
    expect(parseProfileStateFile(file)).toEqual(file);
  });

  it("T1357-05 lastUsedAt 칸이 없는 새 항목도, 있는 옛 항목도 통과한다", () => {
    const fresh = { p1: { profileId: "p1", errorCount: 0 } };
    const legacy = { p1: { profileId: "p1", errorCount: 0, lastUsedAt: 999 } };
    expect(parseProfileStateFile(fresh)).toEqual(fresh);
    expect(parseProfileStateFile(legacy)).toEqual(legacy);
  });

  it("T555-D3-07 파일 단위로 실패한다", () => {
    for (const raw of [[], { p1: "x" }, { p1: { profileId: "p1", errorCount: "2" } }]) {
      expect(parseProfileStateFile(raw), JSON.stringify(raw)).toBeUndefined();
    }
  });
});

describe("parseModelCacheFile — providers (T-2121)", () => {
  const file = { fetchedAt: 1, profiles: [ENTRY], unlisted: ["openai"] };

  it("T-2121 C01 업체 이름 목록을 읽고, 칸이 없는 옛 파일은 없는 채로 읽는다", () => {
    expect(parseModelCacheFile({ ...file, providers: ["anthropic", "openai"] })).toEqual({ ...file, providers: ["anthropic", "openai"] });
    const old = parseModelCacheFile(file);
    expect(old).toEqual(file);
    expect(old?.providers).toBeUndefined();
  });

  it("T-2121 C02 모양이 틀린 칸은 통째로 없는 것이 되고 나머지는 그대로다", () => {
    for (const providers of ["anthropic", null, {}, ["anthropic", 1]]) {
      const parsed = parseModelCacheFile({ ...file, providers });
      expect(parsed, JSON.stringify(providers)).toEqual(file);
      expect(parsed?.providers).toBeUndefined();
    }
  });
});

describe("parseModelCacheFile — maxOutputTokens (T-2057)", () => {
  it("T-2057 C1 칸이 없는 옛 파일도, 있는 파일도 입력 그대로 읽힌다", () => {
    const old = { profiles: [ENTRY], fetchedAt: 1 };
    const parsed = parseModelCacheFile(old);
    expect(parsed).toEqual(old);
    expect("maxOutputTokens" in parsed!.profiles[0]!).toBe(false);
    const current = { profiles: [{ ...ENTRY, maxOutputTokens: 128_000 }], fetchedAt: 1 };
    expect(parseModelCacheFile(current)).toEqual(current);
  });

  it("T-2057 C2 틀린 값이 든 항목만 빠지고 파일과 다른 항목은 읽힌다", () => {
    for (const maxOutputTokens of [0, -1, "128000", null]) {
      const bad = { ...ENTRY, profileId: "bad", maxOutputTokens };
      expect(parseModelCacheFile({ profiles: [ENTRY, bad], fetchedAt: 1 })?.profiles, String(maxOutputTokens)).toEqual([ENTRY]);
    }
  });
});
