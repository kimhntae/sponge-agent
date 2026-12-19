/**
 * T-567 — 전역 규칙(`tool-policy.yaml` `rules`)의 판정 술어. 판정(`GlobToolPolicy.check`)과 세션 노출 목록이
 * 같은 술어를 부르므로, 술어가 곧 global 층의 의미다. run 20261105_t567-hide-denied-tools §5 의 G1~G7.
 */
import { describe, expect, it } from "vitest";
import { GlobToolPolicy, isDeniedByGlobalRules } from "../../../src/app/security/tool-capability-tables.js";
import type { PolicyContext, PolicyRule } from "../../../src/contracts/security/tool-policy.js";

type Row = { id: string; rules: readonly PolicyRule[]; tool: string; denied: boolean };

const ROWS: readonly Row[] = [
  { id: "G1", rules: [], tool: "bash_exec", denied: false },
  { id: "G2", rules: [{ effect: "deny", tools: ["bash_exec"] }], tool: "bash_exec", denied: true },
  { id: "G2", rules: [{ effect: "deny", tools: ["bash_exec"] }], tool: "read_file", denied: false },
  { id: "G3", rules: [{ effect: "deny", tools: ["bash*"] }], tool: "bash_exec", denied: true },
  {
    id: "G4",
    rules: [
      { effect: "allow", tools: ["bash_exec"] },
      { effect: "deny", tools: ["bash*"] },
    ],
    tool: "bash_exec",
    denied: false,
  },
  {
    id: "G4",
    rules: [
      { effect: "allow", tools: ["bash_exec"] },
      { effect: "deny", tools: ["bash*"] },
    ],
    tool: "bash_other",
    denied: true,
  },
  {
    id: "G5",
    rules: [
      { effect: "deny", tools: ["bash*"] },
      { effect: "allow", tools: ["bash_exec"] },
    ],
    tool: "bash_exec",
    denied: true,
  },
  { id: "G6", rules: [{ effect: "deny", tools: ["a", "b"] }], tool: "b", denied: true },
];

describe("isDeniedByGlobalRules — 전역 규칙 술어 (T-567)", () => {
  for (const row of ROWS) {
    it(`${row.id} ${JSON.stringify(row.rules)} · ${row.tool} → ${row.denied ? "거부" : "거부 아님"}`, () => {
      expect(isDeniedByGlobalRules(row.rules, row.tool)).toBe(row.denied);
    });
  }

  it("G7 같은 표에서 GlobToolPolicy.check 의 거부 ⇔ 술어 true — 판정과 목록이 한 지식이다", () => {
    for (const row of ROWS) {
      const context: PolicyContext = { toolName: row.tool, channelId: "test-session", channelType: "cli", isOwner: true };
      const verdict = new GlobToolPolicy(row.rules).check(context);
      expect(verdict === "deny", `${row.id} ${row.tool}`).toBe(isDeniedByGlobalRules(row.rules, row.tool));
    }
  });
});
