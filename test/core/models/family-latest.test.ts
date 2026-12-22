import { describe, expect, it } from "vitest";
import { resolveFamilyLatest, resolveLiveAliases } from "../../../src/core/models/family-latest.js";
import type { ModelProfileEntry } from "../../../src/contracts/gateway/payloads.js";

const a = (model: string, provider = "anthropic"): ModelProfileEntry => ({
  profileId: model, provider, model, isDefault: false,
});

describe("resolveFamilyLatest", () => {
  it("버전이 가장 높은 모델을 고른다 — 목록 순서와 무관", () => {
    const list = [a("claude-sonnet-5"), a("claude-sonnet-5-5"), a("claude-sonnet-4-6")];
    expect(resolveFamilyLatest(list, "sonnet")).toBe("claude-sonnet-5-5");
    expect(resolveFamilyLatest([...list].reverse(), "sonnet")).toBe("claude-sonnet-5-5");
  });

  it("새 세대(코드에 없던 버전)도 자동으로 따라간다", () => {
    expect(resolveFamilyLatest([a("claude-opus-5-5"), a("claude-opus-6")], "opus")).toBe("claude-opus-6");
  });

  it("같은 버전이면 날짜 스냅샷보다 별칭형 ID를 고른다", () => {
    const list = [a("claude-haiku-4-5-20251001"), a("claude-haiku-4-5")];
    expect(resolveFamilyLatest(list, "haiku")).toBe("claude-haiku-4-5");
    expect(resolveFamilyLatest([a("claude-haiku-4-5-20251001")], "haiku")).toBe("claude-haiku-4-5-20251001");
  });

  it("다른 family·provider·fable은 후보가 아니다", () => {
    const list = [a("claude-opus-5-5"), a("cc-claude-sonnet-9", "claudecode"), a("claude-fable-5-1")];
    expect(resolveFamilyLatest(list, "sonnet")).toBeUndefined();
  });
});

describe("resolveLiveAliases", () => {
  it("후보가 있는 family만 담는다", () => {
    expect(resolveLiveAliases([a("claude-sonnet-5-5"), a("claude-opus-5-5")])).toEqual({
      sonnet: "claude-sonnet-5-5",
      opus: "claude-opus-5-5",
    });
  });

  it("빈 목록이면 빈 객체", () => {
    expect(resolveLiveAliases([])).toEqual({});
  });
});

describe("T-2166 부 번호 10 이상", () => {
  it("F1 5.10 이 5.9·5.1 보다 최신이다 — 목록 순서와 무관", () => {
    const list = [a("claude-opus-5-9"), a("claude-opus-5-10"), a("claude-opus-5-1")];
    expect(resolveFamilyLatest(list, "opus")).toBe("claude-opus-5-10");
    expect(resolveFamilyLatest([...list].reverse(), "opus")).toBe("claude-opus-5-10");
  });

  it("F2 같은 5.10 이면 날짜 없는 ID를 고른다", () => {
    const list = [a("claude-opus-5-10-20261201"), a("claude-opus-5-10"), a("claude-opus-5-9")];
    expect(resolveFamilyLatest(list, "opus")).toBe("claude-opus-5-10");
  });
});
