import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProjectStore } from "../../../src/platform/projects/store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { PersonalLayerWriter } from "../../../src/platform/projects/personal-layer-writer.js";

let dataDir: string;
let store: ProjectStore;
let writer: PersonalLayerWriter;

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "sponge-personal-writer-"));
  store = new ProjectStore({ dataDir });
  writer = new PersonalLayerWriter(store);
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

// store.test.ts 에서 옮겨 온 세 건 — 기대값은 그대로, 쓰는 쪽만 writer 다.
describe("PersonalLayerWriter — store 에서 옮긴 쓰기", () => {
  const today = new Date(2026, 6, 6);

  it("append는 날짜 헤더와 함께 생성하고 이후엔 append-only", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    writer.appendDailyLog("stocks", today, "- 10:00 [cli] 대화: \"a\" → b");
    writer.appendDailyLog("stocks", today, "- 10:05 [cli] 대화: \"c\" → d");

    const raw = readFileSync(
      path.join(store.projectDir("stocks"), "memory", "logs", "2026-07-06.md"),
      "utf-8",
    );
    expect(raw.startsWith("# 2026-07-06\n\n")).toBe(true);
    expect(raw).toContain('"a" → b');
    expect(raw).toContain('"c" → d');
  });

  it("C4 writeDistillSummary 는 memory/distill/<날짜>-<시각>.md 에 쓰고 경로를 반환하며 일일 로그로 읽히지 않는다", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    const dest = writer.writeDistillSummary("stocks", new Date(2026, 9, 18, 9, 5, 7), "요약");
    expect(dest).toBe(path.join(store.projectDir("stocks"), "memory", "distill", "2026-10-18-090507.md"));
    expect(readFileSync(dest, "utf-8")).toBe("요약");
    expect(existsSync(path.join(store.projectDir("stocks"), "memory", "archive"))).toBe(false);
    expect(store.readUndistilledLogChunk("stocks", new Date(2026, 9, 20))).toBeUndefined();
  });

  it("rewriteProjectFile은 원자적으로 교체하고 tmp 잔존이 없다", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    writer.replaceFile("stocks", "memory.md", "새 내용", "distillation");
    expect(store.readProjectFile("stocks", "memory.md")).toBe("새 내용");
    const leftover = readFileSync(path.join(store.projectDir("stocks"), "memory.md"), "utf-8");
    expect(leftover).toBe("새 내용");
    expect(readdirSync(store.projectDir("stocks")).some((f) => f.includes(".tmp-"))).toBe(false);
  });
});

describe("PersonalLayerWriter — 관문의 폭", () => {
  it("C3 같은 날 두 번 쓰면 날짜 헤더는 한 번, 줄은 순서대로 쌓인다", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    const day = new Date(2026, 6, 6);
    writer.appendDailyLog("stocks", day, "FIRST");
    writer.appendDailyLog("stocks", day, "SECOND");
    const raw = readFileSync(path.join(store.projectDir("stocks"), "memory", "logs", "2026-07-06.md"), "utf-8");
    expect(raw).toBe("# 2026-07-06\n\nFIRST\nSECOND\n");
  });

  it("C5 memory/distill/ 이 없어도 폴더를 만들고 쓴다 — 이름은 시각에서만 나와 폴더 밖으로 못 나간다", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    const dir = store.projectDir("stocks");
    expect(existsSync(path.join(dir, "memory", "distill"))).toBe(false);
    const dest = writer.writeDistillSummary("stocks", new Date(2026, 0, 2, 3, 4, 5), "x");
    expect(dest).toBe(path.join(dir, "memory", "distill", "2026-01-02-030405.md"));
  });

  it("C5a·C5b 같은 이름이 있으면 덮어쓰지 않고 -2·-3 을 붙인다 — 앞 기록은 바이트 그대로", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    const at = new Date(2026, 9, 18, 9, 5, 7);
    const first = writer.writeDistillSummary("stocks", at, "첫째");
    const second = writer.writeDistillSummary("stocks", at, "둘째");
    const third = writer.writeDistillSummary("stocks", at, "셋째");
    const distill = path.join(store.projectDir("stocks"), "memory", "distill");
    expect([first, second, third]).toEqual([
      path.join(distill, "2026-10-18-090507.md"),
      path.join(distill, "2026-10-18-090507-2.md"),
      path.join(distill, "2026-10-18-090507-3.md"),
    ]);
    expect(readFileSync(first, "utf-8")).toBe("첫째");
    expect(readFileSync(second, "utf-8")).toBe("둘째");
    expect(readFileSync(third, "utf-8")).toBe("셋째");
  });

  it("C6 원자적으로 쓴다 — 임시 파일이 남지 않는다", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    writer.writeDistillSummary("stocks", new Date(2026, 9, 18, 9, 5, 7), "x");
    const distill = path.join(store.projectDir("stocks"), "memory", "distill");
    expect(readdirSync(distill)).toEqual(["2026-10-18-090507.md"]);
  });

  it("C6 쓰기가 실패하면 예외가 호출자로 올라가고 감사 로그는 남지 않는다", () => {
    const logger = new InMemoryStructuredLogger();
    const audited = new PersonalLayerWriter(store, logger);
    store.createProject({ name: "stocks", tone: "concise and natural." });
    // A plain file where the folder should be makes the write fail.
    writeFileSync(path.join(store.projectDir("stocks"), "memory", "distill"), "not a folder");
    expect(() => audited.writeDistillSummary("stocks", new Date(2026, 9, 18, 9, 5, 7), "x")).toThrow();
    expect(logger.snapshot().filter((e) => e.event === "project.personal_layer.replaced")).toHaveLength(0);
  });

  it("C5 todo.md 도 원자적으로 교체한다", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    writer.replaceFile("stocks", "todo.md", "# todo\n- 새 할 일\n", "distillation");
    expect(store.readProjectFile("stocks", "todo.md")).toBe("# todo\n- 새 할 일\n");
    expect(readdirSync(store.projectDir("stocks")).some((f) => f.includes(".tmp-"))).toBe(false);
  });

  it("PM-03 개인층 writer 는 관리 파일(PROJECT.md 등)을 쓰는 능력을 열지 않는다", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    const projectMd = path.join(store.projectDir("stocks"), "PROJECT.md");
    const before = readFileSync(projectMd);
    // 실행하지 않는다 — 타입이 막는지만 typecheck 가 본다.
    const neverRun = (): void => {
      // @ts-expect-error PROJECT.md 는 PersonalFileName 이 아니다
      writer.replaceFile("stocks", "PROJECT.md", "x", "distillation");
    };
    expect(typeof neverRun).toBe("function");
    for (const file of ["PROJECT.md", "STRUCTURE.md"]) {
      expect(() => writer.replaceFile("stocks", file as never, "승인 항목 주입", "distillation")).toThrow();
    }
    expect(readFileSync(projectMd).equals(before)).toBe(true);
  });
});

// T-073 — 교체 감사 로그: 쓰기 지점에서 누가·어느 프로젝트의 어느 파일을·몇 바이트로 바꿨는지 한 줄씩 남는다.
describe("PersonalLayerWriter — 교체 감사 로그", () => {
  const EVENT = "project.personal_layer.replaced";
  let logger: InMemoryStructuredLogger;
  let audited: PersonalLayerWriter;

  const replaced = () => logger.snapshot().filter((e) => e.event === EVENT);

  beforeEach(() => {
    logger = new InMemoryStructuredLogger();
    audited = new PersonalLayerWriter(store, logger);
    store.createProject({ name: "stocks", tone: "concise and natural." });
  });

  it("T1 성공 시 info 로그 한 줄 (프로젝트·파일·호출자·바이트)", () => {
    audited.replaceFile("stocks", "memory.md", "abc", "distillation");
    expect(replaced()).toHaveLength(1);
    expect(replaced()[0]).toMatchObject({ level: "info", projectId: "stocks", file: "memory.md", caller: "distillation", bytes: 3 });
  });

  it("T1b todo.md 도 같은 방식으로 남는다", () => {
    audited.replaceFile("stocks", "todo.md", "- a", "write-guard-restore");
    expect(replaced()).toHaveLength(1);
    expect(replaced()[0]).toMatchObject({ file: "todo.md", caller: "write-guard-restore" });
  });

  it("T-1741 M2 뼈대 확인이 되돌린 memory.md 도 호출자 이름과 함께 감사 기록 한 줄", () => {
    audited.replaceFile("stocks", "memory.md", "back", "skeleton-restore");
    expect(replaced()).toHaveLength(1);
    expect(replaced()[0]).toMatchObject({ file: "memory.md", caller: "skeleton-restore" });
  });

  it("T2 bytes 는 문자 수가 아니라 UTF-8 길이", () => {
    const content = "배당주ABC";
    audited.replaceFile("stocks", "memory.md", content, "distillation");
    expect(replaced()[0]!.bytes).toBe(Buffer.byteLength(content, "utf8"));
    expect(replaced()[0]!.bytes).not.toBe(content.length);
  });

  it("T3 본문은 로그에 남지 않고 필드는 계약 네 개뿐", () => {
    audited.replaceFile("stocks", "memory.md", "SECRET-TOKEN-xyz 본문", "distillation");
    expect(JSON.stringify(logger.snapshot())).not.toContain("SECRET-TOKEN-xyz");
    const { at: _at, level: _level, event: _event, ...fields } = replaced()[0]!;
    expect(Object.keys(fields).sort()).toEqual(["bytes", "caller", "file", "projectId"]);
  });

  it("T4 logger 없이 만들어도 쓰기는 같다", () => {
    expect(() => writer.replaceFile("stocks", "memory.md", "그대로", "distillation")).not.toThrow();
    expect(readFileSync(path.join(store.projectDir("stocks"), "memory.md"), "utf-8")).toBe("그대로");
  });

  it("T5 쓰기가 throw 하면 로그는 남지 않는다", () => {
    // memory.md 자리에 디렉토리가 있으면 원자적 교체(rename)가 실패한다.
    const target = path.join(store.projectDir("stocks"), "memory.md");
    rmSync(target, { force: true });
    mkdirSync(path.join(target, "blocker"), { recursive: true });
    expect(() => audited.replaceFile("stocks", "memory.md", "x", "distillation")).toThrow();
    expect(replaced()).toHaveLength(0);
  });

  it("T8 비개인 파일은 거부되고 로그도 없다", () => {
    expect(() => audited.replaceFile("stocks", "PROJECT.md" as never, "x", "distillation")).toThrow();
    expect(replaced()).toHaveLength(0);
  });

  it("T10 연속 교체는 교체마다 한 줄", () => {
    audited.replaceFile("stocks", "memory.md", "a", "distillation");
    audited.replaceFile("stocks", "memory.md", "가나다", "distillation");
    expect(replaced().map((e) => e.bytes)).toEqual([1, 9]);
  });

  it("C7 증류 기록 쓰기도 같은 이벤트로 남는다 — 파일은 memory/distill/<이름>, 호출자 distillation", () => {
    audited.writeDistillSummary("stocks", new Date(2026, 9, 18, 9, 5, 7), "변경 요약");
    expect(replaced()).toHaveLength(1);
    const { at: _at, level, event: _event, ...fields } = replaced()[0]!;
    expect(level).toBe("info");
    expect(fields).toEqual({
      projectId: "stocks",
      file: "memory/distill/2026-10-18-090507.md",
      caller: "distillation",
      bytes: Buffer.byteLength("변경 요약", "utf8"),
    });
  });

  it("C5c 이름이 겹쳐 접미가 붙으면 감사 이벤트도 실제로 쓴 파일을 가리킨다", () => {
    const at = new Date(2026, 9, 18, 9, 5, 7);
    audited.writeDistillSummary("stocks", at, "a");
    const dest = audited.writeDistillSummary("stocks", at, "b");
    expect(dest.endsWith("2026-10-18-090507-2.md")).toBe(true);
    expect(replaced().map((e) => e.file)).toEqual([
      "memory/distill/2026-10-18-090507.md",
      "memory/distill/2026-10-18-090507-2.md",
    ]);
  });

  it("일일 요약 쓰기도 같은 이벤트로 남는다 — 파일은 memory/summary/<date>.md, 호출자 daily-summary (일일 요약)", () => {
    audited.writeDailySummary("stocks", new Date(2026, 9, 17, 12, 0), "# 요약\n- a\n");
    expect(replaced()).toHaveLength(1);
    const { at: _at, level, event: _event, ...fields } = replaced()[0]!;
    expect(level).toBe("info");
    expect(fields).toEqual({
      projectId: "stocks",
      file: "memory/summary/2026-10-17.md",
      caller: "daily-summary",
      bytes: Buffer.byteLength("# 요약\n- a\n", "utf8"),
    });
  });
});
