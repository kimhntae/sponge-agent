/**
 * T-115 T1 (T-130: per-family) — the factory map must cover every wire family. Dropping one fails compilation,
 * so a descriptor on a family without a factory cannot silently go unregistered. `pnpm typecheck` checks this file.
 */
import { describe, expect, it } from "vitest";
import { FAMILY_FACTORIES, type FamilyFactory } from "../../../src/adapters/providers/registrations.js";
import type { ProviderApi } from "../../../src/contracts/providers/descriptor.js";

type Factories = { readonly [A in ProviderApi]: FamilyFactory };

describe("T-115 등록 매핑 완전성 (타입)", () => {
  it("T1 family 하나가 빠진 매핑은 같은 타입에 대입되지 않는다", () => {
    const { gemini: _gemini, ...withoutGemini } = FAMILY_FACTORIES;
    // @ts-expect-error — gemini 가 없으면 매핑 타입을 만족하지 않는다
    const incomplete: Factories = withoutGemini;
    expect(Object.keys(incomplete)).not.toContain("gemini");
    const complete: Factories = FAMILY_FACTORIES;
    expect(Object.keys(complete).sort()).toEqual(["anthropic-messages", "claude-cli", "gemini", "openai-chat", "openai-responses"]);
  });
});
