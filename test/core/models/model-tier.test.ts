import { describe, expect, it } from "vitest";
import { estimateModelTier, sortModelsByTier } from "../../../src/core/models/model-tier.js";

describe("estimateModelTier", () => {
  it("claude 계열 — haiku < sonnet < opus", () => {
    expect(estimateModelTier("cc-claude-haiku-4-5-20251001")).toBeLessThan(estimateModelTier("cc-claude-sonnet-5"));
    expect(estimateModelTier("cc-claude-sonnet-5")).toBeLessThan(estimateModelTier("cc-claude-opus-4-8"));
  });

  it("gemini 계열 — flash-lite < flash < pro", () => {
    expect(estimateModelTier("gemini-3.1-flash-lite")).toBeLessThan(estimateModelTier("gemini-3.5-flash"));
    expect(estimateModelTier("gemini-3.5-flash")).toBeLessThan(estimateModelTier("gemini-3.1-pro-preview"));
  });

  it("알 수 없는 모델명은 sonnet과 동일한 중간 등급", () => {
    expect(estimateModelTier("gpt-4o")).toBe(estimateModelTier("claude-sonnet-5"));
  });
});

describe("sortModelsByTier", () => {
  it("gemini(google)는 provider > version > 등급 순으로 정렬한다", () => {
    const models = [
      { model: "gemini-3.1-pro-preview", provider: "google" },
      { model: "gemini-3.1-flash-lite-preview", provider: "google" },
      { model: "gemini-3.1-flash-lite", provider: "google" },
      { model: "gemini-3.5-flash", provider: "google" },
    ];

    const sorted = sortModelsByTier(models).map((m) => m.model);

    // 버전 3.1 묶음(등급 순: flash-lite < pro)이 먼저, 그다음 버전 3.5 묶음.
    expect(sorted).toEqual([
      "gemini-3.1-flash-lite-preview",
      "gemini-3.1-flash-lite",
      "gemini-3.1-pro-preview",
      "gemini-3.5-flash",
    ]);
  });

  it("claude 계열(claudecode·anthropic)은 버전과 무관하게 등급 우선 — haiku < sonnet < opus 항상 보장", () => {
    const models = [
      { model: "cc-claude-sonnet-5", provider: "claudecode" },
      { model: "cc-claude-opus-4-8", provider: "claudecode" },
      { model: "cc-claude-haiku-4-5-20251001", provider: "claudecode" },
    ];

    const sorted = sortModelsByTier(models).map((m) => m.model);

    // opus-4-8/sonnet-5처럼 버전 번호가 family마다 독립적이라(4 < 5) 버전 우선 정렬이면
    // opus가 sonnet보다 앞서는 오류가 생기므로, claude 계열은 등급을 우선한다.
    expect(sorted).toEqual([
      "cc-claude-haiku-4-5-20251001",
      "cc-claude-sonnet-5",
      "cc-claude-opus-4-8",
    ]);
  });

  it("provider끼리 묶은 뒤 각 provider의 정렬 규칙을 독립 적용한다", () => {
    const models = [
      { model: "gemini-3.1-pro-preview", provider: "google" },
      { model: "gemini-3.1-flash-lite", provider: "google" },
      { model: "cc-claude-sonnet-5", provider: "claudecode" },
      { model: "cc-claude-opus-4-8", provider: "claudecode" },
      { model: "cc-claude-haiku-4-5-20251001", provider: "claudecode" },
    ];

    const sorted = sortModelsByTier(models).map((m) => m.model);

    expect(sorted).toEqual([
      "gemini-3.1-flash-lite",
      "gemini-3.1-pro-preview",
      "cc-claude-haiku-4-5-20251001",
      "cc-claude-sonnet-5",
      "cc-claude-opus-4-8",
    ]);
  });

  it("같은 provider·같은 버전 내에서는 저렴한 등급부터", () => {
    const models = [
      { model: "gemini-3.1-pro-preview", provider: "google" },
      { model: "gemini-3.1-flash-lite", provider: "google" },
    ];
    expect(sortModelsByTier(models).map((m) => m.model)).toEqual(["gemini-3.1-flash-lite", "gemini-3.1-pro-preview"]);
  });

  it("동일 provider·버전·등급 내에서는 원래 순서를 보존한다 (안정 정렬)", () => {
    const models = [
      { model: "claude-sonnet-5", provider: "anthropic" },
      { model: "gpt-4o", provider: "openai" },
    ];
    expect(sortModelsByTier(models).map((m) => m.model)).toEqual(["claude-sonnet-5", "gpt-4o"]);
  });
});

describe("sortModelsByTier — 하이픈 minor 버전", () => {
  it("같은 family에서 sonnet-5-5가 sonnet-5보다 뒤(상위 버전)에 온다 — 입력 순서(최신 먼저)와 무관", () => {
    const models = [
      { model: "cc-claude-sonnet-5-5", provider: "claudecode" },
      { model: "cc-claude-sonnet-5", provider: "claudecode" },
      { model: "cc-claude-opus-5-5", provider: "claudecode" },
      { model: "cc-claude-opus-5", provider: "claudecode" },
    ];
    expect(sortModelsByTier(models).map((m) => m.model)).toEqual([
      "cc-claude-sonnet-5",
      "cc-claude-sonnet-5-5",
      "cc-claude-opus-5",
      "cc-claude-opus-5-5",
    ]);
  });

  it("날짜 접미사는 minor가 아니다 — haiku-4-5-20251001은 4.5, 20251001이 아님", () => {
    const models = [
      { model: "claude-sonnet-4-5-20250929", provider: "anthropic" },
      { model: "claude-sonnet-4", provider: "anthropic" },
      { model: "claude-sonnet-5", provider: "anthropic" },
    ];
    expect(sortModelsByTier(models).map((m) => m.model)).toEqual([
      "claude-sonnet-4",
      "claude-sonnet-4-5-20250929",
      "claude-sonnet-5",
    ]);
  });
});

describe("T-120 등급 우선 여부는 기술자에서 온다", () => {
  // 등급 순서(haiku < sonnet < opus)와 버전 순서가 반대인 같은 family 묶음
  const crossed = (provider: string) => [
    { model: "opus-4", provider },
    { model: "haiku-5", provider },
  ];

  it("CK-20 모르는 provider(default·foo)는 버전 우선", () => {
    for (const provider of ["default", "foo"]) {
      expect(sortModelsByTier(crossed(provider)).map((m) => m.model)).toEqual(["opus-4", "haiku-5"]);
    }
    expect(sortModelsByTier(crossed("anthropic")).map((m) => m.model)).toEqual(["haiku-5", "opus-4"]);
  });

  it("CK-21 openai 는 버전 우선 — claude 계열 규칙이 적용되지 않는다", () => {
    const models = [
      { model: "gpt-4-pro", provider: "openai" },
      { model: "gpt-5-mini", provider: "openai" },
    ];
    expect(sortModelsByTier(models).map((m) => m.model)).toEqual(["gpt-4-pro", "gpt-5-mini"]);
  });
});

describe("T-2166 부 번호 10 이상", () => {
  const sorted = (provider: string, ...ids: string[]) =>
    sortModelsByTier(ids.map((model) => ({ model, provider }))).map((m) => m.model);

  it("S1 claude 는 5.1 < 5.9 < 5.10", () => {
    expect(sorted("anthropic", "claude-opus-5-10", "claude-opus-5-9", "claude-opus-5-1")).toEqual([
      "claude-opus-5-1",
      "claude-opus-5-9",
      "claude-opus-5-10",
    ]);
  });

  it("S2 점 버전도 같고, 모델 크기는 버전을 올리지 않는다", () => {
    expect(sorted("openai", "gpt-5.10", "gpt-5.9")).toEqual(["gpt-5.9", "gpt-5.10"]);
    expect(sorted("default", "qwen3.5", "qwen3-32b")).toEqual(["qwen3-32b", "qwen3.5"]);
  });
});

describe("T-2247 번호 없는 gemini 이름", () => {
  const sorted = (provider: string, ...ids: string[]) =>
    sortModelsByTier(ids.map((model) => ({ model, provider }))).map((m) => m.model);

  it("S1 내장 네 개 — 첫 항목은 번호 있는 모델", () => {
    expect(sorted("google", "gemini-helium", "gemini-4-neon", "gemini-4-carbon", "gemini-3.5-flash-lite")).toEqual([
      "gemini-3.5-flash-lite",
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-helium",
    ]);
  });

  it("S2 등급이 낮아도 번호가 없으면 뒤", () => {
    expect(sorted("google", "gemini-flash-latest", "gemini-3.1-pro-preview")).toEqual([
      "gemini-3.1-pro-preview",
      "gemini-flash-latest",
    ]);
  });

  it("S3 deepseek 순서는 그대로", () => {
    expect(sorted("deepseek", "deepseek-v4-pro", "deepseek-flash")).toEqual(["deepseek-flash", "deepseek-v4-pro"]);
  });

  it("S4 gemini- 로 시작하지 않는 이름은 그대로", () => {
    expect(sorted("openrouter", "google/gemini-4-neon", "~google/gemini-flash-latest")).toEqual([
      "~google/gemini-flash-latest",
      "google/gemini-4-neon",
    ]);
  });
});
