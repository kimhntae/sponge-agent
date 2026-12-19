/**
 * T-130 C-38 — 설치 위자드 문구: 기술자로 채운 needsTty 가 리팩토링 전 렌더 결과(기준값 `copy`)와 글자 그대로 같고,
 * 묶음 머리글 키가 ko·en 양쪽에 있다.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { setupText } from "../../../../../../src/adapters/channels/cli/components/setup/setup-text.js";
import { CATALOGS } from "../../../../../../src/contracts/copy/catalogs.js";
import { HANGUL } from "../../../../../helpers/copy-leaves.js";

const baseline = JSON.parse(
  fs.readFileSync(path.resolve(import.meta.dirname, "../../../../../fixtures/provider-layer-baseline.json"), "utf8"),
) as { copy: Record<"ko" | "en", { needsTty: string; help: string }> };

/** T-137 appended five key env names after GOOGLE_API_KEY; the rest of the baseline is unchanged. */
const withT137Names = (needsTty: string) =>
  needsTty.replace(
    "GOOGLE_API_KEY",
    "GOOGLE_API_KEY, OPENROUTER_API_KEY, DEEPSEEK_API_KEY, GROQ_API_KEY, TOGETHER_API_KEY, FIREWORKS_API_KEY" +
      // T-149 appended the two anthropic-messages vendors' names.
      ", MINIMAX_API_KEY, KIMI_API_KEY",
  );

describe("T-130 setup 문구 렌더", () => {
  it("C-38 needsTty 렌더 결과 = 기준값 copy (ko·en) + T-137 env 이름 5개 + T-149 2개", () => {
    expect(setupText("ko").needsTty).toBe(withT137Names(baseline.copy.ko.needsTty));
    expect(setupText("en").needsTty).toBe(withT137Names(baseline.copy.en.needsTty));
  });

  it("C-38 provider.groups.{primary,gateway,local} 가 ko·en 양쪽에 있고 en 에 한글이 없다", () => {
    for (const locale of ["ko", "en"] as const) {
      const groups = CATALOGS[locale].setup.provider.groups;
      for (const key of ["primary", "gateway", "local"] as const) {
        expect(groups[key].trim(), `${locale}.${key}`).not.toBe("");
      }
    }
    for (const value of Object.values(CATALOGS.en.setup.provider.groups)) expect(HANGUL.test(value)).toBe(false);
  });

  it("T-391 apiKey.title 은 이름을 채운 카탈로그 템플릿이다 — 한국어는 API 키, 영어는 그대로, 나머지 apiKey 문구는 남는다", () => {
    expect(setupText("ko").apiKey.title("Anthropic")).toBe("Anthropic API 키");
    expect(setupText("en").apiKey.title("Anthropic")).toBe("Anthropic API Key");
    for (const locale of ["ko", "en"] as const) {
      const text = setupText(locale).apiKey;
      expect(text.title("OpenAI"), locale).not.toContain("{{");
      expect(text.hint, locale).toBe(CATALOGS[locale].setup.apiKey.hint);
      expect(text.replaceHint, locale).toBe(CATALOGS[locale].setup.apiKey.replaceHint);
    }
  });
});
