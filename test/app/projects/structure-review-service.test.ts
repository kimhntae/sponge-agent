/**
 * 구조 정리의 보기·적용·거절·되돌리기 (명세 WM-04·WM-03, run 20261014_project-structure-review §5 K1~K27).
 *
 * 실제 임시 폴더에서 실제 이동으로 본다. "집이 그대로다"는 snapshotTree, "어떤 파일도 사라지지 않았다"는
 * contentMultiset 으로만 판정한다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  StructureAppliedRecord,
  StructureOpDraft,
  StructureProposal,
} from "../../../src/contracts/projects/structure-review.js";
import { StructureReviewService, type StructureReviewServiceDeps } from "../../../src/app/projects/structure-review-service.js";
import { structureReviewText } from "../../../src/app/projects/structure-review-text.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { RESERVED_ENTRIES } from "../../../src/core/projects/file-contracts.js";
import { parseStructureDoc } from "../../../src/core/projects/structure-doc.js";
import { deriveReviewFacts, validateStructurePlan } from "../../../src/core/projects/structure-review.js";
import { HomeMover, type HomeMoverOptions } from "../../../src/platform/projects/home-mover.js";
import { surveyHome } from "../../../src/platform/projects/home-survey.js";
import { StructureReviewStore } from "../../../src/platform/projects/structure-review-store.js";
import { contentMultiset, snapshotTree, writeAged } from "../../helpers/home-tree.js";
import { makeLogger, type MockLogger } from "../../helpers/logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import { structureMdWith } from "../../helpers/structure-table.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date(2026, 9, 19, 9, 30, 0);
const OLD = NOW.getTime() - 200 * DAY;
const TODAY = "2026-10-19";
const ID = "stocks";

let root: string;
let home: string;
let logger: MockLogger;
let store: StructureReviewStore;
let service: StructureReviewService;
let moverOptions: HomeMoverOptions;
/** 서비스가 알린 것과, 알린 순간의 디스크(T-1776). */
let moved: { from: string; to: string; kind: string; onDisk: [boolean, boolean] }[];
let removed: { folder: string; onDisk: boolean }[];
const told: StructureReviewServiceDeps["declaredMoves"] = {
  entryMoved: (id, from, to, kind) => {
    expect(id).toBe(ID);
    moved.push({ from, to, kind, onDisk: [exists(from), exists(to)] });
  },
  emptyFolderRemoved: (id, folder) => {
    expect(id).toBe(ID);
    removed.push({ folder, onDisk: exists(folder) });
  },
};
let now: Date;
const ko = structureReviewText("ko");

const abs = (rel: string) => path.join(home, rel);
const read = (rel: string) => fs.readFileSync(abs(rel), "utf-8");
const exists = (rel: string) => fs.existsSync(abs(rel));
const structure = () => read("STRUCTURE.md");
const tableRows = () => parseStructureDoc(structure()).projectFolders;
const SHALLOW = new Set(RESERVED_ENTRIES.filter((entry) => entry.kind === "dir").map((entry) => entry.name));

const archive = (rel: string): StructureOpDraft => ({ kind: "archive", path: rel, reason: "오래됨" });
const move = (from: string, to: string): StructureOpDraft => ({ kind: "move", from, to, reason: "정리" });
const mkdir = (rel: string): StructureOpDraft => ({ kind: "mkdir", path: rel, reason: "새 폴더" });
const row = (action: "add" | "remove", folder: string, purpose?: string): StructureOpDraft => ({
  kind: "structureRow",
  action,
  folder,
  ...(purpose === undefined ? {} : { purpose }),
  reason: "표",
});

function makeService(): StructureReviewService {
  return new StructureReviewService({
    store,
    moverFor: () => new HomeMover(home, moverOptions),
    readStructure: () => (exists("STRUCTURE.md") ? structure() : undefined),
    writeStructure: (_id, content) => fs.writeFileSync(abs("STRUCTURE.md"), content),
    declaredMoves: told,
    now: () => now,
    locale: "ko",
    logger,
  });
}

/** 실제 조사와 검증을 거쳐 제안을 저장한다 — 지문은 지금 디스크의 값이다. */
function propose(drafts: StructureOpDraft[], options: { shown?: boolean } = {}): StructureProposal {
  const survey = surveyHome(home, { maxEntries: 5000, shallowTopLevel: SHALLOW });
  const docs = { structure: exists("STRUCTURE.md") ? structure() : undefined };
  const { ops } = validateStructurePlan(drafts, survey, deriveReviewFacts(survey, docs, NOW.getTime()), docs.structure);
  expect(ops, "검증을 통과한 작업 수").toHaveLength(drafts.length);
  const proposal: StructureProposal = {
    version: 1,
    createdAt: "2026-10-19T04:00:00.000Z",
    ...(options.shown === false ? {} : { shownAt: "2026-10-19T08:00:00.000Z" }),
    ops,
  };
  store.writeProposal(ID, proposal);
  return proposal;
}
const record = (): StructureAppliedRecord => store.readApplied(ID)!;
const statuses = () => record().ops.map((entry) => `${entry.number}:${entry.status}${entry.reason ? `:${entry.reason}` : ""}`).sort();
const logged = (event: string) => logger.info.mock.calls.filter((call) => call[0] === event);

/** 흔한 집: 오래된 파일 셋, 최근 파일 하나, 표에는 docs 만. */
function seedHome(): void {
  writeAged(home, "PROJECT.md", "# project\n");
  writeAged(home, "memory.md", "# memory\n");
  writeAged(home, "todo.md", "# todo\n");
  writeAged(home, "STRUCTURE.md", structureMdWith(["docs"]));
  writeAged(home, "memory/2026-01-01.md", "log", OLD);
  writeAged(home, "docs/old.md", "OLD-ONE", OLD);
  writeAged(home, "docs/old2.md", "OLD-TWO", OLD);
  writeAged(home, "docs/sub/deep.md", "DEEP", OLD);
  writeAged(home, "docs/recent.md", "RECENT");
  writeAged(home, "notes/n.md", "NOTE");
}
/** 작업 넷을 섞은 계획: 1 폴더 만들기, 2 이동, 3 보관, 4 표 추가. */
const FOUR = () => [mkdir("inbox"), move("docs/old2.md", "inbox/old2.md"), archive("docs/old.md"), row("add", "inbox", "받은 것")];

beforeEach(() => {
  root = makeTempDir("sponge-review-service-");
  home = path.join(root, "projects", ID);
  fs.mkdirSync(home, { recursive: true });
  logger = makeLogger();
  store = new StructureReviewStore({ layoutOf: (id) => dataLayout(root).projectStructureReview(id), logger });
  moverOptions = {};
  moved = [];
  removed = [];
  now = NOW;
  seedHome();
  service = makeService();
});
afterEach(() => cleanupDir(root));

describe("보기와 거절", () => {
  it("K1 제안이 있으면 번호 1..N 과 사유를 보여 주고, 없으면 없다고 답하며, 집은 그대로다", () => {
    const before = snapshotTree(home);
    expect(service.show(ID)).toBe(ko.none);
    propose(FOUR(), { shown: false });
    const shown = service.show(ID);
    expect(shown).toContain(ko.planTitle(4));
    expect(shown).toContain("1. 폴더 만들기: inbox/ (새 폴더)");
    expect(shown).toContain("2. 이동: docs/old2.md → inbox/old2.md (정리)");
    expect(shown).toContain("3. 보관: docs/old.md (오래됨)");
    expect(shown).toContain("4. STRUCTURE.md 표에 추가: inbox/ — 받은 것 (표)");
    expect(snapshotTree(home)).toEqual(before);
    expect(store.readProposal(ID)?.shownAt).toBe(NOW.toISOString());
  });

  it("WM-04 K2 거절하면 집이 그대로다", () => {
    const before = snapshotTree(home);
    propose(FOUR());
    expect(service.reject(ID)).toBe(ko.rejected);
    expect(snapshotTree(home)).toEqual(before);
    expect(store.readProposal(ID)).toBeUndefined();
    expect(service.apply(ID)).toBe(ko.none);
    expect(service.reject(ID)).toBe(ko.none);
    expect(snapshotTree(home)).toEqual(before);
    expect(logged("project.structure_review.rejected")).toHaveLength(1);
  });
});

describe("적용", () => {
  it("K3 전부 적용하면 각 파일이 기대 자리에 있고 표가 고쳐지고 제안은 사라지고 기록이 남는다", () => {
    const multiset = contentMultiset(home);
    propose(FOUR());
    const out = service.apply(ID);
    expect(read("inbox/old2.md")).toBe("OLD-TWO");
    expect(read(`archive/${TODAY}/docs/old.md`)).toBe("OLD-ONE");
    expect(exists("docs/old.md")).toBe(false);
    expect(exists("docs/old2.md")).toBe(false);
    expect(tableRows()).toEqual(["docs", "inbox"]);
    expect(store.readProposal(ID)).toBeUndefined();
    expect(record()).toMatchObject({ finished: true, undone: false });
    expect(statuses()).toEqual(["1:done", "2:done", "3:done", "4:done"]);
    expect(out).toContain(ko.appliedTitle(4, 0));
    expect(out).toContain(`3. 보관: docs/old.md — 반영 → archive/${TODAY}/docs/old.md`);
    expect(contentMultiset(home)).toEqual(multiset);
  });

  it("K3 로그는 이름과 개수만 남긴다 — 경로와 사유가 없다", () => {
    propose(FOUR());
    service.apply(ID);
    expect(logged("project.structure_review.applied")).toEqual([
      ["project.structure_review.applied", { projectId: ID, done: 4, skipped: 0, failed: 0 }],
    ]);
    const everything = JSON.stringify([logger.info.mock.calls, logger.warn.mock.calls, logger.debug.mock.calls]);
    for (const marker of ["old2.md", "inbox", "오래됨", "받은 것", "docs/"]) expect(everything).not.toContain(marker);
  });

  it("WM-04 K4 고른 번호만 옮긴다", () => {
    const multiset = contentMultiset(home);
    propose([archive("docs/old.md"), archive("docs/old2.md"), archive("docs/sub/deep.md")]);
    service.apply(ID, [1, 3]);
    expect(exists(`archive/${TODAY}/docs/old.md`)).toBe(true);
    expect(exists(`archive/${TODAY}/docs/sub/deep.md`)).toBe(true);
    expect(read("docs/old2.md")).toBe("OLD-TWO");
    expect(exists(`archive/${TODAY}/docs/old2.md`)).toBe(false);
    expect(statuses()).toEqual(["1:done", "3:done"]);
    expect(store.readProposal(ID)).toBeUndefined();
    expect(contentMultiset(home)).toEqual(multiset);
  });

  it("WM-04 K5 제안 뒤 바뀐 파일은 옮기지 않고 알린다 — 크기가 달라져도, 같은 크기로 고쳐도, 시각만 바뀌어도", () => {
    propose([archive("docs/old.md"), archive("docs/old2.md"), archive("docs/sub/deep.md"), move("notes/n.md", "docs/n.md")]);
    fs.writeFileSync(abs("docs/old.md"), "OLD-ONE-GREW");
    fs.writeFileSync(abs("docs/old2.md"), "OLD-2WO");
    fs.utimesSync(abs("docs/sub/deep.md"), new Date(), new Date());
    const multiset = contentMultiset(home);
    const out = service.apply(ID);
    expect(read("docs/old.md")).toBe("OLD-ONE-GREW");
    expect(read("docs/old2.md")).toBe("OLD-2WO");
    expect(read("docs/sub/deep.md")).toBe("DEEP");
    expect(exists("archive")).toBe(false);
    expect(read("docs/n.md")).toBe("NOTE");
    expect(statuses()).toEqual(["1:skipped:changed", "2:skipped:changed", "3:skipped:changed", "4:done"]);
    expect(out).toContain(`1. 보관: docs/old.md — ${ko.skipped(ko.reasons.changed)}`);
    expect(out).toContain(ko.appliedTitle(1, 3));
    expect(contentMultiset(home)).toEqual(multiset);
  });

  it("K5 폴더 안의 파일이 바뀌어도 그 폴더는 옮기지 않는다", () => {
    propose([move("docs/sub", "sub")]);
    fs.renameSync(abs("docs/sub/deep.md"), abs("docs/sub/renamed.md"));
    service.apply(ID);
    expect(exists("docs/sub/renamed.md")).toBe(true);
    expect(exists("sub")).toBe(false);
    expect(statuses()).toEqual(["1:skipped:changed"]);
  });

  it("K6 제안 뒤 원본이 없어졌거나 목적지가 생겼으면 건너뛰고 목적지 내용은 그대로다", () => {
    propose([archive("docs/old.md"), move("docs/old2.md", "notes/old2.md")]);
    fs.rmSync(abs("docs/old.md"));
    writeAged(home, "notes/old2.md", "SOMEONE-ELSE");
    const multiset = contentMultiset(home);
    service.apply(ID);
    expect(statuses()).toEqual(["1:skipped:missing", "2:skipped:dest_exists"]);
    expect(read("notes/old2.md")).toBe("SOMEONE-ELSE");
    expect(read("docs/old2.md")).toBe("OLD-TWO");
    expect(contentMultiset(home)).toEqual(multiset);
  });

  it("K8 범위 밖 번호가 섞이면 아무것도 옮기지 않고 오류이며 제안은 남는다", () => {
    const before = snapshotTree(home);
    const proposal = propose([archive("docs/old.md"), archive("docs/old2.md")]);
    expect(service.apply(ID, [1, 99])).toBe(ko.badNumbers(2));
    expect(service.apply(ID, [3])).toBe(ko.badNumbers(2));
    expect(service.apply(ID, [0])).toBe(ko.badNumbers(2));
    expect(service.apply(ID, [])).toBe(ko.badNumbers(2));
    expect(snapshotTree(home)).toEqual(before);
    expect(store.readProposal(ID)).toEqual(proposal);
    expect(store.readApplied(ID)).toBeUndefined();
  });

  it("K9 만들 폴더를 고르지 않고 그 폴더의 표 행만 고르면 행은 건너뛴다 — 없는 폴더가 표에 오르지 않는다", () => {
    propose([mkdir("inbox"), move("docs/old2.md", "inbox/old2.md"), row("add", "inbox", "받은 것")]);
    const before = structure();
    const out = service.apply(ID, [3]);
    expect(structure()).toBe(before);
    expect(exists("inbox")).toBe(false);
    expect(statuses()).toEqual(["3:skipped:dependency"]);
    expect(out).toContain(ko.skipped(ko.reasons.dependency));
  });

  it("K9 만들 폴더를 고르지 않으면 그 안으로의 이동도 건너뛴다", () => {
    propose([mkdir("inbox"), move("docs/old2.md", "inbox/old2.md")]);
    service.apply(ID, [2]);
    expect(read("docs/old2.md")).toBe("OLD-TWO");
    expect(exists("inbox")).toBe(false);
    expect(statuses()).toEqual(["2:skipped:dependency"]);
  });

  it("K9 누가 먼저 만들어 둔 폴더는 '이미 반영됨'이고, 거기에 기대는 작업은 진행한다", () => {
    propose([mkdir("inbox"), move("docs/old2.md", "inbox/old2.md"), row("add", "inbox", "받은 것")]);
    fs.mkdirSync(abs("inbox"));
    service.apply(ID);
    expect(statuses()).toEqual(["1:skipped:already", "2:done", "3:done"]);
    expect(read("inbox/old2.md")).toBe("OLD-TWO");
    expect(tableRows()).toEqual(["docs", "inbox"]);
  });

  it("K10 다섯 중 셋째 이동이 실패하면 그것만 실패로 남고 나머지는 진행하며, 기록이 디스크와 같다", () => {
    writeAged(home, "docs/o3.md", "O3", OLD);
    writeAged(home, "docs/o4.md", "O4", OLD);
    writeAged(home, "docs/o5.md", "O5", OLD);
    propose([archive("docs/old.md"), archive("docs/old2.md"), archive("docs/o3.md"), archive("docs/o4.md"), archive("docs/o5.md")]);
    let calls = 0;
    moverOptions = {
      rename: (from, to) => {
        calls += 1;
        if (calls === 3) throw Object.assign(new Error("EIO"), { code: "EIO" });
        fs.renameSync(from, to);
      },
    };
    const multiset = contentMultiset(home);
    const out = service.apply(ID);
    expect(statuses()).toEqual(["1:done", "2:done", "3:failed:io", "4:done", "5:done"]);
    for (const entry of record().ops) {
      const source = (entry.op as { path: string }).path;
      expect(exists(source), source).toBe(entry.status !== "done");
      expect(exists(`archive/${TODAY}/${source}`), source).toBe(entry.status === "done");
    }
    expect(out).toContain(ko.failed(ko.reasons.io));
    expect(contentMultiset(home)).toEqual(multiset);
    expect(logged("project.structure_review.applied")[0]![1]).toMatchObject({ done: 4, failed: 1 });
  });

  it("K11 첫 이동 전에 '예정' 기록이 디스크에 있고 제안은 이미 없으며, 작업마다 기록이 갱신된다", () => {
    propose([archive("docs/old.md"), archive("docs/old2.md")]);
    const seen: Array<{ pending: number; done: number; proposal: boolean; finished: boolean }> = [];
    moverOptions = {
      rename: (from, to) => {
        const current = record();
        seen.push({
          pending: current.ops.filter((entry) => entry.status === "pending").length,
          done: current.ops.filter((entry) => entry.status === "done").length,
          proposal: store.readProposal(ID) !== undefined,
          finished: current.finished,
        });
        fs.renameSync(from, to);
      },
    };
    service.apply(ID);
    expect(seen).toEqual([
      { pending: 2, done: 0, proposal: false, finished: false },
      { pending: 1, done: 1, proposal: false, finished: false },
    ]);
    expect(record().finished).toBe(true);
  });

  it("K11 기록을 쓸 수 없으면 아무것도 옮기지 않는다", () => {
    const proposal = propose([archive("docs/old.md")]);
    const before = snapshotTree(home);
    const failing = new StructureReviewStore({
      layoutOf: (id) => dataLayout(root).projectStructureReview(id),
      writeFile: (file, content) => {
        if (file.endsWith("last-applied.json")) throw Object.assign(new Error("full"), { code: "ENOSPC" });
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
      },
    });
    store = failing;
    expect(makeService().apply(ID)).toBe(ko.saveFailed);
    expect(snapshotTree(home)).toEqual(before);
    expect(failing.readProposal(ID)).toEqual(proposal);
  });
});

describe("중단된 적용", () => {
  /** 1·2 는 옮겨졌고 3~5 는 예정인 채 프로세스가 죽은 상태를 만든다. 제안은 남겨 둔다. */
  function interrupted(): StructureProposal {
    writeAged(home, "docs/o3.md", "O3", OLD);
    writeAged(home, "docs/o4.md", "O4", OLD);
    writeAged(home, "docs/o5.md", "O5", OLD);
    const proposal = propose([archive("docs/old.md"), archive("docs/old2.md"), archive("docs/o3.md"), archive("docs/o4.md"), archive("docs/o5.md")]);
    let calls = 0;
    moverOptions = {
      rename: (from, to) => {
        calls += 1;
        if (calls === 3) throw new Error("process died");
        fs.renameSync(from, to);
      },
    };
    expect(() => service.apply(ID)).toThrow("process died");
    store.writeProposal(ID, proposal);
    moverOptions = {};
    return proposal;
  }

  it("K12 다시 적용해도 옮긴 것의 기록이 사라지지 않는다 — 끝나지 않은 적용이 있으면 새 적용을 거부한다", () => {
    interrupted();
    expect(record().finished).toBe(false);
    expect(statuses()).toEqual(["1:done", "2:done", "3:pending", "4:pending", "5:pending"]);
    const fresh = makeService();
    const before = snapshotTree(home);
    const savedRecord = record();
    expect(fresh.apply(ID)).toBe(ko.unfinished);
    expect(fresh.apply(ID, [3])).toBe(ko.unfinished);
    expect(snapshotTree(home)).toEqual(before);
    expect(record()).toEqual(savedRecord);
    expect(fresh.show(ID)).toContain(ko.unfinished);
  });

  it("K12 새 서비스 인스턴스의 되돌리기가 옮겨진 둘을 원래 자리로 돌린다", () => {
    interrupted();
    // 중단 상황을 만들며 파일 셋이 더해졌다 — 그 뒤의 내용 집합이 기준이다.
    const multiset = contentMultiset(home);
    const out = makeService().undo(ID);
    expect(read("docs/old.md")).toBe("OLD-ONE");
    expect(read("docs/old2.md")).toBe("OLD-TWO");
    expect(read("docs/o3.md")).toBe("O3");
    expect(exists("archive")).toBe(false);
    expect(out).toContain(ko.undoneTitle(2, 0));
    expect(contentMultiset(home)).toEqual(multiset);
    expect(record()).toMatchObject({ undone: true, finished: true });
    // 되돌린 뒤에는 남아 있던 제안을 다시 적용할 수 있다.
    expect(makeService().apply(ID)).toContain(ko.appliedTitle(5, 0));
  });

  it("K13 기록은 '예정'인데 파일은 이미 목적지에 있으면 되돌리기가 그 작업을 되돌리고 결과에 적는다", () => {
    const proposal = propose([archive("docs/old.md"), archive("docs/old2.md")]);
    store.writeApplied(ID, {
      version: 1,
      appliedAt: NOW.toISOString(),
      finished: false,
      undone: false,
      ops: proposal.ops.map((op, index) => ({ number: index + 1, op, status: "pending" })),
    });
    // rename 은 일어났고 기록 갱신 전에 죽었다 — 1번만.
    fs.mkdirSync(abs(`archive/${TODAY}/docs`), { recursive: true });
    fs.renameSync(abs("docs/old.md"), abs(`archive/${TODAY}/docs/old.md`));
    const out = makeService().undo(ID);
    expect(out).not.toBe(ko.nothingToUndo);
    expect(out).toContain("1. 보관: docs/old.md — 되돌림");
    expect(out).not.toContain("2. ");
    expect(read("docs/old.md")).toBe("OLD-ONE");
    expect(read("docs/old2.md")).toBe("OLD-TWO");
  });
});

describe("되돌리기", () => {
  it("WM-04 K14 되돌리면 원래 자리로 돌아온다 — 파일 목록·만든 폴더·STRUCTURE.md 가 적용 전과 같다", () => {
    const before = snapshotTree(home);
    const structureBefore = structure();
    propose(FOUR());
    service.apply(ID);
    expect(snapshotTree(home)).not.toEqual(before);
    const out = service.undo(ID);
    expect(snapshotTree(home).map((entry) => `${entry.kind}:${entry.path}:${entry.hash}`)).toEqual(
      before.map((entry) => `${entry.kind}:${entry.path}:${entry.hash}`),
    );
    expect(structure()).toBe(structureBefore);
    expect(exists("inbox")).toBe(false);
    expect(exists("archive")).toBe(false);
    expect(out).toContain(ko.undoneTitle(4, 0));
    expect(logged("project.structure_review.undone")).toEqual([
      ["project.structure_review.undone", { projectId: ID, undone: 4, kept: 0 }],
    ]);
    // 되돌린 파일의 수정 시각도 그대로다 — 다음 점검이 다시 같은 후보로 본다.
    expect(fs.statSync(abs("docs/old.md")).mtimeMs).toBe(OLD);
  });

  it("K15 적용 뒤 옮겨진 파일을 고쳤으면 그 파일은 옮겨진 자리에 두고 알린다", () => {
    propose([archive("docs/old.md"), archive("docs/old2.md")]);
    service.apply(ID);
    fs.writeFileSync(abs(`archive/${TODAY}/docs/old.md`), "EDITED-AFTER");
    const multiset = contentMultiset(home);
    const out = service.undo(ID);
    expect(read(`archive/${TODAY}/docs/old.md`)).toBe("EDITED-AFTER");
    expect(exists("docs/old.md")).toBe(false);
    expect(read("docs/old2.md")).toBe("OLD-TWO");
    expect(out).toContain(`1. 보관: docs/old.md — ${ko.kept(ko.reasons.changed)}`);
    expect(out).toContain(ko.undoneTitle(1, 1));
    expect(contentMultiset(home)).toEqual(multiset);
  });

  it("K16 원래 자리에 새 파일이 생겼으면 건너뛰고 두 파일 내용이 그대로다", () => {
    propose([archive("docs/old.md")]);
    service.apply(ID);
    writeAged(home, "docs/old.md", "NEW-AT-ORIGIN");
    const multiset = contentMultiset(home);
    const out = service.undo(ID);
    expect(read("docs/old.md")).toBe("NEW-AT-ORIGIN");
    expect(read(`archive/${TODAY}/docs/old.md`)).toBe("OLD-ONE");
    expect(out).toContain(ko.kept(ko.reasons.dest_exists));
    expect(contentMultiset(home)).toEqual(multiset);
  });

  it("K17 적용 뒤 STRUCTURE.md 를 고쳤으면 문서는 지금 본문 그대로 두고 알리며, 파일은 되돌린다", () => {
    propose(FOUR());
    service.apply(ID);
    const edited = `${structure()}\n내가 덧붙인 문장\n`;
    fs.writeFileSync(abs("STRUCTURE.md"), edited);
    const out = service.undo(ID);
    expect(structure()).toBe(edited);
    expect(read("docs/old.md")).toBe("OLD-ONE");
    expect(read("docs/old2.md")).toBe("OLD-TWO");
    expect(out).toContain(`4. STRUCTURE.md 표에 추가: inbox/ — 받은 것 — ${ko.kept(ko.reasons.changed)}`);
  });

  it("K18 만든 폴더에 사용자가 파일을 넣었으면 폴더와 그 파일이 남는다", () => {
    propose([mkdir("inbox"), move("docs/old2.md", "inbox/old2.md")]);
    service.apply(ID);
    writeAged(home, "inbox/mine.md", "MINE");
    const out = service.undo(ID);
    expect(read("inbox/mine.md")).toBe("MINE");
    expect(read("docs/old2.md")).toBe("OLD-TWO");
    expect(out).toContain(`1. 폴더 만들기: inbox/ — ${ko.kept(ko.reasons.not_empty)}`);
  });

  it("K19 되돌리기를 두 번 하거나 기록 없이 하면 '없음'이고 집이 그대로다", () => {
    const pristine = snapshotTree(home);
    expect(service.undo(ID)).toBe(ko.nothingToUndo);
    expect(snapshotTree(home)).toEqual(pristine);
    propose([archive("docs/old.md")]);
    service.apply(ID);
    service.undo(ID);
    const afterFirst = snapshotTree(home);
    expect(service.undo(ID)).toBe(ko.nothingToUndo);
    expect(snapshotTree(home)).toEqual(afterFirst);
  });

  it("K20 적용 → 새 제안 → 적용 → 되돌리기는 둘째 적용만 되돌린다", () => {
    propose([archive("docs/old.md")]);
    service.apply(ID);
    propose([move("docs/old2.md", "notes/old2.md")]);
    service.apply(ID);
    service.undo(ID);
    expect(read("docs/old2.md")).toBe("OLD-TWO");
    expect(exists("notes/old2.md")).toBe(false);
    expect(read(`archive/${TODAY}/docs/old.md`)).toBe("OLD-ONE");
    expect(exists("docs/old.md")).toBe(false);
  });

  it("WM-04 K7 어떤 순서로 적용·되돌려도 파일이 사라지지 않는다", () => {
    const multiset = contentMultiset(home);
    const steps: Array<() => void> = [
      () => propose(FOUR()),
      () => service.apply(ID, [1, 2]),
      () => service.undo(ID),
      () => service.undo(ID),
      () => propose([archive("docs/old.md"), move("docs/sub", "sub"), row("add", "notes", "메모")]),
      () => service.apply(ID),
      () => fs.writeFileSync(abs(`archive/${TODAY}/docs/old.md`), "OLD-ONE"),
      () => service.undo(ID),
      () => propose([move("docs", "documents"), row("remove", "docs"), row("add", "documents", "문서")]),
      () => service.apply(ID),
      () => service.undo(ID),
      () => service.reject(ID),
    ];
    for (const [index, step] of steps.entries()) {
      step();
      expect(contentMultiset(home), `단계 ${index + 1}`).toEqual(multiset);
    }
  });
});

describe("경합과 방어", () => {
  it("K21 같은 프로젝트에 적용이 두 번 들어와도 작업마다 이동은 한 번이고 기록은 하나다", () => {
    propose([archive("docs/old.md"), archive("docs/old2.md")]);
    let renames = 0;
    moverOptions = {
      rename: (from, to) => {
        renames += 1;
        fs.renameSync(from, to);
      },
    };
    const other = makeService();
    const results = [service.apply(ID), other.apply(ID)];
    expect(renames).toBe(2);
    expect(results[1]).toBe(ko.none);
    expect(statuses()).toEqual(["1:done", "2:done"]);
  });

  it("WM-04 K22 보여 준 계획과 다른 계획은 적용되지 않는다 — 본 뒤 제안이 바뀌면 옮기지 않고 다시 확인하게 한다", () => {
    propose([archive("docs/old.md")], { shown: false });
    service.show(ID);
    // 제안기가 새 제안으로 바꿨다 — 1번이 다른 파일이다.
    propose([archive("docs/old2.md"), archive("docs/old.md")], { shown: false });
    const before = snapshotTree(home);
    const out = service.apply(ID, [1]);
    expect(snapshotTree(home)).toEqual(before);
    expect(out).toContain(ko.changed);
    expect(out).toContain("1. 보관: docs/old2.md");
    expect(store.readApplied(ID)).toBeUndefined();
    // 그 응답이 곧 보여 준 것이다 — 같은 명령을 다시 치면 이번에는 본 계획이 적용된다.
    service.apply(ID, [1]);
    expect(exists(`archive/${TODAY}/docs/old2.md`)).toBe(true);
    expect(read("docs/old.md")).toBe("OLD-ONE");
  });

  it("K22 보지 않은 제안은 거절도 하지 않고 먼저 보여 준다", () => {
    const proposal = propose([archive("docs/old.md")], { shown: false });
    const out = service.reject(ID);
    expect(out).toContain(ko.changed);
    expect(store.readProposal(ID)?.ops).toEqual(proposal.ops);
    expect(service.reject(ID)).toBe(ko.rejected);
  });

  it("WM-03 K23 계획은 뼈대를 옮기지 못한다 — 저장소가 뼈대·집 밖 원본이 든 계획을 내줘도 옮겨지지 않는다", () => {
    const outside = path.join(root, "outside.txt");
    fs.writeFileSync(outside, "OUTSIDE");
    const file = { kind: "file", size: 9, mtimeMs: fs.statSync(abs("memory.md")).mtimeMs } as const;
    const hostile: StructureProposal = {
      version: 1,
      createdAt: "t",
      shownAt: "t",
      ops: [
        { kind: "move", from: "memory.md", to: "docs/memory.md", reason: "x", source: file, dependsOn: [] },
        { kind: "archive", path: "memory/2026-01-01.md", reason: "x", source: file, dependsOn: [] },
        { kind: "move", from: "../../outside.txt", to: "docs/outside.txt", reason: "x", source: file, dependsOn: [] },
        { kind: "move", from: "docs/old.md", to: "../../escaped.md", reason: "x", source: { kind: "file", size: 7, mtimeMs: OLD }, dependsOn: [] },
        { kind: "move", from: "docs/old2.md", to: "skills/old2.md", reason: "x", source: { kind: "file", size: 7, mtimeMs: OLD }, dependsOn: [] },
        { kind: "mkdir", path: "memory/sub", reason: "x", dependsOn: [] },
        { kind: "structureRow", action: "add", folder: "memory", purpose: "x", reason: "x", dependsOn: [] },
      ],
    };
    const before = snapshotTree(home);
    const doubled = new StructureReviewService({
      store: {
        readProposal: () => hostile,
        writeProposal: () => true,
        deleteProposal: () => true,
        readApplied: () => undefined,
        writeApplied: () => true,
      },
      moverFor: () => new HomeMover(home),
      readStructure: () => structure(),
      writeStructure: (_id, content) => fs.writeFileSync(abs("STRUCTURE.md"), content),
      declaredMoves: { entryMoved: () => {}, emptyFolderRemoved: () => {} },
      now: () => NOW,
      locale: "ko",
    });
    doubled.apply(ID);
    expect(snapshotTree(home)).toEqual(before);
    expect(fs.readFileSync(outside, "utf-8")).toBe("OUTSIDE");
    expect(fs.existsSync(path.join(root, "escaped.md"))).toBe(false);
  });

  it("K24 LLM 도 제안기도 없이 만든 서비스에서 네 가지가 다 동작한다", () => {
    const plain = new StructureReviewService({
      store,
      moverFor: () => new HomeMover(home),
      readStructure: () => structure(),
      writeStructure: (_id, content) => fs.writeFileSync(abs("STRUCTURE.md"), content),
      declaredMoves: { entryMoved: () => {}, emptyFolderRemoved: () => {} },
      now: () => NOW,
      locale: "en",
    });
    const en = structureReviewText("en");
    expect(plain.show(ID)).toBe(en.none);
    propose([archive("docs/old.md")], { shown: false });
    expect(plain.show(ID)).toContain(en.planTitle(1));
    expect(plain.apply(ID)).toContain(en.appliedTitle(1, 0));
    expect(plain.undo(ID)).toContain(en.undoneTitle(1, 0));
    propose([archive("docs/old.md")]);
    expect(plain.reject(ID)).toBe(en.rejected);
    expect(plain.usage()).toBe(en.usage);
  });

  it("K26 집 루트에 archive 라는 파일이 있으면 보관은 건너뛰고 던지지 않는다", () => {
    propose([archive("docs/old.md"), move("docs/old2.md", "notes/old2.md")]);
    writeAged(home, "archive", "I AM A FILE");
    const multiset = contentMultiset(home);
    expect(() => service.apply(ID)).not.toThrow();
    expect(statuses()).toEqual(["1:skipped:blocked", "2:done"]);
    expect(read("archive")).toBe("I AM A FILE");
    expect(read("docs/old.md")).toBe("OLD-ONE");
    expect(contentMultiset(home)).toEqual(multiset);
  });

  it("K27 같은 날 같은 경로를 두 번째로 보관하면 건너뛰고 먼저 보관된 파일이 그대로다", () => {
    propose([archive("docs/old.md")]);
    service.apply(ID);
    writeAged(home, "docs/old.md", "SECOND-GENERATION", OLD);
    propose([archive("docs/old.md")]);
    const multiset = contentMultiset(home);
    service.apply(ID);
    expect(statuses()).toEqual(["1:skipped:dest_exists"]);
    expect(read(`archive/${TODAY}/docs/old.md`)).toBe("OLD-ONE");
    expect(read("docs/old.md")).toBe("SECOND-GENERATION");
    expect(contentMultiset(home)).toEqual(multiset);
  });

  it("K27 다른 날 보관하면 날짜 폴더가 달라 겹치지 않는다", () => {
    propose([archive("docs/old.md")]);
    service.apply(ID);
    writeAged(home, "docs/old.md", "SECOND-GENERATION", OLD);
    propose([archive("docs/old.md")]);
    now = new Date(2026, 9, 26, 9, 0, 0);
    service.apply(ID);
    expect(read(`archive/${TODAY}/docs/old.md`)).toBe("OLD-ONE");
    expect(read("archive/2026-10-26/docs/old.md")).toBe("SECOND-GENERATION");
  });
});

describe("옮긴 것을 명령 뒤 확인에 알린다 (T-1776)", () => {
  const OLD_AT = `archive/${TODAY}/docs/old.md`;
  const OLD2_AT = `archive/${TODAY}/docs/old2.md`;
  const gone = (from: string, to: string, kind = "file") => ({ from, to, kind, onDisk: [false, true] });

  it("AT-R1 적용과 되돌리기가 옮긴 뒤 작업마다 한 번씩, 파일과 폴더를 가려 알린다", () => {
    propose([archive("docs/old.md"), move("docs/sub", "notes/sub")]);
    service.apply(ID);
    expect(statuses()).toEqual(["1:done", "2:done"]);
    expect(moved).toHaveLength(2);
    expect(moved).toEqual(expect.arrayContaining([gone("docs/old.md", OLD_AT), gone("docs/sub", "notes/sub", "dir")]));
    moved = [];
    service.undo(ID);
    expect(moved).toHaveLength(2);
    expect(moved).toEqual(expect.arrayContaining([gone(OLD_AT, "docs/old.md"), gone("notes/sub", "docs/sub", "dir")]));
  });

  it.each(["apply", "undo"])("AT-R2 %s 에서 실패한 옮기기는 알리지 않는다", (when) => {
    propose([archive("docs/old.md"), archive("docs/old2.md")]);
    const failOld = (): void => {
      moverOptions = {
        rename: (from, to) => {
          if (path.basename(from) === "old.md") throw Object.assign(new Error("EIO"), { code: "EIO" });
          fs.renameSync(from, to);
        },
      };
    };
    if (when === "apply") failOld();
    service.apply(ID);
    if (when === "apply") {
      expect(moved).toEqual([gone("docs/old2.md", OLD2_AT)]);
      return;
    }
    failOld();
    moved = [];
    service.undo(ID);
    expect(moved).toEqual([gone(OLD2_AT, "docs/old2.md")]);
    expect(read(OLD_AT)).toBe("OLD-ONE");
  });

  it.each<[string, () => void, () => void]>([
    ["적용 전에 바뀜", () => fs.writeFileSync(abs("docs/old.md"), "GREW-LONGER"), () => {}],
    ["되돌리기 전에 바뀜", () => {}, () => fs.writeFileSync(abs(OLD_AT), "GREW-LONGER")],
    ["원래 자리에 파일이 있음", () => {}, () => fs.writeFileSync(abs("docs/old.md"), "NEW")],
  ])("AT-R3 건너뛴 옮기기는 알리지 않는다 — %s", (_name, beforeApply, beforeUndo) => {
    propose([archive("docs/old.md")]);
    beforeApply();
    service.apply(ID);
    const applied = statuses()[0] === "1:done";
    expect(moved).toHaveLength(applied ? 1 : 0);
    moved = [];
    if (applied) beforeUndo();
    service.undo(ID);
    expect(moved).toEqual([]);
    expect(removed).toEqual([]);
  });

  it("AT-R4 되돌린 뒤 실제로 치운 빈 폴더만 한 번씩 알린다", () => {
    propose([archive("docs/old.md")]);
    service.apply(ID);
    const created = record().ops[0]!.createdDirs ?? [];
    expect(created.length).toBeGreaterThan(0);
    expect(removed).toEqual([]);
    service.undo(ID);
    expect(created.some(exists)).toBe(false);
    expect(removed).toEqual([...created].reverse().map((folder) => ({ folder, onDisk: false })));
  });

  it("AT-R5 다른 파일이 있어 치우지 못한 폴더는 알리지 않는다", () => {
    propose([archive("docs/old.md")]);
    service.apply(ID);
    expect(record().ops[0]!.createdDirs).toContain(`archive/${TODAY}`);
    fs.writeFileSync(abs(`archive/${TODAY}/other.md`), "OTHER");
    service.undo(ID);
    expect(removed).toEqual([{ folder: `archive/${TODAY}/docs`, onDisk: false }]);
    expect(read(`archive/${TODAY}/other.md`)).toBe("OTHER");
  });

  it("AT-A4 declaredMoves 를 빼면 컴파일되지 않는다", () => {
    const missing = (deps: Omit<StructureReviewServiceDeps, "declaredMoves">) =>
      // @ts-expect-error declaredMoves 는 필수다 — 빠지면 조용히 예전 동작으로 돌아간다
      new StructureReviewService(deps);
    expect(missing).toBeTypeOf("function");
  });
});
