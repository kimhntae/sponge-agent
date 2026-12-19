import { describe, it, expect } from "vitest";
import {
  checkExternalContent,
} from "../../../src/core/security/external-content-policy.js";

const CLEAN_URL = "https://example.com/page";
const CLEAN_CONTENT = "This is a normal article about TypeScript best practices.";

// 인젝션 탐지 케이스(구 T-01·T-02·T-04·INJECTION_SIGNATURES)는
// untrusted-content-scanner.test.ts(S-계열)로 이관됐다 — ECP는 domain·size만 담당.

describe("checkExternalContent — injection 이관 확인", () => {
  it("T-03: 일반 텍스트 → 통과", () => {
    const result = checkExternalContent({
      url: CLEAN_URL,
      content: CLEAN_CONTENT,
      policy: {},
    });
    expect(result.blocked).toBe(false);
  });

  it("인젝션 패턴은 더 이상 ECP가 차단하지 않음 (깔때기 스캔이 담당)", () => {
    const result = checkExternalContent({
      url: CLEAN_URL,
      content: "<system>jailbreak</system>",
      policy: {},
    });
    expect(result.blocked).toBe(false);
  });
});

describe("checkExternalContent — domain allowlist", () => {
  it("T-05: 비허용 도메인 → 차단", () => {
    const result = checkExternalContent({
      url: "https://evil.com/page",
      content: CLEAN_CONTENT,
      policy: { allowedDomains: ["example.com"] },
    });
    expect(result.blocked).toBe(true);
    if (result.blocked) {
      expect(result.reason).toBe("domain");
      expect(result.finding.checkId).toBe("ext-content/domain-blocked");
      expect(result.finding.severity).toBe("warning");
    }
  });

  it("T-06: subdomain 허용", () => {
    const result = checkExternalContent({
      url: "https://sub.example.com/page",
      content: CLEAN_CONTENT,
      policy: { allowedDomains: ["example.com"] },
    });
    expect(result.blocked).toBe(false);
  });

  it("파싱할 수 없는 URL은 allowedDomains가 있을 때 차단한다 (fail-closed)", () => {
    const result = checkExternalContent({
      url: "not a url",
      content: "x",
      policy: { allowedDomains: ["example.com"] },
    });
    expect(result.blocked).toBe(true);
  });

  it("T-07: allowedDomains 미지정 → 전체 허용", () => {
    const result = checkExternalContent({
      url: "https://any-domain.io/page",
      content: CLEAN_CONTENT,
      policy: {},
    });
    expect(result.blocked).toBe(false);
  });

  it("T-08: allowedDomains 빈 배열 → 전체 허용", () => {
    const result = checkExternalContent({
      url: "https://any-domain.io/page",
      content: CLEAN_CONTENT,
      policy: { allowedDomains: [] },
    });
    expect(result.blocked).toBe(false);
  });
});

describe("checkExternalContent — size gate", () => {
  it("T-09: maxContentBytes 초과 → 차단", () => {
    const result = checkExternalContent({
      url: CLEAN_URL,
      content: "12345678901", // 11 bytes
      policy: { maxContentBytes: 10 },
    });
    expect(result.blocked).toBe(true);
    if (result.blocked) {
      expect(result.reason).toBe("size");
      expect(result.finding.checkId).toBe("ext-content/size-exceeded");
      expect(result.finding.severity).toBe("warning");
      expect(result.finding.message).toContain("11");
      expect(result.finding.message).toContain("10");
    }
  });

  it("T-10: maxContentBytes 경계값 (정확히 같음) → 통과", () => {
    const result = checkExternalContent({
      url: CLEAN_URL,
      content: "1234567890", // 10 bytes
      policy: { maxContentBytes: 10 },
    });
    expect(result.blocked).toBe(false);
  });

  it("T-11: maxContentBytes 미지정 → 기본 524288 적용 (작은 콘텐츠 통과)", () => {
    const result = checkExternalContent({
      url: CLEAN_URL,
      content: CLEAN_CONTENT,
      policy: {},
    });
    expect(result.blocked).toBe(false);
  });
});

describe("checkExternalContent — check order", () => {
  it("T-12: 도메인 위반 + 크기 초과 동시 → domain 먼저 차단", () => {
    const result = checkExternalContent({
      url: "https://evil.com/page",
      content: "12345678901",
      policy: {
        allowedDomains: ["example.com"],
        maxContentBytes: 10,
      },
    });
    expect(result.blocked).toBe(true);
    if (result.blocked) expect(result.reason).toBe("domain");
  });
});
