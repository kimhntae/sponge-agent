/**
 * 구조 점검의 계약 — 계획·저장 파일·`/structure` 인자 (명세 WM-04, run 20261014_project-structure-review §5 A1~A9).
 *
 * 계획은 모델이 내는 외부 입력이고, 저장 파일은 다음 실행이 다시 읽는 입력이다. 모르는 작업·덧붙은 필드·
 * 잘못된 경로는 고쳐 읽지 않고 실패로 돌려준다.
 */
import { describe, expect, it } from "vitest";
import {
  STRUCTURE_REVIEW_MAX_OPS,
  STRUCTURE_REVIEW_PATH_MAX_CHARS,
  StructurePlanDraftSchema,
  isStructurePlanPath,
  isWellFormedStructureOp,
  parseStructureAppliedRecord,
  parseStructureCommand,
  parseStructurePlanDraftOps,
  parseStructureProposal,
  parseStructureReviewState,
  parseStructureSelection,
  type StructureOp,
  type StructureOpDraft,
  type StructurePlanDraft,
} from "../../../src/contracts/projects/structure-review.js";
import { parserFor, type ParseResult } from "../../../src/contracts/parse.js";

// The whole-answer strict reader: production reads the plan op by op (`parseStructurePlanDraftOps`); this checks schema and path/text shapes as one.
const parseDraftSchema = parserFor(StructurePlanDraftSchema);
function parseStructurePlanDraft(input: unknown): ParseResult<StructurePlanDraft> {
  const parsed = parseDraftSchema(input);
  if (!parsed.ok) return parsed;
  return parsed.value.ops.every(isWellFormedStructureOp)
    ? parsed
    : { ok: false, issues: [{ path: "", message: "malformed path or text" }] };
}

const archive = (path: string, reason = "오래됨"): StructureOpDraft => ({ kind: "archive", path, reason });
const FOUR: StructureOpDraft[] = [
  archive("docs/old.md"),
  { kind: "move", from: "a.txt", to: "notes/a.txt", reason: "폴더 안으로" },
  { kind: "mkdir", path: "notes", reason: "새 폴더" },
  { kind: "structureRow", action: "add", folder: "notes", purpose: "메모", reason: "표에 없음" },
];
const file = { kind: "file", size: 3, mtimeMs: 1000 } as const;
const stored = (op: StructureOpDraft): StructureOp =>
  op.kind === "archive" || op.kind === "move" ? { ...op, source: file, dependsOn: [] } : { ...op, dependsOn: [] };

describe("구조 점검 계획의 계약", () => {
  it("A1 작업 넷이 든 계획은 통과하고 직렬화 왕복 뒤에도 같다", () => {
    const parsed = parseStructurePlanDraft({ ops: FOUR });
    expect(parsed).toEqual({ ok: true, value: { ops: FOUR } });
    expect(parseStructurePlanDraft(JSON.parse(JSON.stringify({ ops: FOUR })))).toEqual(parsed);
  });

  it.each(["delete", "rm", "write", "copy"])("A2 작업 종류 %s 는 없다", (kind) => {
    expect(parseStructurePlanDraft({ ops: [{ kind, path: "a.md", reason: "x" }] }).ok).toBe(false);
    expect(parseStructurePlanDraftOps({ ops: [{ kind, path: "a.md", reason: "x" }] })).toMatchObject({
      ok: true,
      value: { ops: [], dropped: 1 },
    });
  });

  it("A3 덧붙은 필드는 실패한다 — 보관에 목적지, 어느 작업에든 모델이 넣은 지문", () => {
    expect(parseStructurePlanDraft({ ops: [{ ...archive("a/b.md"), to: "x/b.md" }] }).ok).toBe(false);
    for (const op of FOUR) {
      expect(parseStructurePlanDraft({ ops: [{ ...op, fingerprint: file }] }).ok, op.kind).toBe(false);
      expect(parseStructurePlanDraft({ ops: [{ ...op, source: file }] }).ok, op.kind).toBe(false);
      expect(parseStructurePlanDraft({ ops: [{ ...op, dependsOn: [] }] }).ok, op.kind).toBe(false);
    }
    expect(parseStructurePlanDraft({ ops: FOUR, note: "x" }).ok).toBe(false);
  });

  it.each([
    ["절대", "/etc/passwd"],
    ["앞의 ..", "../x"],
    ["중간의 ..", "a/../x"],
    ["끝의 ..", "a/.."],
    ["빈 문자열", ""],
    ["점", "."],
    ["./x", "./x"],
    ["끝 슬래시", "a/"],
    ["겹 슬래시", "a//b"],
    ["역슬래시", "a\\b"],
    ["NUL", "a\u0000b"],
    ["개행", "a\nb"],
    ["탭", "a\tb"],
    ["방향 뒤집기 문자", "a‮b.md"],
  ])("A4 경로가 %s 이면 실패한다", (_label, path) => {
    expect(isStructurePlanPath(path)).toBe(false);
    expect(parseStructurePlanDraft({ ops: [archive(path)] }).ok).toBe(false);
    expect(parseStructurePlanDraft({ ops: [{ kind: "move", from: "ok.md", to: path, reason: "x" }] }).ok).toBe(false);
    expect(parseStructurePlanDraft({ ops: [{ kind: "mkdir", path, reason: "x" }] }).ok).toBe(false);
  });

  it("A5 사유와 용도는 80자·한 줄까지이고 경로는 240자까지다", () => {
    const row = (purpose: string): StructureOpDraft => ({ kind: "structureRow", action: "add", folder: "n", purpose, reason: "x" });
    expect(parseStructurePlanDraft({ ops: [archive("a/b.md", "가".repeat(80))] }).ok).toBe(true);
    expect(parseStructurePlanDraft({ ops: [archive("a/b.md", "가".repeat(81))] }).ok).toBe(false);
    expect(parseStructurePlanDraft({ ops: [archive("a/b.md", "한 줄\n두 줄")] }).ok).toBe(false);
    expect(parseStructurePlanDraft({ ops: [row("가".repeat(80))] }).ok).toBe(true);
    expect(parseStructurePlanDraft({ ops: [row("가".repeat(81))] }).ok).toBe(false);
    expect(parseStructurePlanDraft({ ops: [row("한 줄\n두 줄")] }).ok).toBe(false);
    expect(STRUCTURE_REVIEW_PATH_MAX_CHARS).toBe(240);
    expect(parseStructurePlanDraft({ ops: [archive(`d/${"a".repeat(238)}`)] }).ok).toBe(true);
    expect(parseStructurePlanDraft({ ops: [archive(`d/${"a".repeat(239)}`)] }).ok).toBe(false);
  });

  it("A6 작업은 30건까지다 — 31건이 저장될 수 있는 길이 없고, 0건은 제안이 아니다", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => archive(`d/f${i}.md`));
    expect(STRUCTURE_REVIEW_MAX_OPS).toBe(30);
    expect(parseStructurePlanDraft({ ops: many(30) }).ok).toBe(true);
    expect(parseStructurePlanDraft({ ops: many(31) }).ok).toBe(false);
    expect(parseStructurePlanDraft({ ops: [] }).ok).toBe(false);
    expect(StructurePlanDraftSchema.properties.ops.maxItems).toBe(30);
    const lenient = parseStructurePlanDraftOps({ ops: many(31) });
    expect(lenient.ok && lenient.value.ops).toHaveLength(30);
    expect(lenient.ok && lenient.value.truncated).toBe(true);
    expect(parseStructureProposal({ version: 1, createdAt: "t", ops: many(31).map(stored) }).ok).toBe(false);
    expect(parseStructureProposal({ version: 1, createdAt: "t", ops: [] }).ok).toBe(false);
  });

  it("A6 모델의 답이 { ops: [...] } 모양이 아니면 작업별 파서도 실패한다", () => {
    for (const input of [null, [], "x", {}, { ops: "x" }, { ops: [], extra: 1 }, { plan: [] }]) {
      expect(parseStructurePlanDraftOps(input).ok, JSON.stringify(input)).toBe(false);
    }
  });
});

describe("parseStructureCommand", () => {
  it("A7 인자를 네 가지 명령으로 읽는다", () => {
    expect(parseStructureCommand("")).toEqual({ ok: true, value: { kind: "show" } });
    expect(parseStructureCommand("   ")).toEqual({ ok: true, value: { kind: "show" } });
    expect(parseStructureCommand("apply")).toEqual({ ok: true, value: { kind: "apply" } });
    expect(parseStructureCommand("apply 1,3,5")).toEqual({ ok: true, value: { kind: "apply", numbers: [1, 3, 5] } });
    expect(parseStructureCommand("apply 1, 3")).toEqual({ ok: true, value: { kind: "apply", numbers: [1, 3] } });
    expect(parseStructureCommand("  apply 2  ")).toEqual({ ok: true, value: { kind: "apply", numbers: [2] } });
    expect(parseStructureCommand("reject")).toEqual({ ok: true, value: { kind: "reject" } });
    expect(parseStructureCommand(" undo ")).toEqual({ ok: true, value: { kind: "undo" } });
  });

  it.each([
    "apply 0",
    "apply 31",
    "apply -1",
    "apply 1,,2",
    "apply 1-3",
    "apply 1.5",
    "apply abc",
    "apply 1 x",
    "apply 1,1",
    "apply ,",
    "apply all",
    "delete",
    "applyx",
    "undo 1",
    "reject all",
  ])("WM-04 A8 고른 번호만 옮긴다 — %s 는 오류이고 '전부 적용'으로 읽히지 않는다", (args) => {
    const parsed = parseStructureCommand(args);
    expect(parsed.ok).toBe(false);
  });

  it("A8 번호 목록은 1~30의 정수가 한 번씩이어야 한다", () => {
    expect(parseStructureSelection([1, 30])).toEqual({ ok: true, value: [1, 30] });
    for (const bad of [[], [0], [31], [1.5], [1, 1], ["1"], "1", null, [Number.NaN]]) {
      expect(parseStructureSelection(bad).ok, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("구조 점검의 저장 파일", () => {
  const ops = FOUR.map(stored);
  const proposal = { version: 1, createdAt: "2026-10-19T04:00:00.000Z", ops };
  const record = {
    version: 1,
    appliedAt: "2026-10-19T09:00:00.000Z",
    finished: true,
    undone: false,
    ops: [{ number: 1, op: ops[0], status: "done", dest: "archive/2026-10-19/docs/old.md", moved: file }],
  };

  it("A9 온전한 표본은 통과한다", () => {
    expect(parseStructureProposal(proposal).ok).toBe(true);
    expect(parseStructureProposal({ ...proposal, shownAt: "2026-10-19T08:00:00.000Z" }).ok).toBe(true);
    expect(parseStructureAppliedRecord(record).ok).toBe(true);
    expect(parseStructureReviewState({ version: 1 }).ok).toBe(true);
    expect(parseStructureReviewState({ version: 1, lastReviewedAt: "2026-10-19T04:00:00.000Z" }).ok).toBe(true);
  });

  it("A9 깨진 표본은 실패한다 — 필드 누락, 상태 값 밖, 지문 누락, 잘못된 경로", () => {
    const { source: _source, ...withoutFingerprint } = ops[0] as StructureOp & { source: unknown };
    const broken: unknown[] = [
      { ...proposal, version: 2 },
      { version: 1, ops },
      { ...proposal, ops: [withoutFingerprint] },
      { ...proposal, ops: [{ ...ops[0], path: "../x" }] },
      { ...proposal, ops: [{ ...ops[2], dependsOn: [0] }] },
      { ...proposal, extra: true },
    ];
    for (const sample of broken) expect(parseStructureProposal(sample).ok, JSON.stringify(sample)).toBe(false);

    const brokenRecords: unknown[] = [
      { ...record, finished: "yes" },
      { ...record, ops: [{ ...record.ops[0], status: "moved" }] },
      { ...record, ops: [{ ...record.ops[0], reason: "because" }] },
      { ...record, ops: [{ ...record.ops[0], dest: "/abs" }] },
      { ...record, ops: [{ ...record.ops[0], createdDirs: ["a/../b"] }] },
      { ...record, ops: [] },
      { ...record, undone: undefined },
    ];
    for (const sample of brokenRecords) expect(parseStructureAppliedRecord(sample).ok, JSON.stringify(sample)).toBe(false);

    for (const sample of [null, {}, { version: 1, lastReviewedAt: 5 }, { version: 1, extra: 1 }]) {
      expect(parseStructureReviewState(sample).ok, JSON.stringify(sample)).toBe(false);
    }
  });
});
