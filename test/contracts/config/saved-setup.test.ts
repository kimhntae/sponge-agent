import { describe, expect, it } from "vitest";
import { readSavedSetup } from "../../../src/contracts/config/saved-setup.js";

/** 설정 파일은 손으로 고쳐졌거나 반쯤 깨져 있을 수 있다 — 깨진 필드 하나만 버리고 나머지는 살린다 (T-577 H5). */
describe("readSavedSetup — 필드 단위로 관대한 경계 파서", () => {
  it("H5-1 한 공급자의 키가 숫자여도 그 키만 빠지고 다른 공급자·언어·기본 모델·검색은 남는다", () => {
    const saved = readSavedSetup({
      language: "en",
      defaultModel: "claude-sonnet-5-5",
      providers: { anthropic: { apiKey: 42, enabled: true }, openai: { apiKey: "sk-o" } },
      tools: { web: { search: { enabled: true, brave: { apiKey: "bk" } } } },
      channels: { telegram: { enabled: true } },
    });

    expect(saved.providers.anthropic).toEqual({ enabled: true });
    expect(saved.providers.openai).toEqual({ apiKey: "sk-o" });
    expect(saved.language).toBe("en");
    expect(saved.defaultModel).toBe("claude-sonnet-5-5");
    expect(saved.webSearch).toEqual({ enabled: true, apiKeys: { brave: "bk" } });
    expect(saved.channels).toEqual({ telegram: { enabled: true } });
  });

  it("H5-2 빈칸뿐인 문자열·배열·원시값 절은 없는 것과 같다", () => {
    const saved = readSavedSetup({
      defaultModel: "   ",
      providers: ["anthropic"],
      tools: { web: { search: { enabled: "yes", brave: { apiKey: " " } } } },
      channels: "telegram",
    });

    expect(saved.defaultModel).toBeUndefined();
    expect(saved.providers).toEqual({});
    expect(saved.webSearch).toEqual({ enabled: undefined, apiKeys: {} });
    expect(saved.channels).toBeUndefined();
  });

  it("H5-3 객체가 아닌 입력은 빈 설정이다", () => {
    for (const raw of [undefined, null, "x", 3, []]) {
      expect(readSavedSetup(raw)).toEqual({
        language: undefined,
        providers: {},
        defaultModel: undefined,
        channels: undefined,
        webSearch: { enabled: undefined, apiKeys: {} },
      });
    }
  });
});

/** Freezes every nested object, so a caller that mutates its input throws instead of passing silently. */
function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

describe("readSavedSetup — 입력을 바꾸지 않는다 (T-586 G3)", () => {
  it("G3 깊게 동결한 설정도 던지지 않고 동결하지 않은 같은 입력과 결과가 같다", () => {
    const raw = () => ({
      language: "ko",
      defaultModel: "m",
      providers: { anthropic: { apiKey: "k" } },
      tools: { web: { search: { enabled: true, brave: { apiKey: "b" } } } },
      channels: { telegram: { enabled: true, botToken: "t" } },
    });
    const frozen = deepFreeze(raw());
    const before = JSON.stringify(frozen);
    expect(readSavedSetup(frozen)).toEqual(readSavedSetup(raw()));
    expect(JSON.stringify(frozen)).toBe(before);
  });
});
