/**
 * 구조 점검의 상태 저장 (명세 WM-04, run 20261014_project-structure-review §5 I1~I5).
 *
 * 읽을 수 없는 파일은 예외가 아니라 "없음"이다 — 유지보수 작업이 깨진 파일 하나로 죽지 않는다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  StructureAppliedRecord,
  StructureProposal,
} from "../../../src/contracts/projects/structure-review.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { StructureReviewStore } from "../../../src/platform/projects/structure-review-store.js";
import { makeLogger, type MockLogger } from "../../helpers/logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

let root: string;
let logger: MockLogger;
let store: StructureReviewStore;
const layout = () => dataLayout(root).projectStructureReview("stocks");

const file = { kind: "file", size: 3, mtimeMs: 1000 } as const;
const PROPOSAL: StructureProposal = {
  version: 1,
  createdAt: "2026-10-19T04:00:00.000Z",
  ops: [
    { kind: "archive", path: "docs/old.md", reason: "오래됨", source: file, dependsOn: [] },
    { kind: "mkdir", path: "inbox", reason: "새 폴더", dependsOn: [] },
  ],
};
const RECORD: StructureAppliedRecord = {
  version: 1,
  appliedAt: "2026-10-19T09:00:00.000Z",
  finished: true,
  undone: false,
  ops: [{ number: 1, op: PROPOSAL.ops[0]!, status: "done", dest: "archive/2026-10-19/docs/old.md", moved: file }],
};

beforeEach(() => {
  root = makeTempDir("sponge-review-store-");
  logger = makeLogger();
  store = new StructureReviewStore({ layoutOf: (id) => dataLayout(root).projectStructureReview(id), logger });
});
afterEach(() => cleanupDir(root));

describe("StructureReviewStore", () => {
  it("I1 세 파일을 쓰고 읽으면 같고, 폴더가 없으면 만든다", () => {
    expect(fs.existsSync(layout().dir)).toBe(false);
    expect(store.readState("stocks")).toBeUndefined();
    expect(store.readProposal("stocks")).toBeUndefined();
    expect(store.readApplied("stocks")).toBeUndefined();
    expect(logger.warn).not.toHaveBeenCalled();

    expect(store.writeState("stocks", { version: 1, lastReviewedAt: "2026-10-19T04:00:00.000Z" })).toBe(true);
    expect(store.writeProposal("stocks", PROPOSAL)).toBe(true);
    expect(store.writeApplied("stocks", RECORD)).toBe(true);
    expect(store.readState("stocks")).toEqual({ version: 1, lastReviewedAt: "2026-10-19T04:00:00.000Z" });
    expect(store.readProposal("stocks")).toEqual(PROPOSAL);
    expect(store.readApplied("stocks")).toEqual(RECORD);
    expect(fs.readdirSync(layout().dir).sort()).toEqual(["last-applied.json", "proposal.json", "state.json"]);
  });

  it("I1 프로젝트마다 따로 둔다", () => {
    store.writeProposal("stocks", PROPOSAL);
    expect(store.readProposal("travel")).toBeUndefined();
  });

  it.each([
    ["깨진 JSON", "{ not json"],
    // T-1542: an unknown field alone is a newer build's file, so every file gets a real mismatch here.
    ["스키마 불일치", JSON.stringify({ version: 1, ops: "x", lastReviewedAt: 5 })],
    ["빈 파일", ""],
  ])("I2 %s 은 '없음'으로 읽히고 경고가 한 번 남으며 던지지 않는다", (_label, content) => {
    fs.mkdirSync(layout().dir, { recursive: true });
    for (const target of [layout().proposalFile, layout().appliedFile, layout().stateFile]) fs.writeFileSync(target, content);
    for (const read of [() => store.readProposal("stocks"), () => store.readApplied("stocks"), () => store.readState("stocks")]) {
      logger.warn.mockClear();
      expect(read()).toBeUndefined();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls[0]![0]).toBe("project.structure_review.state_unreadable");
    }
  });

  it("I2 파일 자리에 폴더가 있어도 '없음'이고 던지지 않는다", () => {
    fs.mkdirSync(layout().proposalFile, { recursive: true });
    expect(store.readProposal("stocks")).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("I3 쓰기가 도중에 실패하면 이전 파일 내용이 그대로다", () => {
    store.writeProposal("stocks", PROPOSAL);
    const before = fs.readFileSync(layout().proposalFile, "utf-8");
    const failing = new StructureReviewStore({
      layoutOf: (id) => dataLayout(root).projectStructureReview(id),
      logger,
      writeFile: (target, content) => {
        fs.writeFileSync(`${target}.tmp-test`, content.slice(0, 5));
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      },
    });
    expect(failing.writeProposal("stocks", { ...PROPOSAL, createdAt: "2026-10-26T04:00:00.000Z" })).toBe(false);
    expect(fs.readFileSync(layout().proposalFile, "utf-8")).toBe(before);
    expect(store.readProposal("stocks")).toEqual(PROPOSAL);
    expect(logger.warn.mock.calls.map((call) => call[0])).toContain("project.structure_review.state_write_failed");
  });

  it("I4 없는 제안을 지워도 던지지 않는다", () => {
    expect(store.deleteProposal("stocks")).toBe(true);
    store.writeProposal("stocks", PROPOSAL);
    expect(store.deleteProposal("stocks")).toBe(true);
    expect(store.readProposal("stocks")).toBeUndefined();
    expect(store.deleteProposal("stocks")).toBe(true);
  });

  it.each(["../x", "memory.md", "memory/2026-01-01.md", "skills/a/SKILL.md", "archive/2026-01-01/a.md", ".env", "/etc/passwd"])(
    "I5 손으로 고쳐 원본이 %s 인 제안·기록은 '없음'으로 읽힌다",
    (source) => {
      fs.mkdirSync(layout().dir, { recursive: true });
      const op = { ...PROPOSAL.ops[0]!, path: source };
      fs.writeFileSync(layout().proposalFile, JSON.stringify({ ...PROPOSAL, ops: [op] }));
      fs.writeFileSync(layout().appliedFile, JSON.stringify({ ...RECORD, ops: [{ ...RECORD.ops[0]!, op }] }));
      expect(store.readProposal("stocks")).toBeUndefined();
      expect(store.readApplied("stocks")).toBeUndefined();
      expect(logger.warn).toHaveBeenCalledTimes(2);
    },
  );

  it("I5 손으로 고쳐 목적지가 뼈대 아래인 이동도 '없음'으로 읽힌다", () => {
    fs.mkdirSync(layout().dir, { recursive: true });
    const op = { kind: "move", from: "docs/a.md", to: "memory/a.md", reason: "x", source: file, dependsOn: [] };
    fs.writeFileSync(layout().proposalFile, JSON.stringify({ ...PROPOSAL, ops: [op] }));
    expect(store.readProposal("stocks")).toBeUndefined();
  });

  it("상태 파일은 집 밖에 있다", () => {
    const home = dataLayout(root).projectHome("stocks");
    store.writeProposal("stocks", PROPOSAL);
    expect(path.relative(home, layout().proposalFile).startsWith("..")).toBe(true);
  });
});

describe("StructureReviewStore — 손상 파일 쓰기 정책 (T-1229)", () => {
  const NOW = 1_700_000_000_000;
  const timed = (): StructureReviewStore =>
    new StructureReviewStore({ layoutOf: (id) => dataLayout(root).projectStructureReview(id), logger, now: () => NOW });

  it("SI-1 깨진 last-applied.json 에 쓰면 원본을 바이트 그대로 격리한 뒤 쓴다 — 읽기만으로는 옮기지 않는다", () => {
    fs.mkdirSync(layout().dir, { recursive: true });
    fs.writeFileSync(layout().appliedFile, "{ not json");
    const s = timed();
    expect(s.readApplied("stocks")).toBeUndefined();
    expect(fs.readFileSync(layout().appliedFile, "utf-8")).toBe("{ not json");
    expect(s.writeApplied("stocks", RECORD)).toBe(true);
    expect(fs.readFileSync(`${layout().appliedFile}.corrupt-${NOW}`, "utf-8")).toBe("{ not json");
    expect(s.readApplied("stocks")).toEqual(RECORD);
  });

  it("SI-2 읽을 수 없는 자리(폴더)에는 쓰지 않는다 — false, 그대로", () => {
    fs.mkdirSync(layout().proposalFile, { recursive: true });
    expect(timed().writeProposal("stocks", PROPOSAL)).toBe(false);
    expect(fs.statSync(layout().proposalFile).isDirectory()).toBe(true);
  });
});
