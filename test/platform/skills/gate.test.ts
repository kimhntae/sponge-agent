import { describe, it, expect, vi, afterEach } from "vitest";
import { isEligible } from "../../../src/platform/skills/gate.js";

describe("isEligible", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("requires 필드 없으면 true 반환", () => {
    expect(isEligible({})).toBe(true);
    expect(isEligible({ sponge: {} })).toBe(true);
    expect(isEligible({ sponge: { requires: {} } })).toBe(true);
  });

  it("필수 bin이 PATH에 있으면 true 반환", () => {
    // 'node' is always available in the test environment
    expect(isEligible({ sponge: { requires: { bins: ["node"] } } })).toBe(true);
  });

  it("필수 bin이 PATH에 없으면 false 반환", () => {
    expect(
      isEligible({ sponge: { requires: { bins: ["__nonexistent_binary_xyz__"] } } }),
    ).toBe(false);
  });

  it("여러 bin 중 하나 누락 → false 반환", () => {
    expect(
      isEligible({ sponge: { requires: { bins: ["node", "__nonexistent_binary_xyz__"] } } }),
    ).toBe(false);
  });

  it("필수 env 변수 있으면 true 반환", () => {
    process.env["__TEST_SKILL_ENV__"] = "value";
    try {
      expect(isEligible({ sponge: { requires: { env: ["__TEST_SKILL_ENV__"] } } })).toBe(true);
    } finally {
      delete process.env["__TEST_SKILL_ENV__"];
    }
  });

  it("필수 env 변수 없으면 false 반환", () => {
    delete process.env["__TEST_SKILL_ENV__"];
    expect(isEligible({ sponge: { requires: { env: ["__TEST_SKILL_ENV__"] } } })).toBe(false);
  });

  it("필수 env 변수가 빈 문자열이면 false 반환", () => {
    process.env["__TEST_SKILL_ENV__"] = "";
    try {
      expect(isEligible({ sponge: { requires: { env: ["__TEST_SKILL_ENV__"] } } })).toBe(false);
    } finally {
      delete process.env["__TEST_SKILL_ENV__"];
    }
  });

  it("bins·env 조건 모두 충족 시 true 반환", () => {
    process.env["__TEST_SKILL_ENV__"] = "set";
    try {
      expect(
        isEligible({ sponge: { requires: { bins: ["node"], env: ["__TEST_SKILL_ENV__"] } } }),
      ).toBe(true);
    } finally {
      delete process.env["__TEST_SKILL_ENV__"];
    }
  });

  it("bins 통과하지만 env 실패 시 false 반환", () => {
    delete process.env["__TEST_SKILL_ENV__"];
    expect(
      isEligible({ sponge: { requires: { bins: ["node"], env: ["__TEST_SKILL_ENV__"] } } }),
    ).toBe(false);
  });
});
