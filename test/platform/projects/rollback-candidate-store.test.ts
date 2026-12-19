import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  parseRollbackCandidateFile,
  type RollbackCandidate,
} from "../../../src/contracts/projects/rollback-candidate.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { RollbackCandidateStore } from "../../../src/platform/projects/rollback-candidate-store.js";

let root: string;
let logger: InMemoryStructuredLogger;
let store: RollbackCandidateStore;

const candFile = (id: string): string => path.join(root, "state", id, "rollback-candidates.json");

const cand = (file: string, n = 1): RollbackCandidate => ({
  file,
  preImage: `pre${n}`,
  afterImage: `after${n}`,
  sources: [{ runId: "r1", toolName: "bash", signatureIds: ["sig-ignore-previous"], at: n }],
  signatureIds: ["sig-ignore-previous"],
  addedLines: ["x"],
  firstAt: n,
  lastAt: n,
});

const corruptLogs = () => logger.snapshot().filter((e) => e.event === "rollback_candidates.corrupt");

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "sponge-rollback-"));
  mkdirSync(path.join(root, "p1"));
  logger = new InMemoryStructuredLogger();
  store = new RollbackCandidateStore({
    projectDir: (id) => path.join(root, id),
    candidatesFile: candFile,
    logger,
  });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("RollbackCandidateStore — 더 새 빌드가 쓴 파일 (T-1542)", () => {
  const problems: unknown[] = [];
  const watched = () =>
    new RollbackCandidateStore({
      projectDir: (id) => path.join(root, id),
      candidatesFile: candFile,
      logger,
      onProblem: (problem) => problems.push(problem),
    });
  const seed = (value: unknown): string => {
    mkdirSync(path.dirname(candFile("p1")), { recursive: true });
    writeFileSync(candFile("p1"), JSON.stringify(value));
    return readFileSync(candFile("p1"), "utf-8");
  };
  const copies = (): string[] => readdirSync(path.dirname(candFile("p1"))).filter((f) => f.includes(".corrupt-"));

  beforeEach(() => {
    problems.length = 0;
  });

  it("T-1542 S-NEWER 더 높은 판은 빈 목록, 저장은 거부되고 원본·손상 알림 없음", () => {
    const before = seed({ version: 2, items: [cand("a.md")] });
    const s = watched();
    expect(s.list("p1")).toEqual([]);
    expect(s.save("p1", [cand("b.md")])).toBe(false);
    expect(readFileSync(candFile("p1"), "utf-8")).toBe(before);
    expect(copies()).toEqual([]);
    expect(problems).toEqual([]);
    expect(corruptLogs()).toHaveLength(0);
  });

  it("T-1542 S-NEWER-2 최상위 모르는 칸이면 아는 부분으로 읽고 저장은 거부한다", () => {
    const before = seed({ version: 1, items: [cand("a.md")], futureField: true });
    const s = watched();
    expect(s.list("p1")).toEqual([cand("a.md")]);
    expect(s.save("p1", [])).toBe(false);
    expect(readFileSync(candFile("p1"), "utf-8")).toBe(before);
    expect(copies()).toEqual([]);
    expect(problems).toEqual([]);
  });
});

describe("RollbackCandidateStore", () => {
  it("S1 깨진 JSON 은 빈 목록과 corrupt 로그 1건, 예외 없음", () => {
    mkdirSync(path.dirname(candFile("p1")), { recursive: true });
    writeFileSync(candFile("p1"), "{not json");
    expect(store.list("p1")).toEqual([]);
    expect(corruptLogs()).toHaveLength(1);
  });

  it("S2 스키마 불일치도 빈 목록과 corrupt 로그 1건", () => {
    mkdirSync(path.dirname(candFile("p1")), { recursive: true });
    // T-1542: a higher version is a newer build's file (S-NEWER), so the mismatch here is a wrong type.
    writeFileSync(candFile("p1"), JSON.stringify({ version: 1, items: "x" }));
    expect(store.list("p1")).toEqual([]);
    expect(corruptLogs()).toHaveLength(1);
  });

  it("S3 파일이 없으면 빈 목록이고 로그가 없다", () => {
    expect(store.list("p1")).toEqual([]);
    expect(corruptLogs()).toHaveLength(0);
  });

  it("S4 save 뒤 같은 폴더에 임시 파일이 남지 않는다", () => {
    expect(store.save("p1", [cand("memory.md")])).toBe(true);
    expect(readdirSync(path.dirname(candFile("p1")))).toEqual(["rollback-candidates.json"]);
  });

  it("S5 save 두 건을 Promise.all 로 보내도 유효한 파일이 남는다", async () => {
    await Promise.all([
      Promise.resolve().then(() => store.save("p1", [cand("memory.md", 1)])),
      Promise.resolve().then(() => store.save("p1", [cand("todo.md", 2)])),
    ]);
    const parsed = parseRollbackCandidateFile(JSON.parse(readFileSync(candFile("p1"), "utf-8")));
    expect(parsed).toBeDefined();
    expect(readdirSync(path.dirname(candFile("p1")))).toEqual(["rollback-candidates.json"]);
  });

  it("S6 save→list 왕복이 같은 값을 돌려준다", () => {
    const items = [cand("memory.md", 1), cand("todo.md", 2)];
    store.save("p1", items);
    expect(store.list("p1")).toEqual(items);
  });

  it("S7 remove 뒤 list 에서 그 파일이 빠진다", () => {
    store.save("p1", [cand("memory.md"), cand("todo.md")]);
    store.remove("p1", "memory.md");
    expect(store.list("p1").map((c) => c.file)).toEqual(["todo.md"]);
    store.remove("p1", "todo.md");
    expect(store.list("p1")).toEqual([]);
  });

  it("S8 프로젝트 폴더가 없으면 save 는 false 이고 아무것도 만들지 않는다", () => {
    expect(store.save("ghost", [cand("memory.md")])).toBe(false);
    expect(existsSync(path.join(root, "state", "ghost"))).toBe(false);
    expect(existsSync(path.join(root, "ghost"))).toBe(false);
  });
});

describe("RollbackCandidateStore — 손상 파일 쓰기 정책 (T-1229)", () => {
  const NOW = 1_700_000_000_000;
  const timedStore = (): RollbackCandidateStore =>
    new RollbackCandidateStore({ projectDir: (id) => path.join(root, id), candidatesFile: candFile, logger, now: () => NOW });

  it("SI-1 깨진 후보 파일에 쓰면 원본(덮어쓰기 전 원문)을 바이트 그대로 격리한 뒤 쓴다", () => {
    mkdirSync(path.dirname(candFile("p1")), { recursive: true });
    writeFileSync(candFile("p1"), "{not json");
    const s = timedStore();
    expect(s.list("p1")).toEqual([]);
    // A lookup alone does not move the file.
    expect(readFileSync(candFile("p1"), "utf-8")).toBe("{not json");
    expect(s.save("p1", [cand("a.md")])).toBe(true);
    expect(readFileSync(`${candFile("p1")}.corrupt-${NOW}`, "utf-8")).toBe("{not json");
    expect(s.list("p1")).toEqual([cand("a.md")]);
  });

  it.skipIf(process.getuid?.() === 0)("SI-2 읽을 수 없는 후보 파일에는 쓰지 않는다 — save false, 원본 그대로", () => {
    const s = timedStore();
    s.save("p1", [cand("a.md")]);
    const before = readFileSync(candFile("p1"), "utf-8");
    chmodSync(candFile("p1"), 0o000);
    try {
      expect(s.save("p1", [cand("b.md")])).toBe(false);
      expect(logger.snapshot().some((e) => e.event === "rollback_candidates.write_refused")).toBe(true);
    } finally {
      chmodSync(candFile("p1"), 0o600);
    }
    expect(readFileSync(candFile("p1"), "utf-8")).toBe(before);
    expect(readdirSync(path.dirname(candFile("p1"))).filter((n) => n.includes(".corrupt-"))).toEqual([]);
  });
});
