/**
 * 구조 점검이 겹친 뼈대 이름을 푸는 길 — 제안·적용·되돌리기·목적지 바꾸기
 * (T-1424 §5 SN-P1~P3·SN-S1~S10, 명세 WM-04·WM-03).
 *
 * 1판 프로젝트의 집에 사용자 폴더 `STRUCTURE.md/` 가 있다(2판이 그 이름을 뼈대로 만들었다). 실제 임시 폴더에서
 * 실제 조사·이동으로 본다. 모델은 가짜 실행기다.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StructureProposer } from "../../../src/app/projects/structure-proposer.js";
import { StructureReviewService } from "../../../src/app/projects/structure-review-service.js";
import { structureReviewText } from "../../../src/app/projects/structure-review-text.js";
import type { AttemptExecutor, AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import type { StructureOpDraft, StructureProposal } from "../../../src/contracts/projects/structure-review.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { RESERVED_ENTRIES } from "../../../src/core/projects/file-contracts.js";
import { heldEntryMoves } from "../../../src/core/projects/skeleton-names.js";
import { deriveReviewFacts, validateStructurePlan, type HomeSurvey } from "../../../src/core/projects/structure-review.js";
import { HomeMover } from "../../../src/platform/projects/home-mover.js";
import { surveyHome } from "../../../src/platform/projects/home-survey.js";
import { StructureReviewStore } from "../../../src/platform/projects/structure-review-store.js";
import { loadPromptTemplates } from "../../../src/platform/prompts/loader.js";
import { contentMultiset, snapshotTree, writeAged } from "../../helpers/home-tree.js";
import { makeLogger, type MockLogger } from "../../helpers/logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const PROMPTS_DIR = fileURLToPath(new URL("../../../prompts", import.meta.url));
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date(2026, 9, 19, 9, 30, 0);
const OLD = NOW.getTime() - 200 * DAY;
const ID = "stocks";
const HELD = "STRUCTURE.md";
const SHALLOW = new Set(RESERVED_ENTRIES.filter((entry) => entry.kind === "dir").map((entry) => entry.name));
const ko = structureReviewText("ko");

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
const exists = (rel: string) => fs.existsSync(abs(rel));
const survey = (held: readonly string[] = [...heldNames]): HomeSurvey =>
  surveyHome(home, { maxEntries: 5000, shallowTopLevel: new Set([...SHALLOW].filter((name) => !held.includes(name))) });

function seedHome(): void {
  writeAged(home, "PROJECT.md", "# project\n");
  writeAged(home, "memory.md", "# memory\n");
  writeAged(home, "todo.md", "# todo\n");
  writeAged(home, "memory/2026-01-01.md", "log", OLD);
  writeAged(home, "STRUCTURE.md/plan.md", "USER-PLAN");
  writeAged(home, "STRUCTURE.md/notes/n.md", "USER-NOTE");
}

function makeService(): StructureReviewService {
  return new StructureReviewService({
    store,
    moverFor: () => new HomeMover(home),
    readStructure: () => undefined,
    writeStructure: () => {},
    declaredMoves: { entryMoved: () => {}, emptyFolderRemoved: () => {} },
    now: () => NOW,
    locale: "ko",
    logger,
    skeletonNames: names,
  });
}

/** Stores the held moves plus `extra` as a proposal the user was shown — fingerprints are the disk's own. */
function propose(extra: StructureOpDraft[] = []): StructureProposal {
  const s = survey();
  const drafts = [...heldEntryMoves([...heldNames], s, ko.heldMoveReason), ...extra];
  const { ops } = validateStructurePlan(drafts, s, deriveReviewFacts(s, {}, NOW.getTime()), undefined, [...heldNames]);
  expect(ops).toHaveLength(drafts.length);
  const proposal: StructureProposal = { version: 1, createdAt: "t", shownAt: "t", ops };
  store.writeProposal(ID, proposal);
  return proposal;
}

type ProposerOptions = { readonly executor?: AttemptExecutor; readonly timeoutMs?: number; readonly signal?: AbortSignal };

function makeProposer(responder: () => string, options: ProposerOptions = {}) {
  const inputs: AttemptInput[] = [];
  const executor =
    options.executor ??
    vi.fn(async (input: AttemptInput): Promise<AttemptOutput> => {
      inputs.push(input);
      return { assistantText: responder() };
    });
  const notices: number[] = [];
  const proposer = new StructureProposer({
    store,
    survey: (_id, held) => survey(held),
    heldNames: () => [...heldNames],
    heldMoveReason: ko.heldMoveReason,
    readDocs: () => ({}),
    provider: "anthropic",
    model: "m",
    template: loadPromptTemplates(PROMPTS_DIR).structureReview,
    outputLanguage: () => "Korean",
    notify: (_id, count) => {
      notices.push(count);
    },
    now: () => NOW,
    logger,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  const call = { executor, ...(options.signal !== undefined ? { signal: options.signal } : {}) };
  return { review: () => proposer.review(ID, call), executor, inputs, notices };
}

beforeEach(() => {
  root = makeTempDir("sponge-held-names-");
  home = path.join(root, "projects", ID);
  fs.mkdirSync(home, { recursive: true });
  logger = makeLogger();
  store = new StructureReviewStore({ layoutOf: (id) => dataLayout(root).projectStructureReview(id), logger });
  heldNames = new Set([HELD]);
  names.held.mockClear();
  names.release.mockClear();
  names.hold.mockClear();
  seedHome();
});
afterEach(() => cleanupDir(root));

describe("제안 (SN-P)", () => {
  it("WM-04 SN-P1 다른 사실이 없고 겹친 이름만 있으면 모델 없이 옮기기 하나를 제안하고, 집은 그대로다", async () => {
    const before = snapshotTree(home);
    const proposer = makeProposer(() => '{"ops":[]}');
    expect(await proposer.review()).toBe("proposed");
    expect(proposer.executor).not.toHaveBeenCalled();
    const ops = store.readProposal(ID)!.ops;
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ kind: "move", from: HELD, to: "STRUCTURE.md-1", reason: ko.heldMoveReason });
    expect(proposer.notices).toEqual([1]);
    expect(logger.info.mock.calls.some((call) => call[0] === "project.structure_review.proposed")).toBe(true);
    expect(snapshotTree(home)).toEqual(before);
  });

  it("SN-P2 사실이 있으면 코드 move 가 맨 앞이고, 모델이 겹친 이름을 출발지로 낸 연산은 버려진다", async () => {
    writeAged(home, "docs/old.md", "OLD", OLD);
    const proposer = makeProposer(() =>
      JSON.stringify({
        ops: [
          { kind: "move", from: HELD, to: "somewhere", reason: "모델" },
          { kind: "archive", path: "docs/old.md", reason: "오래됨" },
        ],
      }),
    );
    expect(await proposer.review()).toBe("proposed");
    expect(proposer.executor).toHaveBeenCalledTimes(1);
    const ops = store.readProposal(ID)!.ops;
    expect(ops.map((op) => op.kind)).toEqual(["move", "archive"]);
    expect(ops[0]).toMatchObject({ from: HELD, to: "STRUCTURE.md-1" });
    // The model never saw the held folder's contents.
    expect(JSON.stringify(proposer.inputs[0])).not.toContain("plan.md");
  });

  it("SN-P3 겹친 이름이 없으면 사실도 없는 집에서는 아무것도 제안하지 않는다", async () => {
    heldNames.clear();
    fs.rmSync(abs(HELD), { recursive: true });
    const proposer = makeProposer(() => '{"ops":[]}');
    expect(await proposer.review()).toBe("nothing");
    expect(store.readProposal(ID)).toBeUndefined();
  });
});

describe("적용·되돌리기 (SN-S)", () => {
  it("WM-04 SN-S1 겹침 제안을 거절하면 집도 held 도 그대로다", () => {
    propose();
    const before = snapshotTree(home);
    const service = makeService();
    expect(service.reject(ID)).toBe(ko.rejected);
    expect(snapshotTree(home)).toEqual(before);
    expect(heldNames.has(HELD)).toBe(true);
  });

  it("WM-04 SN-S2 확인해 적용하면 폴더가 STRUCTURE.md-1 로 가고, 이름이 풀린다", () => {
    propose();
    const files = contentMultiset(home);
    makeService().apply(ID);
    expect(exists("STRUCTURE.md-1/plan.md")).toBe(true);
    expect(exists("STRUCTURE.md-1/notes/n.md")).toBe(true);
    expect(exists(HELD)).toBe(false);
    expect(store.readApplied(ID)!.ops[0]!.status).toBe("done");
    expect(names.release).toHaveBeenCalledWith(ID, HELD);
    expect(heldNames.has(HELD)).toBe(false);
    expect(contentMultiset(home)).toEqual(files);
  });

  it("WM-03 SN-S3 그 사이 held 가 아니게 된 이름의 move 는 막히고, 다른 연산은 진행된다", () => {
    writeAged(home, "docs/a.md", "A");
    propose([{ kind: "mkdir", path: "inbox", reason: "새 폴더" }]);
    heldNames.clear();
    makeService().apply(ID);
    const ops = store.readApplied(ID)!.ops;
    expect(ops.find((entry) => entry.op.kind === "move")).toMatchObject({ status: "skipped", reason: "blocked" });
    expect(ops.find((entry) => entry.op.kind === "mkdir")?.status).toBe("done");
    expect(exists(`${HELD}/plan.md`)).toBe(true);
    expect(names.release).not.toHaveBeenCalled();
  });

  it("WM-04 SN-S4 적용 → 되돌리기: 폴더가 원위치로 오고 이름이 다시 held 다", () => {
    propose();
    const before = snapshotTree(home);
    const service = makeService();
    service.apply(ID);
    service.undo(ID);
    expect(snapshotTree(home)).toEqual(before);
    expect(names.hold).toHaveBeenCalledWith(ID, HELD);
    expect(heldNames.has(HELD)).toBe(true);
  });

  it("SN-S4 그 사이 sponge 가 그 이름을 만들었으면 그 연산은 그대로 두고 보고한다, 다른 연산은 되돌아간다", () => {
    propose([{ kind: "mkdir", path: "inbox", reason: "새 폴더" }]);
    const service = makeService();
    service.apply(ID);
    fs.writeFileSync(abs(HELD), "sponge's own");
    const out = service.undo(ID);
    expect(out).toContain(ko.kept(ko.reasons.dest_exists));
    expect(exists("STRUCTURE.md-1/plan.md")).toBe(true);
    expect(exists("inbox")).toBe(false);
    expect(names.hold).not.toHaveBeenCalled();
  });
});

describe("목적지 바꾸기 (SN-S5~S10)", () => {
  const raw = () => fs.readFileSync(dataLayout(root).projectStructureReview(ID).proposalFile, "utf-8");

  it.each([
    ["memory", "invalid"],
    ["../x", "invalid"],
    [".hidden", "invalid"],
    ["archive/x", "invalid"],
  ] as const)("SN-S5 뼈대·모양 위반 목적지 %s 는 거부되고 제안은 그대로다", (to, why) => {
    propose();
    const before = raw();
    expect(makeService().rename(ID, 1, to)).toBe(ko.renameRefused(1, ko.renameReasons[why]));
    expect(raw()).toBe(before);
  });

  it("SN-S6 이미 있는 경로·다른 연산과 겹치는 경로는 거부된다", () => {
    writeAged(home, "docs/a.md", "A");
    propose([{ kind: "mkdir", path: "inbox", reason: "새 폴더" }]);
    const before = raw();
    const service = makeService();
    expect(service.rename(ID, 1, "docs")).toBe(ko.renameRefused(1, ko.renameReasons["taken"]));
    expect(service.rename(ID, 1, "inbox")).toBe(ko.renameRefused(1, ko.renameReasons["taken"]));
    expect(service.rename(ID, 1, "inbox/sub")).toBe(ko.renameRefused(1, ko.renameReasons["taken"]));
    // Inside the held folder: its first segment is a skeleton name, so the path itself cannot be used.
    expect(service.rename(ID, 1, `${HELD}/inner`)).toBe(ko.renameRefused(1, ko.renameReasons["invalid"]));
    expect(raw()).toBe(before);
  });

  it("SN-S7 파일을 집 바로 아래로 보내는 목적지는 거부된다", () => {
    writeAged(home, "docs/a.md", "A");
    heldNames.clear();
    fs.rmSync(abs(HELD), { recursive: true });
    propose([{ kind: "move", from: "docs/a.md", to: "notes/a.md", reason: "정리" }]);
    expect(makeService().rename(ID, 1, "a.md")).toBe(ko.renameRefused(1, ko.renameReasons["invalid"]));
  });

  it("SN-S8 이동이 아닌 항목·다른 연산이 기대는 이동은 바꿀 수 없다", () => {
    writeAged(home, "notes/n.md", "N");
    heldNames.clear();
    fs.rmSync(abs(HELD), { recursive: true });
    propose([
      { kind: "move", from: "notes", to: "inbox", reason: "정리" },
      { kind: "mkdir", path: "inbox/sub", reason: "새 폴더" },
    ]);
    const service = makeService();
    expect(service.rename(ID, 2, "x")).toBe(ko.renameRefused(2, ko.renameReasons["not_move"]));
    expect(service.rename(ID, 1, "box")).toBe(ko.renameRefused(1, ko.renameReasons["depended"]));
  });

  it("SN-S9 번호가 범위 밖이면 번호 안내, 보이지 않은 제안이면 다시 보여 준다", () => {
    const proposal = propose();
    const service = makeService();
    expect(service.rename(ID, 5, "x")).toBe(ko.badNumbers(1));
    const { shownAt: _shown, ...unshown } = proposal;
    store.writeProposal(ID, unshown);
    expect(service.rename(ID, 1, "x")).toContain(ko.changed);
  });

  it("SN-S10 바꾼 목적지로 적용되고, 규칙 목적지(STRUCTURE.md-1)는 생기지 않는다", () => {
    propose();
    const service = makeService();
    const out = service.rename(ID, 1, "내 구조");
    expect(out).toContain(ko.renamed(1, "내 구조"));
    expect(out).toContain("이동: STRUCTURE.md → 내 구조");
    service.apply(ID);
    expect(exists("내 구조/plan.md")).toBe(true);
    expect(exists("STRUCTURE.md-1")).toBe(false);
    expect(names.release).toHaveBeenCalledWith(ID, HELD);
  });
});

describe("계획이 아닌 답 (SN-X)", () => {
  const events = (name: string) => logger.info.mock.calls.filter((call) => call[0] === name);

  beforeEach(() => {
    writeAged(home, "docs/old.md", "OLD", OLD);
  });

  it("WM-04 SN-X1 답이 계획이 아니어도 held 이동이 있으면 그것만 제안하고 알림 한 번·점검 시각을 찍는다", async () => {
    const proposer = makeProposer(() => "not json at all");
    expect(await proposer.review()).toBe("proposed");
    const ops = store.readProposal(ID)!.ops;
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ kind: "move", from: HELD, to: "STRUCTURE.md-1" });
    expect(proposer.notices).toEqual([1]);
    expect(store.readState(ID)?.lastReviewedAt).toBe(NOW.toISOString());
    expect(events("project.structure_review.plan_invalid")).toHaveLength(1);
    expect(events("project.structure_review.held_kept")).toHaveLength(0);
  });

  it("SN-X2 held 이동이 없으면 지금처럼 nothing 이고 아무것도 저장하지 않는다", async () => {
    heldNames.clear();
    fs.rmSync(abs(HELD), { recursive: true });
    const proposer = makeProposer(() => "not json at all");
    expect(await proposer.review()).toBe("nothing");
    expect(store.readProposal(ID)).toBeUndefined();
    expect(proposer.notices).toEqual([]);
    expect(store.readState(ID)?.lastReviewedAt).toBe(NOW.toISOString());
    expect(events("project.structure_review.plan_invalid")).toHaveLength(1);
  });
});

describe("모델 실패 회차 (SN-F)", () => {
  const events = (name: string) => logger.info.mock.calls.filter((call) => call[0] === name);
  const warned = (name: string) => logger.warn.mock.calls.filter((call) => call[0] === name);
  const never = (): AttemptExecutor => vi.fn(() => new Promise<AttemptOutput>(() => {}));
  const failures: [string, () => ProposerOptions][] = [
    [
      "SN-F1 모델 호출이 오류로 끝남",
      () => ({
        executor: vi.fn(async (): Promise<AttemptOutput> => {
          throw new Error("provider down");
        }),
      }),
    ],
    ["SN-F2 시간 초과", () => ({ executor: never(), timeoutMs: 10 })],
    [
      "SN-F3 중단",
      () => {
        const controller = new AbortController();
        controller.abort();
        return { executor: never(), signal: controller.signal };
      },
    ],
    [
      "SN-F4 출력 한도에서 잘림",
      () => ({
        executor: vi.fn(
          async (): Promise<AttemptOutput> => ({
            assistantText: JSON.stringify({ ops: [{ kind: "archive", path: "docs/old.md", reason: "오래됨" }] }),
            cutOff: "output-limit",
          }),
        ),
      }),
    ],
  ];

  beforeEach(() => {
    writeAged(home, "docs/old.md", "OLD", OLD);
  });

  it.each(failures)("WM-04 %s — held 이동만 저장되고 회차는 failed, 알림·점검 시각 없음, 집은 그대로", async (_label, options) => {
    const before = snapshotTree(home);
    const proposer = makeProposer(() => "", options());
    expect(await proposer.review()).toBe("failed");
    const ops = store.readProposal(ID)!.ops;
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ kind: "move", from: HELD, to: "STRUCTURE.md-1", reason: ko.heldMoveReason });
    expect(proposer.notices).toEqual([]);
    expect(store.readState(ID)?.lastReviewedAt).toBeUndefined();
    expect(warned("project.structure_review.llm_failed")).toHaveLength(1);
    expect(events("project.structure_review.held_kept")).toEqual([
      ["project.structure_review.held_kept", { projectId: ID, ops: 1 }],
    ]);
    expect(events("project.structure_review.proposed")).toHaveLength(0);
    expect(snapshotTree(home)).toEqual(before);
  });

  it("SN-F5 지난 제안은 지워지고 이번 held 이동 하나만 남는다", async () => {
    propose([{ kind: "archive", path: "docs/old.md", reason: "지난 주" }]);
    expect(store.readProposal(ID)!.ops).toHaveLength(2);
    expect(await makeProposer(() => "", failures[0]![1]()).review()).toBe("failed");
    const proposal = store.readProposal(ID)!;
    expect(proposal.ops.map((op) => op.kind)).toEqual(["move"]);
    expect(proposal.createdAt).toBe(NOW.toISOString());
    expect(proposal.shownAt).toBeUndefined();
  });

  it("SN-F6 held 이름이 없는 집의 실패 회차는 지금처럼 아무것도 저장하지 않는다", async () => {
    heldNames.clear();
    fs.rmSync(abs(HELD), { recursive: true });
    const proposer = makeProposer(() => "", failures[0]![1]());
    expect(await proposer.review()).toBe("failed");
    expect(store.readProposal(ID)).toBeUndefined();
    expect(events("project.structure_review.held_kept")).toHaveLength(0);
    expect(proposer.notices).toEqual([]);
  });

  it("SN-F7 실패 뒤 재시도가 성공하면 held 이동은 한 번만, 알림도 한 번이다", async () => {
    expect(await makeProposer(() => "", failures[0]![1]()).review()).toBe("failed");
    const retry = makeProposer(() =>
      JSON.stringify({ ops: [{ kind: "archive", path: "docs/old.md", reason: "오래됨" }] }),
    );
    expect(await retry.review()).toBe("proposed");
    expect(store.readProposal(ID)!.ops.map((op) => op.kind)).toEqual(["move", "archive"]);
    expect(retry.notices).toEqual([2]);
    expect(store.readState(ID)?.lastReviewedAt).toBe(NOW.toISOString());
    expect(events("project.structure_review.proposed")).toHaveLength(1);
  });

  it("SN-F8 held 이름의 항목이 집에 없으면 실패 회차는 아무것도 저장하지 않는다", async () => {
    fs.rmSync(abs(HELD), { recursive: true });
    expect(await makeProposer(() => "", failures[0]![1]()).review()).toBe("failed");
    expect(store.readProposal(ID)).toBeUndefined();
    expect(events("project.structure_review.held_kept")).toHaveLength(0);
  });
});
