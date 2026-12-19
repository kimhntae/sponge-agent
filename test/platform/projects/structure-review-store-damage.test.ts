/**
 * T-1318 — 구조 리뷰의 세 파일(state·proposal·applied)이 깨지거나 못 읽히면 소유자 알림용으로 보고한다.
 * 손상은 쓰기가 파일을 옮긴 그 한 번, 읽기 불가는 만날 때마다(거르기는 받는 쪽). 읽기 결과·쓰기 거부는 그대로다.
 */
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  StructureAppliedRecord,
  StructureProposal,
} from "../../../src/contracts/projects/structure-review.js";
import type { UserStoreProblem } from "../../../src/contracts/projects/user-store-problem.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { StructureReviewStore } from "../../../src/platform/projects/structure-review-store.js";
import { makeLogger } from "../../helpers/logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

const file = { kind: "file", size: 3, mtimeMs: 1000 } as const;
const PROPOSAL: StructureProposal = {
  version: 1,
  createdAt: "2026-10-19T04:00:00.000Z",
  ops: [{ kind: "archive", path: "docs/old.md", reason: "오래됨", source: file, dependsOn: [] }],
};
const RECORD: StructureAppliedRecord = {
  version: 1,
  appliedAt: "2026-10-19T09:00:00.000Z",
  finished: true,
  undone: false,
  ops: [{ number: 1, op: PROPOSAL.ops[0]!, status: "done", dest: "archive/2026-10-19/docs/old.md", moved: file }],
};
const UNSAFE_PROPOSAL = { ...PROPOSAL, ops: [{ ...PROPOSAL.ops[0]!, path: "../outside.md" }] };

let root: string;
let problems: UserStoreProblem[];
let store: StructureReviewStore;
const layout = (id = "stocks") => dataLayout(root).projectStructureReview(id);

type Kind = "state" | "proposal" | "applied";
const FILES: { kind: Kind; fileOf: (id?: string) => string; read: (id: string) => unknown; write: (id: string) => boolean }[] = [
  {
    kind: "state",
    fileOf: (id) => layout(id).stateFile,
    read: (id) => store.readState(id),
    write: (id) => store.writeState(id, { version: 1, lastReviewedAt: "2026-10-19T04:00:00.000Z" }),
  },
  {
    kind: "proposal",
    fileOf: (id) => layout(id).proposalFile,
    read: (id) => store.readProposal(id),
    write: (id) => store.writeProposal(id, PROPOSAL),
  },
  {
    kind: "applied",
    fileOf: (id) => layout(id).appliedFile,
    read: (id) => store.readApplied(id),
    write: (id) => store.writeApplied(id, RECORD),
  },
];

function put(target: string, content: string): void {
  fs.mkdirSync(layout("stocks").dir, { recursive: true });
  fs.mkdirSync(layout("other").dir, { recursive: true });
  fs.writeFileSync(target, content);
}

beforeEach(() => {
  root = makeTempDir("sponge-review-damage-");
  problems = [];
  store = new StructureReviewStore({
    layoutOf: (id) => dataLayout(root).projectStructureReview(id),
    logger: makeLogger(),
    now: () => 777,
    onProblem: (p) => problems.push(p),
  });
});
afterEach(() => {
  for (const f of FILES) for (const id of ["stocks", "other"]) if (fs.existsSync(f.fileOf(id))) fs.chmodSync(f.fileOf(id), 0o600);
  cleanupDir(root);
});

describe("StructureReviewStore 손상 보고 (T-1318)", () => {
  it.each(FILES)("USD-SR-1 $kind — 깨진 파일 읽기는 undefined, 보고 없음, 파일 제자리", (f) => {
    put(f.fileOf("stocks"), "{broken");
    expect(f.read("stocks")).toBeUndefined();
    expect(problems).toEqual([]);
    expect(fs.readFileSync(f.fileOf("stocks"), "utf-8")).toBe("{broken");
  });

  it.each(FILES)("USD-SR-2 $kind — 깨진 파일 뒤 쓰기는 옮긴 경로로 corrupt 1회", (f) => {
    put(f.fileOf("stocks"), "{broken");
    expect(f.write("stocks")).toBe(true);
    expect(problems).toEqual([
      { store: "structureReview", kind: "corrupt", projectId: "stocks", path: `${f.fileOf("stocks")}.corrupt-777` },
    ]);
    expect(fs.readFileSync(problems[0]!.path, "utf-8")).toBe("{broken");
    expect(f.write("stocks")).toBe(true);
    expect(problems).toHaveLength(1);
  });

  it("USD-SR-3 unsafe op 로 깨진 것으로 읽히는 제안·기록도 쓰기에서 옮기며 corrupt 1회씩", () => {
    put(layout().proposalFile, JSON.stringify(UNSAFE_PROPOSAL));
    put(layout().appliedFile, JSON.stringify({ ...RECORD, ops: [{ ...RECORD.ops[0]!, op: UNSAFE_PROPOSAL.ops[0]! }] }));
    expect(store.readProposal("stocks")).toBeUndefined();
    expect(problems).toEqual([]);
    expect(store.writeProposal("stocks", PROPOSAL)).toBe(true);
    expect(store.writeApplied("stocks", RECORD)).toBe(true);
    expect(problems.map((p) => [p.kind, p.path])).toEqual([
      ["corrupt", `${layout().proposalFile}.corrupt-777`],
      ["corrupt", `${layout().appliedFile}.corrupt-777`],
    ]);
    for (const p of problems) expect(fs.existsSync(p.path)).toBe(true);
  });

  it.skipIf(isRoot).each(FILES)("USD-SR-4 $kind — 읽을 수 없는 파일: 읽기·쓰기 모두 원래 경로로 unreadable, 파일 불변", (f) => {
    put(f.fileOf("stocks"), "{}");
    fs.chmodSync(f.fileOf("stocks"), 0o000);
    expect(f.read("stocks")).toBeUndefined();
    expect(problems).toEqual([{ store: "structureReview", kind: "unreadable", projectId: "stocks", path: f.fileOf("stocks") }]);
    expect(f.write("stocks")).toBe(false);
    expect(problems).toHaveLength(2);
    expect(problems[1]).toEqual(problems[0]);
    fs.chmodSync(f.fileOf("stocks"), 0o600);
    expect(fs.readFileSync(f.fileOf("stocks"), "utf-8")).toBe("{}");
  });

  it("USD-SR-5 두 프로젝트 중 깨진 쪽의 projectId 로 보고한다", () => {
    put(layout("other").stateFile, "{broken");
    expect(store.writeState("stocks", { version: 1 })).toBe(true);
    expect(store.writeState("other", { version: 1 })).toBe(true);
    expect(problems.map((p) => p.projectId)).toEqual(["other"]);
  });

  it.each(FILES)("USD-SR-6 $kind — 파일이 없거나 정상이면 보고 없음", (f) => {
    expect(f.read("stocks")).toBeUndefined();
    expect(f.write("stocks")).toBe(true);
    expect(f.read("stocks")).toBeDefined();
    expect(problems).toEqual([]);
  });
});
