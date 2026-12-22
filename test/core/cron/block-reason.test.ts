/**
 * 거부 구조 → 점검 사유·영속 경로 판정 — run 20261025_cron-check-bash-gate §5 CB-40 (D6·D7).
 */
import { describe, it, expect } from "vitest";
import { blockReasonOf, isPersistentLayerWrite } from "../../../src/core/cron/block-reason.js";
import type { ToolDenial, ToolDenialLayer } from "../../../src/contracts/tools/registry.js";
import type { CronBlockReason } from "../../../src/contracts/cron/dry-run.js";

describe("blockReasonOf (CB-40)", () => {
  const rows: Array<[string, ToolDenial, CronBlockReason]> = [
    ["rule write-instruction (bash)", { layer: "bash-permission", rule: "write-instruction" }, "instruction-write"],
    ["rule write-instruction (파일 도구)", { layer: "path-boundary", rule: "write-instruction" }, "instruction-write"],
    ["rule write-personal", { layer: "bash-permission", rule: "write-personal" }, "personal"],
    ["rule read-personal", { layer: "path-boundary", rule: "read-personal" }, "personal"],
    ["layer personal-write", { layer: "personal-write" }, "personal"],
    ["layer personal-read", { layer: "personal-read" }, "personal"],
    ["rule outside", { layer: "bash-permission", rule: "outside" }, "outside-path"],
    ["rule outside (파일 도구)", { layer: "path-boundary", rule: "outside" }, "outside-path"],
    ["rule third-party-outside", { layer: "path-boundary", rule: "third-party-outside" }, "outside-path"],
    ["layer trust-clamp", { layer: "trust-clamp" }, "scheduled-tool"],
    // T-1472 B1: the browser's own site verdict (no persistent approval, or an inner address).
    ["layer browser-access", { layer: "browser-access" }, "browser-site"],
    // The logged-in window stays refused whatever the user approves (T-2161).
    ["PM-30 rule scheduled-not-persistent (T-2162)", { layer: "browser-access", rule: "scheduled-not-persistent" }, "browser-site"],
    ["rule scheduled-logged-in", { layer: "browser-access", rule: "scheduled-logged-in" }, "browser-logged-in"],
    ["bash-permission, rule 없음", { layer: "bash-permission" }, "policy"],
    ["path-boundary + write-carved-out", { layer: "path-boundary", rule: "write-carved-out" }, "policy"],
    ["path-boundary + read-denied", { layer: "path-boundary", rule: "read-denied" }, "policy"],
    ["global", { layer: "global" }, "policy"],
    ["unknown", { layer: "unknown" }, "policy"],
  ];
  it.each(rows)("CB-40 %s", (_label, denial, expected) => {
    expect(blockReasonOf(denial)).toBe(expected);
  });

  it("CB-40 rule 이 layer 보다 우선한다 — path-boundary + write-instruction 은 instruction-write", () => {
    expect(blockReasonOf({ layer: "path-boundary", rule: "write-instruction" })).toBe("instruction-write");
    // layer 만으로는 personal 이지만 rule 이 밖 경로를 말하면 그쪽이 이긴다.
    expect(blockReasonOf({ layer: "personal-write", rule: "outside" })).toBe("outside-path");
  });

  it("SC-74 거절 층 skill-run 과 사유 skill-command 는 없다 (T-1179)", () => {
    // @ts-expect-error — the layer left with skill_run.
    const gone: ToolDenialLayer = "skill-run";
    // @ts-expect-error — the reason left with it.
    const goneReason: CronBlockReason = "skill-command";
    expect(blockReasonOf({ layer: gone })).toBe("policy");
    expect(goneReason).toBe("skill-command");
  });

  it("CB-40 미지 layer 는 policy 로 떨어진다(과소 설명이지 통과가 아니다)", () => {
    const unknownLayer = "future-layer" as unknown as ToolDenialLayer;
    expect(blockReasonOf({ layer: unknownLayer })).toBe("policy");
  });
});

describe("isPersistentLayerWrite (CB-40)", () => {
  const truthy: ToolDenial[] = [
    { layer: "personal-write" },
    { layer: "path-boundary", rule: "write-instruction" },
    { layer: "bash-permission", rule: "write-instruction" },
    { layer: "bash-permission", rule: "write-personal" },
    { layer: "path-boundary", rule: "write-personal" },
  ];
  const falsy: ToolDenial[] = [
    { layer: "path-boundary", rule: "write-carved-out" },
    { layer: "bash-permission", rule: "write-carved-out" },
    { layer: "bash-permission", rule: "outside" },
    { layer: "path-boundary", rule: "outside" },
    { layer: "trust-clamp" },
    { layer: "personal-read" },
    { layer: "path-boundary", rule: "read-personal" },
    { layer: "bash-permission" },
    { layer: "browser-access", rule: "scheduled-logged-in" },
  ];
  it.each(truthy.map((d) => [JSON.stringify(d), d] as const))("CB-40 참: %s", (_label, denial) => {
    expect(isPersistentLayerWrite(denial)).toBe(true);
  });
  it.each(falsy.map((d) => [JSON.stringify(d), d] as const))("CB-40 거짓: %s", (_label, denial) => {
    expect(isPersistentLayerWrite(denial)).toBe(false);
  });
});
