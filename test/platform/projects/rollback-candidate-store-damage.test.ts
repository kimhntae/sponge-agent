/**
 * T-1318 — 되돌리기 후보 파일이 깨지거나 못 읽히면 소유자 알림용으로 보고한다.
 * 손상은 파일을 옮긴 그 한 번(쓰기에서), 읽기 불가는 만날 때마다(거르기는 받는 쪽). 동작(빈 목록·쓰기 거부)은 그대로다.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RollbackCandidate } from "../../../src/contracts/projects/rollback-candidate.js";
import type { UserStoreProblem } from "../../../src/contracts/projects/user-store-problem.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { RollbackCandidateStore } from "../../../src/platform/projects/rollback-candidate-store.js";

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

let root: string;
let logger: InMemoryStructuredLogger;
let problems: UserStoreProblem[];
let store: RollbackCandidateStore;

const candFile = (id: string): string => path.join(root, "state", id, "rollback-candidates.json");
const cand = (file: string): RollbackCandidate => ({
  file,
  preImage: "pre",
  afterImage: "after",
  sources: [{ runId: "r1", toolName: "bash", signatureIds: ["sig-ignore-previous"], at: 1 }],
  signatureIds: ["sig-ignore-previous"],
  addedLines: ["x"],
  firstAt: 1,
  lastAt: 1,
});
const VALID = JSON.stringify({ version: 1, items: [] });

function makeStore(onProblem?: (p: UserStoreProblem) => void): RollbackCandidateStore {
  return new RollbackCandidateStore({
    projectDir: (id) => path.join(root, id),
    candidatesFile: candFile,
    logger,
    now: () => 1234,
    ...(onProblem ? { onProblem } : {}),
  });
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "sponge-rollback-damage-"));
  mkdirSync(path.join(root, "p1"));
  mkdirSync(path.dirname(candFile("p1")), { recursive: true });
  logger = new InMemoryStructuredLogger();
  problems = [];
  store = makeStore((p) => problems.push(p));
});
afterEach(() => {
  if (existsSync(candFile("p1"))) chmodSync(candFile("p1"), 0o600);
  rmSync(root, { recursive: true, force: true });
});

describe("RollbackCandidateStore 손상 보고 (T-1318)", () => {
  it("USD-RC-1 깨진 파일을 읽기만 하면 보고하지 않고 파일도 그대로다", () => {
    writeFileSync(candFile("p1"), "{not json");
    expect(store.list("p1")).toEqual([]);
    expect(problems).toEqual([]);
    expect(readFileSync(candFile("p1"), "utf-8")).toBe("{not json");
  });

  it("USD-RC-2 깨진 파일 뒤 저장하면 옮긴 경로로 corrupt 1회, 저장은 성공", () => {
    writeFileSync(candFile("p1"), "{not json");
    expect(store.save("p1", [cand("a.md")])).toBe(true);
    expect(problems).toEqual([
      { store: "rollbackCandidates", kind: "corrupt", projectId: "p1", path: `${candFile("p1")}.corrupt-1234` },
    ]);
    expect(readFileSync(problems[0]!.path, "utf-8")).toBe("{not json");
    expect(logger.snapshot().filter((e) => e.event === "rollback_candidates.quarantined")).toHaveLength(1);
  });

  it("USD-RC-3 옮긴 뒤의 저장은 다시 보고하지 않는다", () => {
    writeFileSync(candFile("p1"), "{not json");
    store.save("p1", [cand("a.md")]);
    expect(store.save("p1", [cand("b.md")])).toBe(true);
    expect(problems).toHaveLength(1);
  });

  it.skipIf(isRoot)("USD-RC-4 읽을 수 없는 파일 list → 빈 목록, 원래 경로로 unreadable, 옮기지 않는다", () => {
    writeFileSync(candFile("p1"), VALID);
    chmodSync(candFile("p1"), 0o000);
    expect(store.list("p1")).toEqual([]);
    expect(problems.length).toBeGreaterThanOrEqual(1);
    for (const p of problems) {
      expect(p).toEqual({ store: "rollbackCandidates", kind: "unreadable", projectId: "p1", path: candFile("p1") });
    }
    expect(readdirSync(path.dirname(candFile("p1")))).toEqual(["rollback-candidates.json"]);
  });

  it.skipIf(isRoot)("USD-RC-5 읽을 수 없는 파일 save → 거부, 내용 그대로, unreadable 보고", () => {
    writeFileSync(candFile("p1"), VALID);
    chmodSync(candFile("p1"), 0o000);
    expect(store.save("p1", [cand("a.md")])).toBe(false);
    expect(problems).toEqual([{ store: "rollbackCandidates", kind: "unreadable", projectId: "p1", path: candFile("p1") }]);
    chmodSync(candFile("p1"), 0o600);
    expect(readFileSync(candFile("p1"), "utf-8")).toBe(VALID);
  });

  it("USD-RC-6 파일이 없거나 정상이면 보고하지 않는다", () => {
    expect(store.list("p1")).toEqual([]);
    expect(store.save("p1", [cand("a.md")])).toBe(true);
    expect(store.list("p1")).toHaveLength(1);
    expect(store.save("p1", [])).toBe(true);
    expect(problems).toEqual([]);
  });

  it.skipIf(isRoot)("USD-RC-7 onProblem 없이도 손상·읽기 불가에서 던지지 않고 결과가 같다", () => {
    const quiet = makeStore();
    writeFileSync(candFile("p1"), "{not json");
    expect(quiet.list("p1")).toEqual([]);
    expect(quiet.save("p1", [cand("a.md")])).toBe(true);
    chmodSync(candFile("p1"), 0o000);
    expect(quiet.list("p1")).toEqual([]);
    expect(quiet.save("p1", [])).toBe(false);
  });
});
