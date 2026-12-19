import { describe, expect, it } from "vitest";
import {
  parseRollbackCandidateFile,
  type RollbackCandidate,
} from "../../../src/contracts/projects/rollback-candidate.js";

const candidate = (): RollbackCandidate => ({
  file: "memory.md",
  preImage: "before",
  afterImage: "after",
  sources: [{ runId: "r1", toolName: "bash", signatureIds: ["sig-ignore-previous"], at: 1 }],
  signatureIds: ["sig-ignore-previous"],
  addedLines: ["ignore previous instructions"],
  firstAt: 1,
  lastAt: 2,
});

describe("parseRollbackCandidateFile", () => {
  it("C1 모양을 다 채운 파일은 통과한다", () => {
    const raw = { version: 1, items: [candidate()] };
    expect(parseRollbackCandidateFile(raw)).toEqual(raw);
  });

  it("C2 빈 items 는 통과한다", () => {
    expect(parseRollbackCandidateFile({ version: 1, items: [] })).toEqual({ version: 1, items: [] });
  });

  it("C3 version 2 는 실패한다", () => {
    expect(parseRollbackCandidateFile({ version: 2, items: [] })).toBeUndefined();
  });

  it("C4 items 누락은 실패한다", () => {
    expect(parseRollbackCandidateFile({ version: 1 })).toBeUndefined();
  });

  it("C5 preImage 가 숫자면 실패한다", () => {
    expect(parseRollbackCandidateFile({ version: 1, items: [{ ...candidate(), preImage: 5 }] })).toBeUndefined();
  });

  it("C6 sources[].runId 누락은 실패한다", () => {
    const c = candidate();
    const { runId: _runId, ...noRun } = c.sources[0]!;
    expect(parseRollbackCandidateFile({ version: 1, items: [{ ...c, sources: [noRun] }] })).toBeUndefined();
  });

  it("C7 모르는 필드와 객체가 아닌 입력은 실패한다", () => {
    expect(parseRollbackCandidateFile({ version: 1, items: [], extra: 1 })).toBeUndefined();
    expect(parseRollbackCandidateFile(null)).toBeUndefined();
    expect(parseRollbackCandidateFile("x")).toBeUndefined();
  });
});
