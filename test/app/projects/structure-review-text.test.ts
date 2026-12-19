/**
 * 구조 정리 문구 (명세 WM-04, run 20261014_project-structure-review §5 K25).
 *
 * 계획은 작업 하나가 한 줄이고, 번호는 `/structure apply` 가 받는 번호다. 경로와 사유는 바꾸지 않고 넣는다.
 */
import { describe, expect, it } from "vitest";
import { StructureReviewService } from "../../../src/app/projects/structure-review-service.js";
import { structureReviewText } from "../../../src/app/projects/structure-review-text.js";
import type { StructureOp, StructureProposal } from "../../../src/contracts/projects/structure-review.js";

const LONG = `docs/${"a".repeat(226)}`;
const ops: StructureOp[] = Array.from({ length: 30 }, (_, i): StructureOp => {
  const path = `${LONG.slice(0, 230)}/<&*_${String(i).padStart(2, "0")}.md`.slice(-240);
  return i % 3 === 0
    ? { kind: "archive", path, reason: "오래됨 <b>&</b>", source: { kind: "file", size: 1, mtimeMs: 1 }, dependsOn: [] }
    : i % 3 === 1
      ? { kind: "move", from: path, to: `notes/<&*_${i}.md`, reason: "정리", source: { kind: "file", size: 1, mtimeMs: 1 }, dependsOn: [] }
      : { kind: "structureRow", action: "add", folder: `f_${i}`, purpose: "*용도*", reason: "표", dependsOn: [] };
});
const proposal: StructureProposal = { version: 1, createdAt: "t", ops };

function render(locale: "ko" | "en"): string {
  return new StructureReviewService({
    store: {
      readProposal: () => proposal,
      writeProposal: () => true,
      deleteProposal: () => true,
      readApplied: () => undefined,
      writeApplied: () => true,
    },
    moverFor: () => {
      throw new Error("보기는 옮기지 않는다");
    },
    readStructure: () => undefined,
    writeStructure: () => undefined,
    declaredMoves: { entryMoved: () => {}, emptyFolderRemoved: () => {} },
    now: () => new Date(0),
    locale,
  }).show("stocks");
}

describe("구조 정리 문구", () => {
  it.each(["ko", "en"] as const)("K25 %s — 최대 길이 경로 30건에서 번호 1..30 이 빠짐없이 있고 작업 하나가 한 줄이다", (locale) => {
    const text = render(locale);
    const lines = text.split("\n");
    for (let n = 1; n <= 30; n += 1) {
      const matching = lines.filter((line) => line.startsWith(`${n}. `));
      expect(matching, `${n}`).toHaveLength(1);
    }
    // 경로와 기호는 그대로 들어간다.
    expect(text).toContain("<&*_00.md");
    expect(text).toContain("오래됨 <b>&</b>");
    expect(text).toContain("*용도*");
    expect(lines[0]).toBe(structureReviewText(locale).planTitle(30));
  });

  it("알림 한 줄은 프로젝트 이름과 건수와 명령을 말한다", () => {
    expect(structureReviewText("ko").notice("stocks", 3)).toBe("🧹 stocks 구조 정리 제안 3건 — /structure 로 확인하세요");
    expect(structureReviewText("en").notice("stocks", 1)).toContain("/structure");
    expect(structureReviewText("ko").notice("stocks", 3).split("\n")).toHaveLength(1);
  });
});
