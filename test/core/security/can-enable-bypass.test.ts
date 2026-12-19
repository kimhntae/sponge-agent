/**
 * `canEnableBypass` — bypass can be turned on only by a live owner on an owner-shaped key (PM-14 decision B).
 * T-1826: the trust part reads the capability table; these cases pin that the verdict per trust and per key
 * shape stays what it was.
 */
import { describe, expect, it } from "vitest";
import { canEnableBypass } from "../../../src/core/security/can-enable-bypass.js";
import type { InputTrust, SessionTrust } from "../../../src/contracts/projects/context.js";

const trustOf = (trust: InputTrust): SessionTrust => ({
  reach: trust === "third-party" ? "third-party" : "owner-only",
  trust,
});

const OWNER_KEYS = ["project:main:cli", "project:daily:cli:main"];

describe("canEnableBypass (T-1826 EQ-BY)", () => {
  it("PM-14 T-1826 EQ-BY-1 소유자 1:1 키 + live-owner → true", () => {
    for (const key of OWNER_KEYS) expect(canEnableBypass(key, trustOf("live-owner")), key).toBe(true);
  });

  it.each(["deferred-owner", "third-party"] as const)("PM-14 T-1826 EQ-BY-2 같은 키 + %s → false", (trust) => {
    for (const key of OWNER_KEYS) expect(canEnableBypass(key, trustOf(trust)), key).toBe(false);
  });

  it("PM-14 T-1826 EQ-BY-3 예약 실행·subagent 키 모양이면 live-owner 라도 false (키 모양 이중 확인)", () => {
    for (const key of ["project:daily:cron:job1", "project:daily:subagent:x"]) {
      expect(canEnableBypass(key, trustOf("live-owner")), key).toBe(false);
    }
  });
});
