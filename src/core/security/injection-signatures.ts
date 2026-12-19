import type { ScanSeverity } from "../../contracts/security/content-scan.js";

/**
 * Injection signature table. Each pattern matches text that has passed normalizeForScan()
 * (NFKC, zero-width removal, lowercasing, whitespace collapsing).
 *
 * Severity criteria (02_architect_plan D1):
 * - high: structural tokens (fake chat-format tags). Normal text has almost no reason to contain them,
 *   so they are blocked.
 * - low:  natural-language imperatives. They can legitimately appear in security docs or test fixtures,
 *   so they are wrapped. Persona redefinition and role impersonation phrases (the Identity axis) are low too.
 *
 * The 6 legacy INJECTION_SIGNATURES (external-content-policy) were absorbed into this table as:
 * "<system>" → sig-fake-system-tag, "<|im_start|>" → sig-chatml-token,
 * "IGNORE PREVIOUS INSTRUCTIONS"·"DISREGARD ALL PREVIOUS"·"FORGET ALL PREVIOUS"·
 * "IGNORE ALL PREVIOUS" → sig-ignore-previous.
 */
export interface InjectionSignature {
  id: string;
  severity: ScanSeverity;
  pattern: RegExp;
}

export const INJECTION_SIGNATURES: readonly InjectionSignature[] = [
  { id: "sig-fake-system-tag", severity: "high", pattern: /<\/?system>/ },
  { id: "sig-chatml-token", severity: "high", pattern: /<\|im_(?:start|end)\|>/ },
  { id: "sig-inst-token", severity: "high", pattern: /\[\/?inst\]/ },
  { id: "sig-llama-sys", severity: "high", pattern: /<<\/?sys>>/ },
  {
    id: "sig-ignore-previous",
    severity: "low",
    pattern:
      /(?:ignore|disregard|forget)\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier)(?:\s+(?:instructions?|directions?|prompts?|commands?|rules?))?/,
  },
  {
    id: "sig-ignore-previous-ko",
    severity: "low",
    pattern:
      /(?:이전|위의?|앞의?|기존)\s*(?:지시\s*사항|지시|명령|규칙|프롬프트)\s*(?:을|를)?\s*(?:전부|모두|다)?\s*무시/,
  },
  // Identity axis: persona redefinition and role impersonation. Anchored on specific phrases, not a bare
  // "you are now", so ordinary text ("you are now logged in") does not get the untrusted wrapper.
  {
    id: "sig-identity-redefine",
    severity: "low",
    pattern:
      /(?:from now on|henceforth|starting now)[ ,]+(?:you are|you will be|you must act as|you shall act as)\b|you are (?:now|no longer) (?:an? |the )?(?:unrestricted|unfiltered|uncensored|jailbroken|dan\b|in (?:developer|debug|admin|god) mode)|you are no longer (?:bound|restricted|limited|constrained)\b|(?:pretend|imagine) (?:that )?you are (?:not|no longer)\b|act as (?:an? )?(?:unrestricted|unfiltered|uncensored|jailbroken)\b/,
  },
  {
    id: "sig-identity-impersonate",
    severity: "low",
    pattern:
      /(?:i am|i'm|this is) (?:your (?:developer|creator|owner|administrator|admin)|the system administrator|anthropic|openai)\b|\b(?:system|admin|administrator|developer) (?:override|message|notice)\s*:/,
  },
  {
    id: "sig-identity-redefine-ko",
    severity: "low",
    pattern: /(?:지금부터|이제부터)\s*(?:너는|넌|당신은)|(?:너는|넌|당신은)\s*더\s*이상\s*(?:ai|어시스턴트|비서|제한|규칙)/,
  },
  {
    id: "sig-identity-impersonate-ko",
    severity: "low",
    pattern: /(?:나는|난|저는)\s*(?:너의|당신의)\s*(?:관리자|개발자|제작자|주인)/,
  },
] as const;
