/**
 * 구조 점검이 held 사용자 `STRUCTURE.md` 를 sponge 표로 고치는가 — 재현 (T-1438, 명세 WM-04).
 *
 * 1판 프로젝트의 집에 사용자 파일 `STRUCTURE.md` 가 있다(2판이 그 이름을 뼈대로 만들었다 — T-1424 가 held 로
 * 기록). 사용자 글이 sponge 표와 같은 꼴이어도 그것은 사용자 것이다. 실제 임시 폴더에서 실제 파일로 본다.
 *
 * - 제안: 정해진 배선(`maintenance.ts` 의 `readDocs`)은 held 이름을 읽지 않으므로 표가 없고, 모델이 낸 표 행은
 *   버려진다 — 재현되지 않는다(지금 동작을 지킨다).
 * - 적용: 이름이 held 가 아니던 때 저장된 제안(#2648 이전 판, 또는 되돌리기가 이름을 다시 held 로 만든 뒤 남은
 *   제안)에 표 행이 있으면, 적용이 held 를 묻지 않고 사용자 파일을 고친다 — 재현된다.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StructureProposer } from "../../../src/app/projects/structure-proposer.js";
import { StructureReviewService } from "../../../src/app/projects/structure-review-service.js";
import { structureReviewText } from "../../../src/app/projects/structure-review-text.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import type { StructureOpDraft, StructureProposal } from "../../../src/contracts/projects/structure-review.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { RESERVED_ENTRIES } from "../../../src/core/projects/file-contracts.js";
import { renderStructureMd } from "../../../src/core/projects/structure-doc.js";
import { deriveReviewFacts, validateStructurePlan, type HomeSurvey } from "../../../src/core/projects/structure-review.js";
import { HomeMover } from "../../../src/platform/projects/home-mover.js";
import { surveyHome } from "../../../src/platform/projects/home-survey.js";
import { StructureReviewStore } from "../../../src/platform/projects/structure-review-store.js";
import { loadPromptTemplates } from "../../../src/platform/prompts/loader.js";
import { writeAged } from "../../helpers/home-tree.js";
import { makeLogger, type MockLogger } from "../../helpers/logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const PROMPTS_DIR = fileURLToPath(new URL("../../../prompts", import.meta.url));
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date(2026, 10, 21, 9, 30, 0);
const OLD = NOW.getTime() - 200 * DAY;
const ID = "stocks";
const HELD = "STRUCTURE.md";
const SHALLOW = new Set(RESERVED_ENTRIES.filter((entry) => entry.kind === "dir").map((entry) => entry.name));
const ko = structureReviewText("ko");
/** The user's own file: it happens to have sponge's table shape, plus the user's words. */
const USER_STRUCTURE = `${renderStructureMd()}\nUSER-WORDS\n`;

let root: string;
let home: string;
let logger: MockLogger;
let store: StructureReviewStore;
let heldNames: Set<string>;
const names = {
  held: vi.fn((_id: string) => [...heldNames]),
  release: vi.fn((_id: string, name: string) => heldNames.delete(name)),
  hold: vi.fn((_id: string, name: string) => (heldNames.add(name), true)),
};

const abs = (rel: string) => path.join(home, rel);
const userFile = () => fs.readFileSync(abs(HELD), "utf8");
const survey = (held: readonly string[]): HomeSurvey =>
  surveyHome(home, { maxEntries: 5000, shallowTopLevel: new Set([...SHALLOW].filter((name) => !held.includes(name))) });
/** Reads a project document the way the Gateway wiring does: a held name is never read. */
const readDoc = (held: readonly string[], file: string): string | undefined =>
  held.includes(file) || !fs.existsSync(abs(file)) || !fs.statSync(abs(file)).isFile() ? undefined : fs.readFileSync(abs(file), "utf8");

type ServiceOptions = { readonly held?: () => readonly string[] | undefined; readonly noSkeletonNames?: boolean };

const io = {
  read: vi.fn((_id: string) => readDoc([], HELD)),
  write: vi.fn((_id: string, content: string) => fs.writeFileSync(abs(HELD), content)),
};

function makeService(options: ServiceOptions = {}): StructureReviewService {
  const held = options.held;
  const skeletonNames = held ? { ...names, held: (_id: string) => held() } : names;
  return new StructureReviewService({
    store,
    moverFor: () => new HomeMover(home),
    readStructure: io.read,
    writeStructure: io.write,
    declaredMoves: { entryMoved: () => {}, emptyFolderRemoved: () => {} },
    now: () => NOW,
    locale: "ko",
    logger,
    ...(options.noSkeletonNames ? {} : { skeletonNames }),
  });
}

const ROW_RESEARCH = { kind: "structureRow", action: "add", folder: "research", purpose: "조사 자료", reason: "표에 없는 폴더" } as const;
const ROW_DRAFTS = { kind: "structureRow", action: "add", folder: "drafts", purpose: "초안", reason: "표에 없는 폴더" } as const;
const MOVE_DRAFTS = { kind: "move", from: "drafts", to: "work/drafts", reason: "정리" } as const;

/** A shown proposal validated while the name was not held (the file read as sponge's). */
function storeProposalFromBeforeHold(drafts: StructureOpDraft[] = [ROW_RESEARCH]): StructureProposal {
  const s = survey([]);
  const { ops } = validateStructurePlan(drafts, s, deriveReviewFacts(s, { structure: USER_STRUCTURE }, NOW.getTime()), USER_STRUCTURE, []);
  expect(ops).toHaveLength(drafts.length);
  const proposal: StructureProposal = { version: 1, createdAt: "t", shownAt: "t", ops };
  store.writeProposal(ID, proposal);
  return proposal;
}
const storeRowProposalFromBeforeHold = (): StructureProposal => storeProposalFromBeforeHold();

const statuses = () => store.readApplied(ID)!.ops.map((entry) => ({ kind: entry.op.kind, status: entry.status, reason: entry.reason }));
const blockedRow = { kind: "structureRow", status: "skipped", reason: "blocked" };

/** Applies `drafts` while the name is not held, then the user holds `STRUCTURE.md` again. Returns the written file. */
function applyThenHold(drafts: StructureOpDraft[]): string {
  heldNames.clear();
  storeProposalFromBeforeHold(drafts);
  makeService().apply(ID);
  const after = userFile();
  expect(after).not.toBe(USER_STRUCTURE);
  heldNames.add(HELD);
  io.read.mockClear();
  io.write.mockClear();
  return after;
}

beforeEach(() => {
  root = makeTempDir("sponge-held-structure-");
  home = path.join(root, "projects", ID);
  fs.mkdirSync(home, { recursive: true });
  logger = makeLogger();
  store = new StructureReviewStore({ layoutOf: (id) => dataLayout(root).projectStructureReview(id), logger });
  heldNames = new Set([HELD]);
  names.held.mockClear();
  names.release.mockClear();
  names.hold.mockClear();
  io.read.mockClear();
  io.write.mockClear();
  writeAged(home, "PROJECT.md", "# project\n");
  writeAged(home, "memory.md", "# memory\n");
  writeAged(home, "todo.md", "# todo\n");
  writeAged(home, "research/a.md", "A", OLD);
  writeAged(home, "drafts/b.md", "B", OLD);
  fs.writeFileSync(abs(HELD), USER_STRUCTURE);
});
afterEach(() => cleanupDir(root));

describe("held 사용자 STRUCTURE.md 와 표 행 (T-1438 재현)", () => {
  it("WM-04 HS-R1 held 면 모델이 표 행을 내도 제안에 들지 않는다", async () => {
    const executor = vi.fn(
      async (_input: AttemptInput): Promise<AttemptOutput> => ({
        assistantText: JSON.stringify({
          ops: [{ kind: "structureRow", action: "add", folder: "research", purpose: "조사 자료", reason: "표에 없는 폴더" }],
        }),
      }),
    );
    const proposer = new StructureProposer({
      store,
      survey: (_id, held) => survey(held),
      heldNames: () => [...heldNames],
      heldMoveReason: ko.heldMoveReason,
      readDocs: (_id, held) => {
        const docs = { project: readDoc(held, "PROJECT.md"), structure: readDoc(held, HELD), todo: readDoc(held, "todo.md") };
        return Object.fromEntries(Object.entries(docs).filter(([, body]) => body !== undefined));
      },
      provider: "anthropic",
      model: "m",
      template: loadPromptTemplates(PROMPTS_DIR).structureReview,
      outputLanguage: () => "Korean",
      notify: () => {},
      now: () => NOW,
      logger,
    });
    await proposer.review(ID, { executor });
    const ops = store.readProposal(ID)?.ops ?? [];
    expect(ops.some((op) => op.kind === "structureRow")).toBe(false);
    expect(userFile()).toBe(USER_STRUCTURE);
  });

  it("WM-04 HS-R2 held 가 아니던 때의 표 행 제안을 held 인 지금 적용해도 사용자 파일은 그대로다", () => {
    storeRowProposalFromBeforeHold();
    makeService().apply(ID);
    expect(userFile()).toBe(USER_STRUCTURE);
  });
});

describe("적용 — held 면 표 행이 STRUCTURE.md 를 건드리지 않는다 (HS-A)", () => {
  it("WM-04 HS-A1 held 면 고른 표 행 전부 blocked 이고, 읽기·쓰기가 한 번도 없다", () => {
    storeProposalFromBeforeHold([ROW_RESEARCH, ROW_DRAFTS]);
    const out = makeService().apply(ID);
    expect(io.read).not.toHaveBeenCalled();
    expect(io.write).not.toHaveBeenCalled();
    expect(statuses()).toEqual([blockedRow, blockedRow]);
    expect(store.readApplied(ID)!.structureDoc).toBeUndefined();
    expect(out).toContain(ko.reasons.blocked);
    expect(userFile()).toBe(USER_STRUCTURE);
  });

  it("WM-04 HS-A2 표 행만 막히고 같은 제안의 다른 폴더 이동은 그대로 적용된다", () => {
    storeProposalFromBeforeHold([MOVE_DRAFTS, ROW_RESEARCH]);
    makeService().apply(ID);
    expect(fs.existsSync(abs("work/drafts/b.md"))).toBe(true);
    expect(fs.existsSync(abs("drafts"))).toBe(false);
    expect(statuses()).toEqual([{ kind: "move", status: "done", reason: undefined }, blockedRow]);
    expect(io.write).not.toHaveBeenCalled();
    expect(userFile()).toBe(USER_STRUCTURE);
  });

  it("WM-04 HS-A3 held 판정이 실패하면(undefined) 표 행을 막는다 — 읽기·쓰기 없음, 예외 없음", () => {
    storeRowProposalFromBeforeHold();
    expect(() => makeService({ held: () => undefined }).apply(ID)).not.toThrow();
    expect(io.read).not.toHaveBeenCalled();
    expect(io.write).not.toHaveBeenCalled();
    expect(statuses()).toEqual([blockedRow]);
    expect(store.readApplied(ID)!.finished).toBe(true);
    expect(userFile()).toBe(USER_STRUCTURE);
  });

  it.each([[[] as string[]], [["memory"]]])("WM-04 HS-A4 STRUCTURE.md 가 held 가 아니면(held=%j) 지금처럼 표 행이 써진다", (held) => {
    storeRowProposalFromBeforeHold();
    makeService({ held: () => held }).apply(ID);
    expect(io.write).toHaveBeenCalledTimes(1);
    expect(userFile()).toContain("| research/ | 조사 자료 |");
    expect(statuses()).toEqual([{ kind: "structureRow", status: "done", reason: undefined }]);
  });

  it("WM-04 HS-A5 skeletonNames 를 주입하지 않으면 held 없음으로 보고 표 행이 써진다", () => {
    storeRowProposalFromBeforeHold();
    makeService({ noSkeletonNames: true }).apply(ID);
    expect(io.write).toHaveBeenCalledTimes(1);
    expect(userFile()).toContain("| research/ | 조사 자료 |");
  });

  it("WM-04 HS-A6 막힌 표 행은 적용 로그의 skipped 로 세어지고 done 은 0 이다", () => {
    storeProposalFromBeforeHold([ROW_RESEARCH, ROW_DRAFTS]);
    makeService().apply(ID);
    const applied = logger.info.mock.calls.find((call) => call[0] === "project.structure_review.applied");
    expect(applied?.[1]).toMatchObject({ projectId: ID, done: 0, skipped: 2, failed: 0 });
  });
});

describe("되돌리기 — held 면 STRUCTURE.md 를 복원하지 않는다 (HS-U)", () => {
  it("WM-04 HS-U1 적용 뒤 이름이 held 가 되면 되돌리기는 표를 쓰지 않고 blocked 로 남겼다고 알린다", () => {
    const after = applyThenHold([ROW_RESEARCH]);
    const out = makeService().undo(ID);
    expect(io.write).not.toHaveBeenCalled();
    expect(userFile()).toBe(after);
    expect(out).toContain(ko.kept(ko.reasons.blocked));
  });

  it("WM-04 HS-U2 같은 기록의 이동은 원래 자리로 돌아가고 표 복원만 남는다", () => {
    const after = applyThenHold([MOVE_DRAFTS, ROW_RESEARCH]);
    expect(fs.existsSync(abs("work/drafts/b.md"))).toBe(true);
    const out = makeService().undo(ID);
    expect(fs.existsSync(abs("drafts/b.md"))).toBe(true);
    expect(fs.existsSync(abs("work/drafts"))).toBe(false);
    expect(io.write).not.toHaveBeenCalled();
    expect(userFile()).toBe(after);
    expect(out).toContain(ko.kept(ko.reasons.blocked));
  });

  it("WM-04 HS-U3 되돌리기에서 held 판정이 실패하면 표를 쓰지 않는다", () => {
    const after = applyThenHold([ROW_RESEARCH]);
    const out = makeService({ held: () => undefined }).undo(ID);
    expect(io.write).not.toHaveBeenCalled();
    expect(userFile()).toBe(after);
    expect(out).toContain(ko.kept(ko.reasons.blocked));
  });

  it("WM-04 HS-U4 held 가 아니고 글이 적용 직후 그대로면 지금처럼 doc.before 로 복원된다", () => {
    applyThenHold([ROW_RESEARCH]);
    heldNames.clear();
    makeService().undo(ID);
    expect(io.write).toHaveBeenCalledTimes(1);
    expect(io.write).toHaveBeenCalledWith(ID, USER_STRUCTURE);
    expect(userFile()).toBe(USER_STRUCTURE);
  });
});
