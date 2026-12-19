import type { SecurityFinding } from "../../contracts/security/audit.js";

export type ContentPolicyConfig = {
  allowedDomains?: string[];
  maxContentBytes?: number;
};

export type ContentCheckResult =
  | { blocked: false }
  | { blocked: true; reason: "domain" | "size"; finding: SecurityFinding };

/**
 * Gates external content by domain and size. Injection detection is handled by untrusted-content-scanner
 * (via the funnel). The 6 legacy INJECTION_SIGNATURES were absorbed into that scanner's signature
 * table (see the comments in injection-signatures.ts).
 */
export function checkExternalContent(params: {
  url: string;
  content: string;
  policy: ContentPolicyConfig;
}): ContentCheckResult {
  const { url, content, policy } = params;

  const { allowedDomains } = policy;
  if (allowedDomains && allowedDomains.length > 0) {
    // A URL that fails to parse yields an empty host, so the domain check rejects it (fail-closed).
    const host = URL.canParse(url) ? new URL(url).hostname : "";
    const allowed = allowedDomains.some((d) => host === d || host.endsWith(`.${d}`));
    if (!allowed) {
      return {
        blocked: true,
        reason: "domain",
        finding: {
          checkId: "ext-content/domain-blocked",
          severity: "warning",
          message: `Domain "${host}" not in allowedDomains`,
        },
      };
    }
  }

  const maxBytes = policy.maxContentBytes ?? 524_288;
  const actualBytes = Buffer.byteLength(content, "utf8");
  if (actualBytes > maxBytes) {
    return {
      blocked: true,
      reason: "size",
      finding: {
        checkId: "ext-content/size-exceeded",
        severity: "warning",
        message: `Content size ${actualBytes} bytes exceeds limit ${maxBytes} bytes`,
      },
    };
  }

  return { blocked: false };
}
