/**
 * T-1770 — every pre-check points at protection ledger rows or says why it is not a protection. The pre-check names
 * come from `PRE_CHECKS` (through `PRE_CHECK_LEDGER_LINKS`); this file finds a pre-check by its rows, never by name.
 */
import { describe, it, expect } from "vitest";
import { PRE_CHECK_LEDGER_LINKS } from "../../../src/app/security/tool-policy-engine.js";
import {
  checkPreCheckLinks,
  type PreCheckLedgerLink,
  type ProtectionRef,
} from "../../../src/core/security/protection-ledger.js";

const rowsOf = (ledger: PreCheckLedgerLink): readonly ProtectionRef[] =>
  "protections" in ledger ? ledger.protections : [];
const rowsPointingAt = (row: ProtectionRef): (readonly ProtectionRef[])[] =>
  PRE_CHECK_LEDGER_LINKS.map(({ ledger }) => rowsOf(ledger)).filter((rows) => rows.includes(row));

describe("T-1770 사전 점검과 보호 원장의 연결", () => {
  it("P1 실제 정책은 모두 원장 항목이나 보호가 아닌 이유를 가진다", () => {
    const names = PRE_CHECK_LEDGER_LINKS.map(({ name }) => name);
    expect(names.length).toBeGreaterThan(0);
    expect(new Set(names).size).toBe(names.length);
    expect(checkPreCheckLinks(PRE_CHECK_LEDGER_LINKS)).toEqual([]);
  });

  it.each<[string, Parameters<typeof checkPreCheckLinks>[0][number]["ledger"]]>([
    ["연결 없음", undefined],
    ["빈 목록", { protections: [] }],
    ["빈 이유", { notProtection: "" }],
    ["공백뿐인 이유", { notProtection: "  \n" }],
    ["없는 항목", { protections: ["no-such-row"] }],
    ["있는 항목과 없는 항목", { protections: ["outside-write", "no-such-row"] }],
  ])("P2 지어낸 위반(%s)은 그 정책만 돌려준다", (_label, ledger) => {
    const good = { name: "good", ledger: { protections: ["outside-write"] } };
    const made = ledger === undefined ? { name: "made" } : { name: "made", ledger };
    expect(checkPreCheckLinks([good, made])).toEqual(["made"]);
  });

  it.each<[PreCheckLedgerLink]>([
    [{ protections: ["outside-write"] }],
    [{ protections: ["path-rules"] }],
    [{ protections: ["outside-write", "path-rules"] }],
    [{ notProtection: "r" }],
  ])("P3 정상 연결은 통과한다 — %j", (ledger) => {
    expect(checkPreCheckLinks([{ name: "made", ledger }])).toEqual([]);
  });

  it("P4 빈 연결은 컴파일되지 않는다", () => {
    // @ts-expect-error — a link needs rows or a reason.
    const empty: PreCheckLedgerLink = {};
    expect(checkPreCheckLinks([{ name: "made", ledger: empty }])).toEqual(["made"]);
  });

  it("PM-04 P5 위험 명령 점검은 효과별 일곱 항목과 outside-write 를 가리킨다", () => {
    const found = rowsPointingAt("privilege-raise");
    expect(found).toHaveLength(1);
    expect([...found[0]!].sort()).toEqual([
      "disk-device-write",
      "disk-device-write-opened",
      "download-and-run",
      "fork-bomb",
      "format-or-shutdown",
      "outside-write",
      "privilege-raise",
      "writable-area-command",
    ]);
  });

  it("P6 스킬 내용은 정책 하나가, 관리 파일 내용은 정책 셋이 가리킨다", () => {
    const skill = rowsPointingAt("skill-file-content");
    expect(skill).toHaveLength(1);
    expect(skill[0]).toContain("managed-file-content");
    expect(rowsPointingAt("managed-file-content")).toHaveLength(3);
  });

  it("P8 저장소 문서 내용은 주입 쓰기 점검 하나가 관리 파일·스킬 내용과 함께 가리킨다", () => {
    const repoDoc = rowsPointingAt("repo-doc-content");
    expect(repoDoc).toHaveLength(1);
    expect(repoDoc[0]).toContain("managed-file-content");
    expect(repoDoc[0]).toContain("skill-file-content");
  });

  it("P7 경로 규칙은 정책 하나가 가리키고, 보호가 아닌 정책은 하나다", () => {
    const pathRules = rowsPointingAt("path-rules");
    expect(pathRules).toHaveLength(1);
    expect(pathRules[0]).toContain("outside-write");
    expect(PRE_CHECK_LEDGER_LINKS.filter(({ ledger }) => "notProtection" in ledger)).toHaveLength(1);
  });
});
