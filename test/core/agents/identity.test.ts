import { describe, expect, it } from "vitest";
import { normalizeAvatarValue, resolveAgentIdentity } from "../../../src/core/agents/identity.js";

describe("normalizeAvatarValue", () => {
  it("undefined → 'A'", () => {
    expect(normalizeAvatarValue(undefined)).toBe("A");
  });

  it("빈 문자열 → 'A'", () => {
    expect(normalizeAvatarValue("")).toBe("A");
  });

  it("공백만 있을 때 → 'A'", () => {
    expect(normalizeAvatarValue("   ")).toBe("A");
  });

  it("URL은 그대로 통과", () => {
    expect(normalizeAvatarValue("https://example.com/avatar.png")).toBe("https://example.com/avatar.png");
  });

  it("이모지는 그대로 통과", () => {
    expect(normalizeAvatarValue("🤖")).toBe("🤖");
  });

  it("짧은 문자열은 그대로 통과", () => {
    expect(normalizeAvatarValue("AB")).toBe("AB");
  });

  it("앞뒤 공백 제거", () => {
    expect(normalizeAvatarValue("  🤖  ")).toBe("🤖");
  });
});

describe("resolveAgentIdentity", () => {
  // TC-1-c — 프로필이 없다는 것은 "그 에이전트가 정말 없다"는 뜻이다.
  // 호출자가 매번 최신 파일을 읽어 넘기므로 "아직 안 읽었다"가 여기 들어올 수 없다.
  it("프로필이 없으면 agentId를 이름으로 쓰는 폴백", () => {
    expect(resolveAgentIdentity(undefined, "bot")).toEqual({
      agentId: "bot",
      name: "bot",
      avatar: "A",
    });
  });

  // TC-1-e
  it("프로필은 있으나 identity가 없으면 같은 폴백", () => {
    expect(resolveAgentIdentity({}, "bot")).toEqual({ agentId: "bot", name: "bot", avatar: "A" });
  });

  // TC-1-d
  it("설정된 name·avatar를 반환", () => {
    expect(resolveAgentIdentity({ identity: { name: "코코", avatar: "🐤" } }, "bot")).toEqual({
      agentId: "bot",
      name: "코코",
      avatar: "🐤",
    });
  });

  // TC-1-f
  it("emoji만 있어도 보존하고 나머지는 폴백", () => {
    expect(resolveAgentIdentity({ identity: { emoji: "✨" } }, "bot")).toEqual({
      agentId: "bot",
      name: "bot",
      avatar: "A",
      emoji: "✨",
    });
  });

  it("emoji가 없으면 키 자체를 두지 않는다", () => {
    expect("emoji" in resolveAgentIdentity({ identity: { name: "코코" } }, "bot")).toBe(false);
  });

  it("빈 avatar는 'A'로 정규화된다", () => {
    expect(resolveAgentIdentity({ identity: { name: "코코", avatar: "  " } }, "bot").avatar).toBe("A");
  });
});
