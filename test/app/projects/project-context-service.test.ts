import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectContextService, countOpenTodoItems } from "../../../src/app/projects/project-context-service.js";
import { ProjectStore } from "../../../src/platform/projects/store.js";
import { PersonalLayerWriter } from "../../../src/platform/projects/personal-layer-writer.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { DEFAULT_BUDGETS } from "../../../src/contracts/projects/manifest.js";
import { createHash } from "node:crypto";
import { renderBasePrompt, type BasePromptTemplate } from "../../../src/core/projects/base-prompt.js";
import { basePromptFixture } from "../../helpers/base-prompt-fixture.js";
import { INJECTED_FILE_NAMES } from "../../../src/core/projects/file-contracts.js";
import { realBlockPrompts } from "../../helpers/prompt-templates.js";
import { DAILY_LOG_DIR, dailyLogFileName } from "../../../src/core/projects/daily-log.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { DAILY_SUMMARY_MAX_CHARS } from "../../../src/core/projects/daily-summary.js";
import { SkeletonNames } from "../../../src/app/projects/skeleton-names.js";
import { renderStructureMd } from "../../../src/core/projects/structure-doc.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";

let dataDir: string;
let store: ProjectStore;
let writer: PersonalLayerWriter;
let service: ProjectContextService;

const MEMORY_MARKER = "MEMORY_SECRET_배당주30";
const TODO_MARKER = "TODO_SECRET_리밸런싱";
// 정식 [note] 행(- HH:MM [note] …).
const DAILY_MARKER = "- 09:00 [note] DAILY_SECRET_어제로그";

function makeService(): ProjectContextService {
  return new ProjectContextService({
    blockPrompts: realBlockPrompts(),
    store,
    skillsPrompt: async () => undefined,
    logger: new InMemoryStructuredLogger(),
  });
}

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "sponge-ctx-"));
  store = new ProjectStore({ dataDir });
  writer = new PersonalLayerWriter(store);
  // 정상 상태의 프로젝트는 하는 일이 적혀 있다 — 비어 있으면 identity_empty 가 뜬다 (T-162).
  store.createProject({ name: "stocks", purpose: "배당주 포트폴리오 관리", tone: "concise and natural." });
  const dir = store.projectDir("stocks");
  writeFileSync(path.join(dir, "memory.md"), MEMORY_MARKER, "utf-8");
  writeFileSync(path.join(dir, "todo.md"), TODO_MARKER, "utf-8");
  writer.appendDailyLog("stocks", new Date(), DAILY_MARKER);
  service = makeService();
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe("ProjectContextService — CT-② 제3자 조립 격리 (D16)", () => {
  it("제3자 조립 결과(stable+variable 전체)에 개인층 문자열 미포함", async () => {
    const context = (await service.assembleWithParts({
      sessionKey: "project:stocks:tg:999",
      reach: "third-party",
    }))?.context;
    expect(context).toBeDefined();
    const all = `${context!.stable}\n${context!.variable ?? ""}`;
    expect(all).not.toContain(MEMORY_MARKER);
    expect(all).not.toContain(TODO_MARKER);
    expect(all).not.toContain(DAILY_MARKER);
    expect(context!.variable).toBeUndefined();
  });

  it("출력이 제3자에게 닿으면 개인층 read 호출 자체가 없다 (읽지도 않는다)", async () => {
    const readProjectFile = vi.spyOn(store, "readProjectFile");
    const readDailyLog = vi.spyOn(store, "readDailyLog");

    (await service.assembleWithParts({ sessionKey: "project:stocks:tg:999", reach: "third-party" }))?.context;

    const readFiles = readProjectFile.mock.calls.map((c) => c[1]);
    expect(readFiles).toContain("PROJECT.md");
    expect(readFiles).not.toContain("memory.md");
    expect(readFiles).not.toContain("todo.md");
    expect(readDailyLog).not.toHaveBeenCalled();
  });

  it("owner 조립은 §4.2 순서로 개인층 포함", async () => {
    const context = (await service.assembleWithParts({
      sessionKey: "project:stocks:cli:main",
      reach: "owner-only",
      trust: "live-owner",
    }))?.context;
    expect(context!.stable).toContain("stocks"); // PROJECT.md
    // memory.md는 증류 때만 바뀌므로 stable의 끝(PROJECT.md 뒤)에 놓인다
    expect(context!.stable).toContain(MEMORY_MARKER);
    expect(context!.stable.indexOf("<project>")).toBeLessThan(context!.stable.indexOf(MEMORY_MARKER));
    const v = context!.variable ?? "";
    expect(v).toContain(DAILY_MARKER);
    expect(v).toContain(TODO_MARKER);
    expect(v.indexOf(DAILY_MARKER)).toBeLessThan(v.indexOf(TODO_MARKER));
    // 자주 바뀌는 것은 stable(캐시 prefix)에 섞이지 않음, memory는 variable에 중복되지 않음
    expect(context!.stable).not.toContain(TODO_MARKER);
    expect(context!.stable).not.toContain(DAILY_MARKER);
    expect(v).not.toContain(MEMORY_MARKER);
  });

  it("PM-15 공유 경로(제3자·미지정)의 조립 파트에는 personal 키 자체가 없다", async () => {
    for (const reach of ["third-party", undefined] as const) {
      const parts = await service.assembleWithParts({
        sessionKey: "project:stocks:tg:999",
        ...(reach ? { reach } : {}),
      });
      expect(parts).toBeDefined();
      expect(parts).not.toHaveProperty("personal");
      expect(JSON.stringify(parts)).not.toContain(MEMORY_MARKER);
    }
  });

  it("미등록 프로젝트 경로도 personal이 없다", async () => {
    const parts = await service.assembleWithParts({
      sessionKey: "project:unregistered:cli:main",
      reach: "owner-only",
    });
    if (parts) expect(parts).not.toHaveProperty("personal");
  });

  it("owner 조립 파트는 personal.memoryMd로 memory.md 원문을 노출한다", async () => {
    const parts = await service.assembleWithParts({
      sessionKey: "project:stocks:cli:main",
      reach: "owner-only",
      trust: "live-owner",
    });
    expect(parts!.personal?.memoryMd).toBe(MEMORY_MARKER);
  });
});

describe("ProjectContextService — 로드 타임 린트 (Goal 6)", () => {
  it("예산 초과는 sponge 가 알릴 발견(healthFindings)으로 나오고 모델 줄에는 실리지 않는다 (T-1895)", async () => {
    writeFileSync(
      path.join(store.projectDir("stocks"), "memory.md"),
      "가".repeat(DEFAULT_BUDGETS.memoryMd + 1),
      "utf-8",
    );
    const result = await service.assembleWithParts({
      sessionKey: "project:stocks:cli:main",
      reach: "owner-only",
      trust: "live-owner",
    });
    expect(result!.healthFindings?.map((f) => `${f.kind}:${f.target}`)).toContain("budget_exceeded:memory.md");
    expect(result!.context.variable ?? "").not.toContain("<project_health>");
  });

  it("정리가 밀려도 정리 신호를 내지 않는다 — 밀림 판정은 시스템 작업 큐가 한다 (T-174 D1)", async () => {
    const now = new Date(2026, 6, 20, 10, 0);
    for (let d = 1; d <= 30; d += 1) writer.appendDailyLog("stocks", new Date(2026, 5, d), `- 09:00 [note] 로그 ${String(d)}`);
    const context = (await makeService().assembleWithParts({
      sessionKey: "project:stocks:cli:main",
      reach: "owner-only",
      trust: "live-owner",
      now,
    }))?.context;
    expect(context!.variable ?? "").not.toContain("await distillation");
    expect(context!.variable ?? "").not.toContain("project_distill");
  });

  it("C2 연속 실패한 시스템 작업이 있어도 모델 문맥에는 실패 신호가 없다 — 알림은 sponge 가 직접 보낸다 (T-179 D6)", async () => {
    const state = dataLayout(dataDir).projectState("stocks");
    mkdirSync(state.dir, { recursive: true });
    writeFileSync(
      state.systemJobsFile,
      JSON.stringify({ distill: { consecutiveFailures: 3, lastResult: { outcome: "failed", at: new Date().toISOString(), reason: "timeout" } } }),
      "utf-8",
    );
    const live = (await service.assembleWithParts({ sessionKey: "project:stocks:cli:main", reach: "owner-only", trust: "live-owner" }))?.context;
    const all = `${live!.stable}\n${live!.variable ?? ""}`;
    expect(all).not.toContain("times in a row");
    expect(all).not.toContain("background job");
    expect(live!.variable ?? "").not.toContain("<project_health>");
  });

  it("C1 [note] 없이 로그가 8일 넘게 쌓여도 정리 권유 신호를 내지 않는다 (T-179 D1)", async () => {
    store.createProject({ name: "quiet", purpose: "조용한 프로젝트", tone: "concise and natural." });
    const now = new Date();
    for (let d = 0; d <= 10; d += 1) {
      writer.appendDailyLog("quiet", new Date(now.getTime() - d * 24 * 60 * 60 * 1000), `- 09:00 [cli] chat: "로그 ${String(d)}" → 네`);
    }
    const context = (await makeService().assembleWithParts({
      sessionKey: "project:quiet:cli:main",
      reach: "owner-only",
      trust: "live-owner",
      now,
    }))?.context;
    expect(context!.variable ?? "").not.toContain("<project_health>");
    expect(context!.variable ?? "").not.toContain("without a [note] entry");
  });

  it("정상 상태면 <project_health> 없음", async () => {
    const context = (await service.assembleWithParts({
      sessionKey: "project:stocks:cli:main",
      reach: "owner-only",
      trust: "live-owner",
    }))?.context;
    expect(context!.variable ?? "").not.toContain("<project_health>");
  });
});

describe("ProjectContextService — 미등록 프로젝트", () => {
  it("매니페스트 없으면 프로젝트층 없이 조립 (개인층 절대 없음)", async () => {
    const context = (await service.assembleWithParts({
      sessionKey: "project:ghost:cli:main",
      reach: "owner-only",
      trust: "live-owner",
    }))?.context;
    // 스킬도 없고 런타임 프롬프트도 없으니 undefined
    expect(context).toBeUndefined();
  });
});

describe("ProjectContextService — CT-R5 조립 불변·캐시·단위 (WARN-03~05)", () => {
  const NOW = new Date(2026, 6, 12, 10, 0);

  it("조립 결과는 캐시 상태와 무관하게 결정적 — 재호출·새 인스턴스 모두 동일", async () => {
    const params = { sessionKey: "project:stocks:cli:main", reach: "owner-only" as const, trust: "live-owner" as const, now: NOW };
    const first = (await service.assembleWithParts(params))?.context;
    const second = (await service.assembleWithParts(params))?.context; // 캐시 적중 경로
    const freshService = makeService(); // 캐시 없는 새 인스턴스
    const third = (await freshService.assembleWithParts(params))?.context;

    expect(second!.stable).toBe(first!.stable);
    expect(second!.variable).toBe(first!.variable);
    expect(third!.stable).toBe(first!.stable);
    expect(third!.variable).toBe(first!.variable);
  });

  it("T-1428 일일 로그는 예산 경고를 내지 않는다 — 한글 큰 항목·예산을 넘는 파일·꽉 찬 주입 모두 (WARN-04)", async () => {
    // 3,500 chars 한글 ≈ 10,500 bytes: bytes 기준이면 8k 예산 초과 오탐, chars 기준이면 정상
    writer.appendDailyLog("stocks", NOW, `- 10:00 [note] ${"가".repeat(3_500)}`);
    const context = (await service.assembleWithParts({
      sessionKey: "project:stocks:cli:main",
      reach: "owner-only",
      trust: "live-owner",
      now: NOW,
    }))?.context;
    expect(context!.variable ?? "").not.toContain("daily log");

    // 파일이 예산을 넘어도 주입되는 꼬리(항목당 400자)가 예산 이하면 발화하지 않는다 (일일 요약 D5)
    writer.appendDailyLog("stocks", NOW, `- 11:00 [note] ${"나".repeat(9_000)}`);
    const key = { sessionKey: "project:stocks:cli:main", reach: "owner-only" as const, trust: "live-owner" as const, now: NOW };
    const fileOver = (await makeService().assembleWithParts(key))?.context;
    expect(fileOver!.variable ?? "").not.toContain("daily log");

    // T-1428: 일일 로그 예산은 없어졌다 — 어제 요약이 없을 때의 어제 꼬리(8항목)와 오늘 꼬리(12항목)를
    // 항목 상한(400자)까지 채워 주입 상한에 닿아도 발화하지 않는다. 실리는 양은 주입 상한이 정한다.
    const yesterday = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - 1, 10, 0);
    for (let i = 0; i < 8; i += 1) writer.appendDailyLog("stocks", yesterday, `- 09:${String(i).padStart(2, "0")} [note] ${"다".repeat(900)}`);
    for (let i = 0; i < 12; i += 1) writer.appendDailyLog("stocks", NOW, `- 11:${String(i).padStart(2, "0")} [note] ${"라".repeat(900)}`);
    const injectedOver = (await makeService().assembleWithParts(key))?.context;
    expect(injectedOver!.variable ?? "").not.toContain("daily log");
  });
});

/**
 * 코드 프로젝트 모드 폐지(2026-09-24 project-fs-boundary D-A5) — 구 매니페스트에 `repoPath`가
 * 남아 있어도 그 저장소의 CLAUDE.md는 컨텍스트에 들어가지 않는다.
 */
describe("ProjectContextService — repo 문서 미주입", () => {
  it("T-A49 구 project.json의 repoPath가 가리키는 CLAUDE.md는 stable에 없다", async () => {
    const repoDir = mkdtempSync(path.join(tmpdir(), "sponge-repo-"));
    writeFileSync(path.join(repoDir, "CLAUDE.md"), "REPO_RULES_MARKER", "utf-8");
    try {
      store.createProject({ name: "dev", tone: "concise and natural." });
      const manifestPath = store.manifestPath("dev");
      const legacy = { ...JSON.parse(readFileSync(manifestPath, "utf-8")), repoPath: repoDir };
      writeFileSync(manifestPath, JSON.stringify(legacy), "utf-8");

      const ctx = await service.assembleWithParts({
        sessionKey: "project:dev:cli:main",
        reach: "owner-only",
      });
      expect(ctx).toBeDefined();
      expect(ctx!.context.stable).not.toContain("REPO_RULES_MARKER");
      expect(ctx!.context.stable).not.toContain("repo_instructions");
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

describe("ProjectContextService — 출력 도달 축 (cron 격리 세션)", () => {
  const cronKey = "project:stocks:cron:abc";

  it("T5.1: reach 미지정은 개인층을 읽지 않는다 (fail-closed)", async () => {
    const context = (await service.assembleWithParts({ sessionKey: cronKey }))?.context;
    expect(context?.variable).toBeUndefined();
  });

  it("T5.2: 출력이 owner에게만 가도 입력이 지금의 소유자가 아니면 개인 기억은 조립되지 않는다 (PM-25)", async () => {
    const context = (await service.assembleWithParts({
      sessionKey: cronKey,
      reach: "owner-only",
      trust: "deferred-owner",
    }))?.context;
    const all = `${context?.stable ?? ""}\n${context?.variable ?? ""}`;
    expect(all).not.toContain(MEMORY_MARKER);
    expect(all).not.toContain(TODO_MARKER);
    expect(all).not.toContain(DAILY_MARKER);
  });

  it("T5.3: 출력이 제3자에게 닿으면 닫힌다", async () => {
    const context = (await service.assembleWithParts({
      sessionKey: cronKey,
      reach: "third-party",
    }))?.context;
    expect(context?.variable).toBeUndefined();
  });

  it("T5.4: owner 세션은 기존 동작 그대로", async () => {
    const context = (await service.assembleWithParts({
      sessionKey: "project:stocks:main",
      reach: "owner-only",
      trust: "live-owner",
    }))?.context;
    expect(context?.stable ?? "").toContain(MEMORY_MARKER);
  });
});

// 2026-09-28 — `/clear` 뒤에는 리셋 전에 기록된 일일 로그 엔트리를 주입하지 않는다(TC-CHAT-04).
describe("ProjectContextService — /clear 이후 일일 로그", () => {
  function serviceWithReset(resetAt: number | undefined): ProjectContextService {
    return new ProjectContextService({
      blockPrompts: realBlockPrompts(),
      store,
      skillsPrompt: async () => undefined,
      logger: new InMemoryStructuredLogger(),
      sessionResetAt: () => resetAt,
    });
  }
  const now = new Date(2026, 8, 28, 12, 0);
  const KEY = "project:stocks:cli:main";

  beforeEach(() => {
    writer.appendDailyLog("stocks", now, "- 09:47 [cli] 대화: \"BEFORE_CLEAR_망고\" → 네");
    writer.appendDailyLog("stocks", now, "- 10:05 [cli] 대화: \"AFTER_CLEAR_사과\" → 네");
  });

  it("리셋 전 엔트리는 빠지고 리셋 뒤 엔트리는 남는다", async () => {
    const svc = serviceWithReset(new Date(2026, 8, 28, 10, 0).getTime());
    const ctx = (await svc.assembleWithParts({ sessionKey: KEY, reach: "owner-only", trust: "live-owner", now }))?.context;
    expect(ctx!.variable).not.toContain("BEFORE_CLEAR_망고");
    expect(ctx!.variable).toContain("AFTER_CLEAR_사과");
  });

  it("리셋한 적 없는 세션은 예전처럼 전부 주입", async () => {
    const svc = serviceWithReset(undefined);
    const ctx = (await svc.assembleWithParts({ sessionKey: KEY, reach: "owner-only", trust: "live-owner", now }))?.context;
    expect(ctx!.variable).toContain("BEFORE_CLEAR_망고");
    expect(ctx!.variable).toContain("AFTER_CLEAR_사과");
  });
});


// T-1151: 이 대화의 채널 항목은 대화 기록에 이미 있어 일지 꼬리에서 뺀다.
describe("ProjectContextService — 이 대화 채널의 일지 항목 빼기 (T-1151)", () => {
  function serviceWithLabel(label: ((sessionKey: string) => string) | undefined): ProjectContextService {
    return new ProjectContextService({
      blockPrompts: realBlockPrompts(),
      store,
      skillsPrompt: async () => undefined,
      logger: new InMemoryStructuredLogger(),
      ...(label ? { sessionChannelLabel: label } : {}),
    });
  }
  const now = new Date(2026, 10, 9, 12, 0);
  const yesterday = new Date(2026, 10, 8, 12, 0);
  const KEY = "project:stocks:cli:main";

  beforeEach(() => {
    writer.appendDailyLog("stocks", yesterday, '- 20:00 [cli] chat: "Y_CLI_어제" → 네');
    writer.appendDailyLog("stocks", yesterday, '- 21:00 [telegram] chat: "Y_TG_어제" → 네');
    writer.appendDailyLog("stocks", now, '- 09:00 [cli] chat: "T_CLI_오늘" → 네');
    writer.appendDailyLog("stocks", now, '- 09:10 [telegram] chat: "T_TG_오늘" → 네');
    writer.appendDailyLog("stocks", now, "- 09:20 [note] T_NOTE_오늘");
  });

  it("PCS-DEDUP-1 라벨 주입이 없으면 지금처럼 전부 싣는다", async () => {
    const ctx = (await serviceWithLabel(undefined).assembleWithParts({ sessionKey: KEY, reach: "owner-only", trust: "live-owner", now }))?.context;
    for (const mark of ["T_CLI_오늘", "T_TG_오늘", "T_NOTE_오늘", "Y_CLI_어제", "Y_TG_어제"]) expect(ctx!.variable).toContain(mark);
  });

  it("PCS-DEDUP-2 오늘 꼬리와 어제 대체 꼬리 둘 다에서 이 채널 항목만 빠진다", async () => {
    const label = vi.fn((_sessionKey: string) => "cli");
    const ctx = (await serviceWithLabel(label).assembleWithParts({ sessionKey: KEY, reach: "owner-only", trust: "live-owner", now }))?.context;
    expect(label).toHaveBeenCalledWith(KEY);
    expect(ctx!.variable).not.toContain("T_CLI_오늘");
    expect(ctx!.variable).not.toContain("Y_CLI_어제");
    for (const mark of ["T_TG_오늘", "T_NOTE_오늘", "Y_TG_어제"]) expect(ctx!.variable).toContain(mark);
  });
});

describe("ProjectContextService — 스킬 프롬프트 출처 주입", () => {
  it("세션의 프로젝트 스킬 폴더로 출처를 부르고, 받은 프롬프트를 컨텍스트에 싣는다", async () => {
    const skillsPrompt = vi.fn(async () => "SKILLS_PROMPT_MARKER");
    const injected = new ProjectContextService({ blockPrompts: realBlockPrompts(), store, skillsPrompt, logger: new InMemoryStructuredLogger() });
    const context = (await injected.assembleWithParts({ sessionKey: "project:stocks:cli:main", reach: "owner-only" }))?.context;
    expect(skillsPrompt).toHaveBeenCalledWith(store.projectSkillsDir("stocks"));
    expect(`${context!.stable}\n${context!.variable ?? ""}`).toContain("SKILLS_PROMPT_MARKER");
  });
});

describe("ProjectContextService — STRUCTURE.md 주입과 어긋남 신호", () => {
  const OWNER_KEY = "project:stocks:cli:main";

  it("T-K6-1 출력이 소유자에게만 가는 세션에는 <project_structure>가 PROJECT.md 뒤·memory.md 앞에 들어간다", async () => {
    const context = (await service.assembleWithParts({ sessionKey: OWNER_KEY, reach: "owner-only", trust: "live-owner" }))?.context;
    const stable = context!.stable;
    expect(stable).toContain("<project_structure>");
    expect(stable.indexOf("</project>")).toBeLessThan(stable.indexOf("<project_structure>"));
    expect(stable.indexOf("</project_structure>")).toBeLessThan(stable.indexOf("<project_memory>"));
  });

  it("T-K6-2 PM-16 제3자 입력 세션에는 STRUCTURE.md의 내용도 구조 신호도 들어가지 않는다", async () => {
    mkdirSync(path.join(store.projectDir("stocks"), "비밀폴더"));
    writeFileSync(path.join(store.projectDir("stocks"), "STRUCTURE.md"), "## Project folders\n\n| 폴더 | 무엇 | 이름 |\n|---|---|---|\n| 표의폴더/ | | |\n\n## Shared folders\n");
    const context = (await service.assembleWithParts({ sessionKey: "project:stocks:tg:999", reach: "third-party" }))?.context;
    const all = `${context!.stable}\n${context!.variable ?? ""}`;
    for (const leaked of ["project_structure", "표의폴더", "비밀폴더"]) expect(all).not.toContain(leaked);
  });

  it("T-K5-2 표에 없는 폴더는 <project_health>에, 바로 아래 파일은 sponge 가 알릴 발견에 이름과 함께 나온다", async () => {
    mkdirSync(path.join(store.projectDir("stocks"), "임시"));
    writeFileSync(path.join(store.projectDir("stocks"), "report.md"), "x");
    const result = await service.assembleWithParts({ sessionKey: OWNER_KEY, reach: "owner-only", trust: "live-owner" });
    expect(result!.context.variable).toContain("임시/");
    // T-1895: the stray file is the user's to decide — told by sponge's notice, not the model's line.
    const topLevel = result!.healthFindings?.find((f) => f.kind === "top_level_file");
    expect(topLevel?.facts?.files).toBe("report.md");
  });

  it("T-K5-9 조립은 프로젝트 폴더를 고치지 않는다", async () => {
    const dir = store.projectDir("stocks");
    const snapshot = (): string =>
      readdirSync(dir, { recursive: true }).map(String).sort().map((f) => `${f}:${statSync(path.join(dir, f)).mtimeMs}`).join("|");
    const before = snapshot();
    (await service.assembleWithParts({ sessionKey: OWNER_KEY, reach: "owner-only" }))?.context;
    expect(snapshot()).toBe(before);
  });

  it("T-K2-7 STRUCTURE.md 편집이 되돌려졌다는 사실을 조립이 싣고 실었다고 알린다 — 지우는 것은 실행 경로 (T-1899)", async () => {
    const pending = new Set(["stocks"]);
    const svc = new ProjectContextService({
      blockPrompts: realBlockPrompts(),
      store,
      skillsPrompt: async () => undefined,
      logger: new InMemoryStructuredLogger(),
      structureRevertedPending: (projectId) => pending.has(projectId),
    });
    const first = await svc.assembleWithParts({ sessionKey: OWNER_KEY, reach: "owner-only", trust: "live-owner" });
    expect(first!.context.variable).toContain("was reverted");
    expect(first!.structureRevertedShown).toBe(true);
    // Assembly only asks: the `/context` breakdown assembles too, so it must not use the signal up.
    expect(pending.has("stocks")).toBe(true);
    const second = await svc.assembleWithParts({ sessionKey: OWNER_KEY, reach: "owner-only", trust: "live-owner" });
    expect(second!.context.variable).toContain("was reverted");
    expect(second!.structureRevertedShown).toBe(true);
  });

  /** T-090 — 예약 실행(개인 기억을 받지 않는 조립)은 한 번만 알리는 되돌림 신호를 가져가지 않는다. */
  describe("T-090 예약 실행과 되돌림 신호", () => {
    const withSignal = (pending: Set<string>): ProjectContextService =>
      new ProjectContextService({
        blockPrompts: realBlockPrompts(),
        store,
        skillsPrompt: async () => undefined,
        logger: new InMemoryStructuredLogger(),
        structureRevertedPending: (projectId) => pending.has(projectId),
      });

    it("PM-25 C2 예약 실행 조립에는 되돌림 알림이 없고 신호도 남는다", async () => {
      const pending = new Set(["stocks"]);
      const cron = await withSignal(pending).assembleWithParts({ sessionKey: OWNER_KEY, reach: "owner-only", trust: "deferred-owner" });
      expect(cron!.context.variable ?? "").not.toContain("was reverted");
      expect(cron!.structureRevertedShown).toBeUndefined();
      expect(pending.has("stocks")).toBe(true);
    });

    it("C3 예약 실행이 먼저 조립해도 다음 소유자 대화가 싣고 실었다고 알린다 (지우는 것은 실행 경로, T-1899)", async () => {
      const pending = new Set(["stocks"]);
      const svc = withSignal(pending);
      await svc.assembleWithParts({ sessionKey: OWNER_KEY, reach: "owner-only", trust: "deferred-owner" });
      const owner = await svc.assembleWithParts({ sessionKey: OWNER_KEY, reach: "owner-only", trust: "live-owner" });
      expect(owner!.context.variable).toContain("was reverted");
      expect(owner!.structureRevertedShown).toBe(true);
      expect(pending.has("stocks")).toBe(true);
    });

    it("C4 신호가 없으면 소유자 대화에도 알림이 없다", async () => {
      const owner = await withSignal(new Set()).assembleWithParts({ sessionKey: OWNER_KEY, reach: "owner-only", trust: "live-owner" });
      expect(owner!.context.variable ?? "").not.toContain("was reverted");
      expect(owner!.structureRevertedShown).toBeUndefined();
    });
  });

  it("T-K2-10 손으로 상한을 넘긴 STRUCTURE.md는 자르지 않고 그대로 넣고 신호로 알린다", async () => {
    const rows = Array.from({ length: 16 }, (_, i) => `| f${i}/ | | |`).join("\n");
    const over = `# 구조\n\n## Project folders\n\n| 폴더 | 무엇 | 이름 |\n|---|---|---|\n${rows}\n\n## Shared folders\n\n| 폴더 | 무엇 | 이름 |\n|---|---|---|\n`;
    writeFileSync(path.join(store.projectDir("stocks"), "STRUCTURE.md"), over);
    const result = await service.assembleWithParts({ sessionKey: OWNER_KEY, reach: "owner-only", trust: "live-owner" });
    expect(result!.context.stable).toContain("| f15/ | | |");
    // T-1895: told by sponge's notice (healthFindings), not the model's line.
    expect(result!.healthFindings?.map((f) => f.kind)).toContain("structure_over_cap");
    expect(readFileSync(path.join(store.projectDir("stocks"), "STRUCTURE.md"), "utf-8")).toBe(over);
  });

  /** T-1854 — a session without the owner present (a scheduled run, third-party input) gets no <project_health> at all. */
  describe("T-1854 소유자가 없는 세션에는 점검 신호를 통째로 주지 않는다", () => {
    const ASK = "Ask the user before moving them";
    const TELL = "tell the user and suggest tidying it";
    const prepare = (): void => {
      const rows = Array.from({ length: 16 }, (_, i) => `| f${i}/ | | |`).join("\n");
      const over = `# 구조\n\n## Project folders\n\n| 폴더 | 무엇 | 이름 |\n|---|---|---|\n${rows}\n\n## Shared folders\n\n| 폴더 | 무엇 | 이름 |\n|---|---|---|\n`;
      writeFileSync(path.join(store.projectDir("stocks"), "STRUCTURE.md"), over);
      writeFileSync(path.join(store.projectDir("stocks"), "memory.md.bak-1124"), "x");
      mkdirSync(path.join(store.projectDir("stocks"), "임시"));
    };
    const assemble = async (trust: "live-owner" | "deferred-owner" | "third-party", svc: ProjectContextService = service) =>
      svc.assembleWithParts({ sessionKey: OWNER_KEY, reach: "owner-only", trust });

    it("PM-25 C3 예약 실행 조립에는 <project_health> 가 없고 정리할 것의 이름도 없다", async () => {
      prepare();
      const variable = (await assemble("deferred-owner"))!.context.variable ?? "";
      expect(variable).not.toContain("<project_health>");
      expect(variable).not.toContain("임시/");
      expect(variable).not.toContain("memory.md.bak-1124");
      expect(variable).not.toContain("suggest it to the user");
    });

    it("C4 제3자 입력 세션도 예약 실행과 같다", async () => {
      prepare();
      const variable = (await assemble("third-party"))!.context.variable ?? "";
      expect(variable).not.toContain("<project_health>");
      expect(variable).not.toContain("임시/");
    });

    it("PM-25 C5 예약 실행은 되돌림 신호를 소비하지 않고 다음 소유자 대화에 한 번 간다", async () => {
      prepare();
      const pending = new Set(["stocks"]);
      const svc = new ProjectContextService({
        blockPrompts: realBlockPrompts(),
        store,
        skillsPrompt: async () => undefined,
        logger: new InMemoryStructuredLogger(),
        structureRevertedPending: (projectId) => pending.has(projectId),
      });
      const cron = (await assemble("deferred-owner", svc))!;
      expect(cron.context.variable ?? "").not.toContain("<project_health>");
      expect(cron.structureRevertedShown).toBeUndefined();
      expect(pending.has("stocks")).toBe(true);
      const owner = (await assemble("live-owner", svc))!;
      expect(owner.context.variable).toContain("was reverted");
      // T-1899: the owner's assembly reports it shown; the run path clears it (session-executor tests).
      expect(owner.structureRevertedShown).toBe(true);
    });

    it("C6 같은 집을 소유자 1:1 대화로 조립하면 점검이 그대로 있다 — 사용자 몫은 sponge 가 알릴 발견으로 (T-1895)", async () => {
      prepare();
      const result = (await assemble("live-owner"))!;
      const variable = result.context.variable ?? "";
      const health = /<project_health>.*?<\/project_health>/s.exec(variable)?.[0] ?? "";
      expect(health).toContain("임시/");
      expect(health).not.toContain(ASK);
      expect(health).not.toContain(TELL);
      const told = result.healthFindings ?? [];
      expect(told.map((f) => f.kind).sort()).toEqual(["structure_over_cap", "top_level_file"]);
      expect(told.find((f) => f.kind === "top_level_file")?.facts?.files).toBe("memory.md.bak-1124");
    });

    it("C7 예약 실행에도 STRUCTURE.md 본문은 실린다 — 점검만 없다", async () => {
      prepare();
      expect((await assemble("deferred-owner"))!.context.stable).toContain("| f15/ | | |");
    });

    it("PM-25 C8 점검 로그는 소유자 조립에서만 남는다", async () => {
      prepare();
      const logger = new InMemoryStructuredLogger();
      const svc = new ProjectContextService({ blockPrompts: realBlockPrompts(), store, skillsPrompt: async () => undefined, logger });
      await assemble("deferred-owner", svc);
      expect(logger.snapshot().filter((e) => e.event === "project.context.lint")).toHaveLength(0);
      await assemble("live-owner", svc);
      expect(logger.snapshot().filter((e) => e.event === "project.context.lint")).toHaveLength(1);
      expect(logger.snapshot().filter((e) => e.event === "project.context.assembled")).toHaveLength(2);
    });

    it("C9 예약 실행 조립 파트에 점검 몫이 없다", async () => {
      prepare();
      expect((await assemble("deferred-owner"))!.personal?.projectHealth).toBeUndefined();
    });

    it("C10 예약 실행 조립은 점검용 폴더 나열을 하지 않는다", async () => {
      const listTopLevel = vi.spyOn(store, "listTopLevel");
      await assemble("deferred-owner");
      expect(listTopLevel).not.toHaveBeenCalled();
      await assemble("live-owner");
      expect(listTopLevel).toHaveBeenCalled();
      listTopLevel.mockRestore();
    });
  });
});

describe("ProjectContextService — 기본 지시문 (stable 맨 앞)", () => {
  const withBasePrompt = (template: BasePromptTemplate = basePromptFixture()): ProjectContextService =>
    new ProjectContextService({
      blockPrompts: realBlockPrompts(),
      store,
      skillsPrompt: async () => "SKILLS_PROMPT",
      basePrompt: template,
      logger: new InMemoryStructuredLogger(),
    });

  /** 프로젝트 폴더의 모든 파일 — 상대 경로와 내용 해시. */
  const snapshot = (dir: string): Record<string, string> => {
    const out: Record<string, string> = {};
    const walk = (current: string): void => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) walk(full);
        else out[path.relative(dir, full)] = createHash("sha256").update(readFileSync(full)).digest("hex");
      }
    };
    walk(dir);
    return out;
  };

  it("E1 등록된 프로젝트의 소유자 세션 — 이름·폴더 경로로 렌더한 값이 stable의 맨 앞이다", async () => {
    const parts = await withBasePrompt().assembleWithParts({ sessionKey: "project:stocks:cli:main", reach: "owner-only" });
    const expected = renderBasePrompt(basePromptFixture(), {
      project: { name: "stocks", dir: store.projectDir("stocks") },
      reach: "owner-only",
      // 공용 구역 구획 — 다른 프로젝트가 내놓은 것이 없으므로 블록 없이 문장만 들어간다.
      shared: { dir: path.join(dataDir, "shared"), projectDir: path.join(dataDir, "shared", "stocks") },
    });
    expect(parts!.stable.runtimePrompt).toBe(expected);
    expect(parts!.context.stable.startsWith(expected)).toBe(true);
    expect(parts!.context.variable ?? "").not.toContain("FIXTURE_IDENTITY");
  });

  it("E2 제3자에게 닿는 세션에는 프로젝트 폴더 경로가 stable 어디에도 없다", async () => {
    const parts = await withBasePrompt().assembleWithParts({ sessionKey: "project:stocks:tg:999", reach: "third-party" });
    expect(parts!.stable.runtimePrompt).toContain("프로젝트: stocks");
    expect(parts!.stable.runtimePrompt).not.toContain(store.projectDir("stocks"));
    expect(parts!.context.stable).not.toContain(store.projectDir("stocks"));
    expect(parts!.context.stable).not.toContain("<sponge_workspace>");
  });

  it("E3 등록되지 않은 프로젝트 — 프로젝트 줄과 작업 공간 문단이 없다", async () => {
    const parts = await withBasePrompt().assembleWithParts({ sessionKey: "project:unregistered:cli:main", reach: "owner-only" });
    expect(parts!.stable.runtimePrompt).toBe(renderBasePrompt(basePromptFixture(), { reach: "owner-only" }));
    expect(parts!.context.stable).not.toContain("프로젝트:");
    expect(parts!.context.stable).not.toContain("<sponge_workspace>");
  });

  it("E4 기본 지시문을 주입하지 않으면 그 자리가 비고 나머지 조립은 같다", async () => {
    const params = { sessionKey: "project:stocks:cli:main", reach: "owner-only" as const };
    const without = await new ProjectContextService({
      blockPrompts: realBlockPrompts(),
      store,
      skillsPrompt: async () => "SKILLS_PROMPT",
      logger: new InMemoryStructuredLogger(),
    }).assembleWithParts(params);
    const withIt = await withBasePrompt().assembleWithParts(params);
    expect(without!.stable.runtimePrompt).toBeUndefined();
    expect(without!.context.stable.startsWith("SKILLS_PROMPT")).toBe(true);
    expect(withIt!.context.stable).toBe(`${withIt!.stable.runtimePrompt!}\n\n${without!.context.stable}`);
    expect(withIt!.context.variable).toBe(without!.context.variable);
  });

  it("WM-01 sponge의 공통 지시가 바뀌면 기존 프로젝트의 조립 결과가 새 지시를 담고, 프로젝트 폴더의 파일은 하나도 바뀌지 않는다", async () => {
    const dir = store.projectDir("stocks");
    const params = { sessionKey: "project:stocks:cli:main", reach: "owner-only" as const };
    const before = snapshot(dir);
    const a = (await withBasePrompt().assembleWithParts(params))?.context;
    const b = (await withBasePrompt(basePromptFixture("NEW_COMMON_INSTRUCTION")).assembleWithParts(params))?.context;
    expect(a!.stable).not.toContain("NEW_COMMON_INSTRUCTION");
    expect(b!.stable).toContain("NEW_COMMON_INSTRUCTION");
    expect(Object.keys(before).length).toBeGreaterThan(3);
    expect(snapshot(dir)).toEqual(before);
  });

  it("WM-01 한 서비스가 프로젝트마다 자기 이름·자기 경로로 지시문을 만든다", async () => {
    store.createProject({ name: "news", tone: "concise and natural." });
    const one = withBasePrompt();
    const stocks = await one.assembleWithParts({ sessionKey: "project:stocks:cli:main", reach: "owner-only" });
    const news = await one.assembleWithParts({ sessionKey: "project:news:cli:main", reach: "owner-only" });
    expect(stocks!.stable.runtimePrompt).toContain("프로젝트: stocks");
    expect(stocks!.stable.runtimePrompt).toContain(store.projectDir("stocks"));
    expect(stocks!.stable.runtimePrompt).not.toContain(store.projectDir("news"));
    expect(news!.stable.runtimePrompt).toContain("프로젝트: news");
    expect(news!.stable.runtimePrompt).toContain(store.projectDir("news"));
    expect(news!.stable.runtimePrompt).not.toContain(store.projectDir("stocks"));
  });

  it("B8 서비스의 조립은 등록·미등록·제3자·예약 어디에도 응답 언어 줄을 싣지 않는다 — 언어 줄은 세션 부분 끝에 붙는다 (T-1905)", async () => {
    const service = new ProjectContextService({
      blockPrompts: realBlockPrompts(),
      store,
      skillsPrompt: async () => "SKILLS_PROMPT",
      basePrompt: basePromptFixture(),
      logger: new InMemoryStructuredLogger(),
    });
    const sessions = [
      { sessionKey: "project:stocks:cli:main", reach: "owner-only" as const },
      { sessionKey: "project:unregistered:cli:main", reach: "owner-only" as const },
      { sessionKey: "project:stocks:tg:999", reach: "third-party" as const },
      { sessionKey: "project:stocks:cron:job-1", reach: "owner-only" as const },
    ];
    for (const session of sessions) {
      const parts = await service.assembleWithParts(session);
      expect(parts!.stable.runtimePrompt ?? "", session.sessionKey).not.toContain("FIXTURE_LANGUAGE");
      expect(`${parts!.context.stable}\n${parts!.context.variable ?? ""}`, session.sessionKey).not.toContain("FIXTURE_LANGUAGE");
    }
  });

  it("E7 같은 프로젝트·같은 reach면 세션 키(채널)가 달라도 기본 지시문이 같다 (캐시)", async () => {
    const one = withBasePrompt();
    const cli = await one.assembleWithParts({ sessionKey: "project:stocks:cli:main", reach: "owner-only" });
    const telegram = await one.assembleWithParts({ sessionKey: "project:stocks:tg:999", reach: "owner-only" });
    expect(telegram!.stable.runtimePrompt).toBe(cli!.stable.runtimePrompt);
    expect(telegram!.context.stable).toBe(cli!.context.stable);
  });
});

/**
 * 가이드 목차 — 등록된 프로젝트의 소유자 세션에만 실린다. 케이스 번호는 run `20261011_guide-toc-read-path`의 합격선.
 * 목차를 주지 않은 서비스는 위 describe들이 그대로 지킨다(C4).
 */
describe("ProjectContextService — 가이드 목차 (sponge 사용법)", () => {
  const G = "/opt/sponge-install/docs";
  const TOC = [
    "<sponge_guide>",
    "  <usage>문서 목록</usage>",
    "  <doc>",
    "    <title>게이트웨이</title>",
    "    <description>켜고 끄기</description>",
    `    <location>${G}/03-gateway.md</location>`,
    "  </doc>",
    "</sponge_guide>",
  ].join("\n");
  const ABSENT = ["<sponge_guide>", G, "FIXTURE_GUIDE"];
  const make = (guideToc?: string): ProjectContextService =>
    new ProjectContextService({
      blockPrompts: realBlockPrompts(),
      store,
      skillsPrompt: async () => "SKILLS_PROMPT",
      basePrompt: basePromptFixture(),
      ...(guideToc !== undefined ? { guideToc } : {}),
      logger: new InMemoryStructuredLogger(),
    });
  const OWNER = { sessionKey: "project:stocks:cli:main", reach: "owner-only" } as const;
  const THIRD = { sessionKey: "project:stocks:tg:999", reach: "third-party" } as const;
  const UNREGISTERED = [
    { sessionKey: "project:unregistered:cli:main", reach: "owner-only" },
    { sessionKey: "project:unregistered:tg:999", reach: "third-party" },
  ] as const;
  /** 조립 결과 전체 — 문자열 둘과 조립 전 파트 전부. */
  const everything = (parts: Awaited<ReturnType<ProjectContextService["assembleWithParts"]>>): string =>
    JSON.stringify(parts);

  it("C1 등록된 프로젝트의 소유자 세션 — stable 맨 앞 파트에 목차가 있고 파트 이름은 늘지 않는다", async () => {
    const parts = await make(TOC).assembleWithParts(OWNER);
    const without = await make().assembleWithParts(OWNER);
    expect(parts!.stable.runtimePrompt).toContain(TOC);
    expect(parts!.stable.runtimePrompt).toContain("FIXTURE_GUIDE");
    expect(parts!.context.stable.startsWith(parts!.stable.runtimePrompt!)).toBe(true);
    expect(Object.keys(parts!.stable).sort()).toEqual(Object.keys(without!.stable).sort());
    expect(Object.keys(parts!.personal ?? {}).sort()).toEqual(Object.keys(without!.personal ?? {}).sort());
  });

  it("C2 같은 서비스의 제3자 세션 — 조립 결과 전체에 목차·가이드 경로·구획 본문이 없다", async () => {
    const parts = await make(TOC).assembleWithParts(THIRD);
    expect(parts).toBeDefined();
    for (const absent of ABSENT) expect(everything(parts), absent).not.toContain(absent);
  });

  it("C3 같은 서비스의 등록되지 않은 프로젝트 — 소유자·제3자 모두 없다", async () => {
    const one = make(TOC);
    for (const params of UNREGISTERED) {
      const parts = await one.assembleWithParts(params);
      expect(parts).toBeDefined();
      for (const absent of ABSENT) expect(everything(parts), `${params.sessionKey} ${absent}`).not.toContain(absent);
    }
  });

  it("C5 guideOffered() 는 같은 세션의 stable 에 사용법 구획이 실렸는지와 같다 — 등록·소유자·목차 있음만 참 (T-1901)", async () => {
    const cases = [
      { service: make(TOC), params: OWNER, offered: true },
      { service: make(TOC), params: THIRD, offered: false },
      ...UNREGISTERED.map((params) => ({ service: make(TOC), params, offered: false })),
      { service: make(), params: OWNER, offered: false },
    ];
    for (const { service, params, offered } of cases) {
      const parts = await service.assembleWithParts(params);
      expect(service.guideOffered(params), params.sessionKey).toBe(offered);
      expect(parts!.context.stable.includes("FIXTURE_GUIDE"), params.sessionKey).toBe(offered);
    }
  });

  it("C4 목차 없이 만든 서비스 — 네 경우 모두 없다", async () => {
    const one = make();
    for (const params of [OWNER, THIRD, ...UNREGISTERED]) {
      const parts = await one.assembleWithParts(params);
      expect(parts).toBeDefined();
      for (const absent of [...ABSENT, "## sponge 사용법"]) {
        expect(everything(parts), `${params.sessionKey} ${absent}`).not.toContain(absent);
      }
    }
  });

  it("C5 두 번 조립해도 stable이 글자까지 같다", async () => {
    const one = make(TOC);
    const now = new Date();
    const a = (await one.assembleWithParts({ ...OWNER, now }))?.context;
    const b = (await one.assembleWithParts({ ...OWNER, now }))?.context;
    expect(b!.stable).toBe(a!.stable);
    expect(a!.stable).toContain(TOC);
  });
});

/**
 * 공용 구역 — 구획과 `<shared_projects>` 블록의 주입(명세 PM-10·PM-18). 블록에는 공유 폴더가 **실제로 있는 다른**
 * 프로젝트만 실린다. 케이스 번호는 run `20261013_agent-harness-5-shared-zone`의 합격선이다.
 */
describe("ProjectContextService — 공용 구역 (PM-18)", () => {
  const make = (target: ProjectStore = store, logger = new InMemoryStructuredLogger()): ProjectContextService =>
    new ProjectContextService({
      blockPrompts: realBlockPrompts(),
      store: target,
      skillsPrompt: async () => "SKILLS_PROMPT",
      basePrompt: basePromptFixture(),
      logger,
    });
  const sharedOf = (name: string): string => path.join(dataDir, "shared", name);
  const share = (name: string): void => {
    mkdirSync(path.join(sharedOf(name), "summary"), { recursive: true });
    writeFileSync(path.join(sharedOf(name), "summary", "a.md"), `SHARED_CONTENT_${name}`, "utf-8");
  };
  const OWNER = { sessionKey: "project:stocks:cli:main", reach: "owner-only" } as const;
  const SCHEDULED = { sessionKey: "project:stocks:cron:job-1", reach: "owner-only" } as const;
  const THIRD = { sessionKey: "project:stocks:tg:999", reach: "third-party" } as const;
  const everything = (parts: Awaited<ReturnType<ProjectContextService["assembleWithParts"]>>): string =>
    JSON.stringify(parts);

  beforeEach(() => {
    store.createProject({ name: "news", tone: "concise and natural." });
    store.createProject({ name: "work", tone: "concise and natural." });
  });

  it("PM-18 PM-10 C-64 블록에는 공유 폴더가 있는 다른 프로젝트만 있다 — 자기 프로젝트도, 내놓은 것이 없는 프로젝트도 없다 (T-5)", async () => {
    share("stocks");
    share("news");
    const parts = await make().assembleWithParts(OWNER);
    const prompt = parts!.stable.runtimePrompt!;
    const block = prompt.slice(prompt.indexOf("<shared_projects>"), prompt.indexOf("</shared_projects>"));
    expect(block).toContain("<name>news</name>");
    expect(block).toContain(`<location>${sharedOf("news")}</location>`);
    expect(block).not.toContain("<name>stocks</name>");
    expect(block).not.toContain("work");
    // 구획의 문장은 자기 공유 폴더의 경로를 말한다
    expect(prompt).toContain(`공용 구역: ${path.join(dataDir, "shared")}`);
    expect(prompt).toContain(`이 프로젝트의 공유 폴더: ${sharedOf("stocks")}`);
    expect(prompt).not.toContain("{{");
  });

  it("PM-18 C-64 공유 폴더의 내용은 어디에도 주입되지 않는다 — 실리는 것은 이름과 위치뿐이다", async () => {
    share("news");
    const parts = await make().assembleWithParts(OWNER);
    expect(everything(parts)).not.toContain("SHARED_CONTENT_");
  });

  it("PM-18 C-64 다른 프로젝트가 첫 파일을 쓴 뒤의 다음 조립에서 블록에 나타난다 — 기동 때 한 번 읽고 끝이 아니다", async () => {
    const one = make();
    const before = await one.assembleWithParts(OWNER);
    expect(before!.stable.runtimePrompt).toContain("FIXTURE_SHARED");
    expect(before!.stable.runtimePrompt).not.toContain("<shared_projects");
    share("news");
    const after = await one.assembleWithParts(OWNER);
    expect(after!.stable.runtimePrompt).toContain("<name>news</name>");
    // 삭제되면 다음 조립에서 빠진다
    expect(store.deleteProject("news").ok).toBe(true);
    const gone = await one.assembleWithParts(OWNER);
    expect(gone!.stable.runtimePrompt).toBe(before!.stable.runtimePrompt);
  });

  it("PM-18 C-64 예약 실행(출력이 소유자에게만 닿는다)에도 같은 구획과 블록이 들어간다", async () => {
    share("news");
    const one = make();
    const scheduled = await one.assembleWithParts(SCHEDULED);
    const owner = await one.assembleWithParts(OWNER);
    expect(scheduled!.stable.runtimePrompt).toContain("<name>news</name>");
    expect(scheduled!.stable.runtimePrompt).toBe(owner!.stable.runtimePrompt);
  });

  it("C-64 /ctx-viz 파트 이름은 늘지 않는다 — 구획과 블록은 기존 runtimePrompt 파트 안이다", async () => {
    const one = make();
    const without = await one.assembleWithParts(OWNER);
    share("news");
    const withBlock = await one.assembleWithParts(OWNER);
    expect(Object.keys(withBlock!.stable).sort()).toEqual(Object.keys(without!.stable).sort());
    expect(Object.keys(withBlock!.personal ?? {}).sort()).toEqual(Object.keys(without!.personal ?? {}).sort());
    expect(withBlock!.context.stable.startsWith(withBlock!.stable.runtimePrompt!)).toBe(true);
  });

  it("C-64 같은 상태에서 두 번 조립하면 stable이 글자까지 같다 (캐시)", async () => {
    share("news");
    share("work");
    const one = make();
    const now = new Date();
    const a = (await one.assembleWithParts({ ...OWNER, now }))?.context;
    const b = (await one.assembleWithParts({ ...OWNER, now }))?.context;
    expect(b!.stable).toBe(a!.stable);
    expect(a!.stable.indexOf("<name>news</name>")).toBeLessThan(a!.stable.indexOf("<name>work</name>"));
  });

  it("PM-10 PM-18 C-65 제3자에게 닿는 세션 — 다른 프로젝트의 공유 폴더가 실제로 있어도 조립 결과 전체에 구획·블록·경로·이름이 없고, 목록을 읽지도 않는다 (R-15)", async () => {
    share("news");
    share("stocks");
    const listSharedProjects = vi.spyOn(store, "listSharedProjects");
    for (const params of [THIRD, { sessionKey: THIRD.sessionKey }]) {
      const parts = await make().assembleWithParts(params);
      expect(parts).toBeDefined();
      for (const absent of ["공용 구역", "FIXTURE_SHARED", "<shared_projects", path.join(dataDir, "shared"), "news"]) {
        expect(everything(parts), absent).not.toContain(absent);
      }
    }
    expect(listSharedProjects).not.toHaveBeenCalled();
  });

  it("C-63 등록되지 않은 프로젝트 — 구획도 블록도 없고 목록을 읽지 않는다", async () => {
    share("news");
    const listSharedProjects = vi.spyOn(store, "listSharedProjects");
    const parts = await make().assembleWithParts({ sessionKey: "project:unregistered:cli:main", reach: "owner-only" });
    for (const absent of ["FIXTURE_SHARED", "<shared_projects", "news"]) expect(everything(parts), absent).not.toContain(absent);
    expect(listSharedProjects).not.toHaveBeenCalled();
  });

  it("C-66 목록을 읽지 못해도 조립은 성공한다 — 구획은 있고 블록만 빠지며 경고 로그가 1건 남는다 (R-17)", async () => {
    share("news");
    const logger = new InMemoryStructuredLogger();
    vi.spyOn(store, "listSharedProjects").mockImplementation(() => {
      throw new Error("EACCES: shared zone unreadable");
    });
    const parts = await make(store, logger).assembleWithParts({ ...OWNER, trust: "live-owner" });
    expect(parts).toBeDefined();
    expect(parts!.stable.runtimePrompt).toContain("FIXTURE_SHARED");
    expect(parts!.stable.runtimePrompt).toContain(sharedOf("stocks"));
    expect(parts!.stable.runtimePrompt).not.toContain("<shared_projects");
    // 나머지 조립은 그대로다 — 개인층까지 왔다.
    expect(parts!.personal?.memoryMd).toBe(MEMORY_MARKER);
    const warned = logger.snapshot().filter((entry) => entry.event === "project.context.shared_projects_unreadable");
    expect(warned).toHaveLength(1);
    expect(warned[0]!.level).toBe("warn");
    expect(warned[0]).toMatchObject({ projectId: "stocks" });
  });

  it("C-85 예약 이름의 프로젝트(옛 레지스트리에 남은 skills)에는 구획이 없다 — 쓸 수 없는 폴더를 자기 것이라 말하지 않는다", async () => {
    // 예약이 생기기 전에 만들어진 프로젝트를 흉내 낸다 — 다른 이름으로 만들어 옮긴다.
    store.createProject({ name: "skillz", tone: "concise and natural." });
    const registry = store.loadRegistry();
    if (!registry.ok) throw new Error(registry.reason);
    renameSync(store.projectDir("skillz"), path.join(dataDir, "projects", "skills"));
    renameSync(path.join(dataDir, "state", "projects", "skillz"), path.join(dataDir, "state", "projects", "skills"));
    const manifestFile = store.manifestPath("skills");
    writeFileSync(manifestFile, readFileSync(manifestFile, "utf-8").replace('"skillz"', '"skills"'), "utf-8");
    delete registry.value.projects["skillz"];
    registry.value.projects["skills"] = { dir: path.join(dataDir, "projects", "skills") };
    store.saveRegistry(registry.value);
    share("news");

    const parts = await make().assembleWithParts({ sessionKey: "project:skills:cli:main", reach: "owner-only" });
    expect(parts!.stable.runtimePrompt).toContain("프로젝트: skills");
    expect(parts!.stable.runtimePrompt).not.toContain("FIXTURE_SHARED");
    expect(parts!.stable.runtimePrompt).not.toContain("<shared_projects");
    expect(parts!.stable.runtimePrompt).not.toContain("{{");
    expect(store.projectSharedDir("skills")).toBeUndefined();
  });

  // T-1422 — 항목마다 공유 폴더 바로 아래 폴더 이름 한 줄. 케이스 번호는 run `20261121_t1422-shared-folder-hint` §5.
  const projectEntry = (prompt: string, name: string): string => {
    const start = prompt.indexOf(`<name>${name}</name>`);
    return start < 0 ? "" : prompt.slice(start, prompt.indexOf("</project>", start));
  };

  it("PM-18 A-1 다른 프로젝트 공유 폴더 바로 아래 폴더 이름이 한 줄로, 지시 아님 문장 아래에 실린다 (T-1422)", async () => {
    share("news");
    mkdirSync(path.join(sharedOf("news"), "notes"), { recursive: true });
    const prompt = (await make().assembleWithParts(OWNER))!.stable.runtimePrompt!;
    expect(projectEntry(prompt, "news")).toContain("<folders>notes, summary</folders>");
    expect(prompt.indexOf("<folders>")).toBeGreaterThan(prompt.indexOf("<usage>"));
  });

  it("A-2 공유 폴더에 파일만 있으면 항목은 있고 폴더 줄은 없다", async () => {
    mkdirSync(sharedOf("news"), { recursive: true });
    writeFileSync(path.join(sharedOf("news"), "a.md"), "x", "utf-8");
    const prompt = (await make().assembleWithParts(OWNER))!.stable.runtimePrompt!;
    expect(projectEntry(prompt, "news")).toContain("<location>");
    expect(prompt).not.toContain("<folders");
  });

  it("A-3 한 프로젝트의 폴더를 못 읽으면 그 항목만 이름·위치로 남고 경고가 1건이다", async () => {
    share("news");
    share("work");
    const logger = new InMemoryStructuredLogger();
    const real = store.listSharedFolders.bind(store);
    vi.spyOn(store, "listSharedFolders").mockImplementation((name) => {
      if (name === "news") throw new Error("EACCES: news shared unreadable");
      return real(name);
    });
    const prompt = (await make(store, logger).assembleWithParts(OWNER))!.stable.runtimePrompt!;
    expect(projectEntry(prompt, "news")).toContain(`<location>${sharedOf("news")}</location>`);
    expect(projectEntry(prompt, "news")).not.toContain("<folders");
    expect(projectEntry(prompt, "work")).toContain("<folders>summary</folders>");
    const events = logger.snapshot().map((entry) => entry.event);
    const warned = logger.snapshot().filter((entry) => entry.event === "project.context.shared_folders_unreadable");
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({ level: "warn", projectId: "stocks", sharedProject: "news" });
    expect(events).not.toContain("project.context.shared_projects_unreadable");
  });

  it("PM-10 A-4 자기 공유 폴더는 읽지 않는다 — 자기 이름으로 부르지 않고 그 폴더 이름도 없다", async () => {
    share("news");
    share("stocks");
    mkdirSync(path.join(sharedOf("stocks"), "mine-only"), { recursive: true });
    const listSharedFolders = vi.spyOn(store, "listSharedFolders");
    const prompt = (await make().assembleWithParts(OWNER))!.stable.runtimePrompt!;
    expect(listSharedFolders.mock.calls.map(([name]) => name)).toEqual(["news"]);
    expect(prompt).not.toContain("mine-only");
  });

  it("A-5 A-8 같은 상태면 같은 바이트이고, 폴더를 만든 순서와 무관하며, 새 폴더는 다음 조립에 나타난다", async () => {
    const one = make();
    share("news");
    for (const name of ["b", "a"]) mkdirSync(path.join(sharedOf("news"), name));
    const first = (await one.assembleWithParts(OWNER))!.stable.runtimePrompt!;
    expect((await one.assembleWithParts(OWNER))!.stable.runtimePrompt).toBe(first);
    for (const name of ["a", "b"]) rmSync(path.join(sharedOf("news"), name), { recursive: true });
    for (const name of ["a", "b"]) mkdirSync(path.join(sharedOf("news"), name));
    expect((await one.assembleWithParts(OWNER))!.stable.runtimePrompt).toBe(first);
    mkdirSync(path.join(sharedOf("news"), "late"));
    expect(projectEntry((await one.assembleWithParts(OWNER))!.stable.runtimePrompt!, "news")).toContain("late");
  });

  it("PM-10 PM-18 A-6 제3자 세션·미등록 프로젝트에는 폴더 이름이 없고 폴더를 읽지도 않는다", async () => {
    share("news");
    mkdirSync(path.join(sharedOf("news"), "notes-folder"), { recursive: true });
    const listSharedFolders = vi.spyOn(store, "listSharedFolders");
    for (const params of [THIRD, { sessionKey: "project:unregistered:cli:main", reach: "owner-only" } as const]) {
      const parts = await make().assembleWithParts(params);
      for (const absent of ["notes-folder", "<folders"]) expect(everything(parts), absent).not.toContain(absent);
    }
    expect(listSharedFolders).not.toHaveBeenCalled();
  });

  it("PM-10 A-7 다른 프로젝트 집의 파일·공유 폴더의 파일 이름·하위 폴더는 실리지 않는다 — 바로 아래 폴더 이름만", async () => {
    share("news");
    writeFileSync(path.join(store.projectDir("news"), "STRUCTURE.md"), "HOME_MARKER_news", "utf-8");
    writeFileSync(path.join(sharedOf("news"), "TOPFILE_MARKER.md"), "x", "utf-8");
    mkdirSync(path.join(sharedOf("news"), "notes", "NESTED_MARKER"), { recursive: true });
    const parts = await make().assembleWithParts(OWNER);
    for (const absent of ["HOME_MARKER_", "TOPFILE_MARKER", "NESTED_MARKER"]) expect(everything(parts), absent).not.toContain(absent);
    expect(projectEntry(parts!.stable.runtimePrompt!, "news")).toContain("<folders>notes, summary</folders>");
  });
});

/**
 * 사용자 프로필 주입 (명세 PM-20, run 20261013_agent-harness-6-user-profile §5 UP-43~45·UP-47·UP-49).
 * 소유자에게만 닿는 세션(1:1·예약 실행)에서만 읽고, 매 조립마다 읽는다.
 */
describe("ProjectContextService — 사용자 프로필", () => {
  const MARK = "ZZ-PROFILE-MARK";
  const profileOf = (name: string): string => `# User\n\n- Name: ${name}\n- Language and tone:\n`;

  function withProfile(read: () => string | undefined): { service: ProjectContextService; logger: InMemoryStructuredLogger } {
    const logger = new InMemoryStructuredLogger();
    return {
      logger,
      service: new ProjectContextService({
        blockPrompts: realBlockPrompts(),
        store,
        skillsPrompt: async () => "<available_skills>SKILLS</available_skills>",
        logger,
        userProfile: { read },
      }),
    };
  }

  it("PM-20 UP-43 제3자에게 닿는 세션은 프로필을 읽지도 싣지도 않는다", async () => {
    const read = vi.fn(() => profileOf(MARK));
    const { service: profiled } = withProfile(read);
    for (const reach of ["third-party", undefined] as const) {
      const parts = await profiled.assembleWithParts({ sessionKey: "project:stocks:tg:group:-100", ...(reach ? { reach } : {}) });
      const all = `${parts!.context.stable}\n${parts!.context.variable ?? ""}`;
      expect(all).not.toContain(MARK);
      expect(all).not.toContain("user_profile");
      expect(parts!.personal).toBeUndefined();
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("UP-44 소유자 1:1 에는 프로필이 stable 에 실린다 — 스킬 뒤·<project> 앞", async () => {
    const { service: profiled } = withProfile(() => profileOf(MARK));
    const parts = await profiled.assembleWithParts({ sessionKey: "project:stocks:cli:main", reach: "owner-only", trust: "live-owner" });
    const stable = parts!.context.stable;
    expect(stable).toContain(`<user_profile>\n# User\n\n- Name: ${MARK}\n- Language and tone:\n</user_profile>`);
    expect(stable.indexOf("SKILLS")).toBeLessThan(stable.indexOf("<user_profile>"));
    expect(stable.indexOf("</user_profile>")).toBeLessThan(stable.indexOf("<project>"));
    expect(parts!.context.variable ?? "").not.toContain(MARK);
    expect(parts!.personal!.userProfile).toContain(MARK);
  });

  it("PM-25 UP-44b 예약 실행에는 프로필이 실리지 않고 읽지도 않는다 (2026-10-17 개정)", async () => {
    const read = vi.fn(() => profileOf(MARK));
    const { service: profiled } = withProfile(read);
    const parts = await profiled.assembleWithParts({
      sessionKey: "project:stocks:cron:job-1",
      reach: "owner-only",
      trust: "deferred-owner",
    });
    expect(read).not.toHaveBeenCalled();
    expect(`${parts!.context.stable}${parts!.context.variable ?? ""}`).not.toContain(MARK);
    expect(parts!.personal?.userProfile).toBeUndefined();
  });

  it("UP-44 매 조립마다 읽는다 — 파일을 바꾸면 다음 조립에 새 값이 실린다", async () => {
    let name = "첫째";
    const read = vi.fn(() => profileOf(name));
    const { service: profiled } = withProfile(read);
    const first = (await profiled.assembleWithParts({ sessionKey: "project:stocks:cli:main", reach: "owner-only", trust: "live-owner" }))?.context;
    name = "둘째";
    const second = (await profiled.assembleWithParts({ sessionKey: "project:stocks:cli:main", reach: "owner-only", trust: "live-owner" }))?.context;
    expect(first!.stable).toContain("- Name: 첫째");
    expect(second!.stable).toContain("- Name: 둘째");
    expect(second!.stable).not.toContain("첫째");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("UP-44 프로필 파일이 없거나 칸이 전부 비었으면 블록이 없다 — 저장소를 주입하지 않은 조립과 같다", async () => {
    const plain = (await service.assembleWithParts({ sessionKey: "project:stocks:cli:main", reach: "owner-only", trust: "live-owner" }))?.context;
    for (const content of [undefined, "", "# User\n\n- Name:\n- Timezone:\n"]) {
      const { service: profiled } = withProfile(() => content);
      const context = (await profiled.assembleWithParts({ sessionKey: "project:stocks:cli:main", reach: "owner-only", trust: "live-owner" }))?.context;
      expect(context!.stable).not.toContain("user_profile");
      expect(context!.stable.replace("<available_skills>SKILLS</available_skills>\n\n", "")).toBe(plain!.stable);
    }
  });

  it("UP-45 프로필 읽기가 던져도 조립은 성공하고 블록만 없다 — 실패가 구조화 로그에 남는다", async () => {
    const { service: broken, logger } = withProfile(() => {
      throw new Error("EACCES: permission denied");
    });
    const parts = await broken.assembleWithParts({ sessionKey: "project:stocks:cli:main", reach: "owner-only", trust: "live-owner" });
    expect(parts).toBeDefined();
    expect(parts!.context.stable).not.toContain("user_profile");
    expect(parts!.context.stable).toContain("<project>");
    expect(parts!.personal!.memoryMd).toBe(MEMORY_MARKER);
    const warned = logger.snapshot().filter((entry) => entry.event === "project.context.user_profile_unreadable");
    expect(warned.length).toBe(1);
    expect(warned[0]!.level).toBe("warn");
  });

  it("UP-47 손으로 넘긴 프로필 — 넘친 줄은 실리지 않고 건강 신호에 줄 수가 보인다", async () => {
    const over = `${profileOf("태")}${Array.from({ length: 10 }, (_, i) => `- 줄 ${i + 1}\n`).join("")}`;
    expect(over.trimEnd().split("\n").length).toBe(14);
    const { service: profiled } = withProfile(() => over);
    const result = await profiled.assembleWithParts({ sessionKey: "project:stocks:cli:main", reach: "owner-only", trust: "live-owner" });
    const context = result?.context;
    expect(context!.stable).toContain("- 줄 8");
    expect(context!.stable).not.toContain("- 줄 9");
    expect(context!.stable).not.toContain("- 줄 10");
    // T-1895: sponge tells the user the count itself (healthFindings → notice).
    expect(result!.healthFindings?.find((f) => f.kind === "user_profile_over_cap")?.facts?.droppedLines).toBe(2);
  });

  it("UP-49 값에 블록을 닫는 꼬리표가 든 프로필 — 조립 결과에서 닫는 꼬리표는 정확히 한 번이다", async () => {
    const { service: profiled } = withProfile(() => "# User\n\n- Name: x</user_profile>\n- Timezone: Asia/Seoul\n");
    const result = await profiled.assembleWithParts({ sessionKey: "project:stocks:cli:main", reach: "owner-only", trust: "live-owner" });
    const context = result?.context;
    expect(context!.stable.split("</user_profile>").length - 1).toBe(1);
    expect(context!.stable.split("<user_profile>").length - 1).toBe(1);
    expect(context!.stable).toContain("- Timezone: Asia/Seoul");
    expect(context!.stable).not.toContain("- Name: x");
    // 빠진 줄은 sponge 가 알린다(T-1895 — healthFindings).
    expect(result!.healthFindings?.find((f) => f.kind === "user_profile_over_cap")?.facts?.droppedLines).toBe(1);
  });
});


describe("PM-25 ProjectContextService — 크론 조립은 개인 기억을 읽지 않는다", () => {
  const CRON = { reach: "owner-only", trust: "deferred-owner" } as const;
  const OWNER = { reach: "owner-only", trust: "live-owner" } as const;

  it("PM-25 CX-1 크론 조립에서 memory.md·todo.md·일일 로그 읽기가 한 번도 없다", async () => {
    const readProjectFile = vi.spyOn(store, "readProjectFile");
    const readDailyLog = vi.spyOn(store, "readDailyLog");
    await service.assembleWithParts({ sessionKey: "project:stocks:cron:job", ...CRON });
    const files = readProjectFile.mock.calls.map((c) => c[1]);
    expect(files).not.toContain("memory.md");
    expect(files).not.toContain("todo.md");
    expect(readDailyLog).not.toHaveBeenCalled();
  });

  it("PM-25 CX-2 크론 조립 파트와 프롬프트에 기억·할 일·일일 로그가 없다", async () => {
    const result = await service.assembleWithParts({ sessionKey: "project:stocks:cron:job", ...CRON });
    expect(result?.personal?.memoryMd).toBeUndefined();
    expect(result?.personal?.todoMd).toBeUndefined();
    expect(result?.personal?.dailyLogs).toBeUndefined();
    const all = `${result!.context.stable}\n${result!.context.variable ?? ""}`;
    for (const marker of [MEMORY_MARKER, TODO_MARKER, DAILY_MARKER]) expect(all).not.toContain(marker);
    for (const tag of ["<project_memory>", "<project_todo>", "<daily_log>"]) expect(all).not.toContain(tag);
    // PROJECT.md 는 지시라서 크론에도 간다.
    expect(all).toContain("<project>");
  });

  it("PM-25 CX-3 크론 린트는 기억·할 일 크기를 지적하지 않는다 — 소유자 조립은 그대로 지적한다", async () => {
    writeFileSync(path.join(store.projectDir("stocks"), "memory.md"), "x".repeat(DEFAULT_BUDGETS.memoryMd + 500), "utf-8");
    const cron = await service.assembleWithParts({ sessionKey: "project:stocks:cron:job", ...CRON });
    const owner = await service.assembleWithParts({ sessionKey: "project:stocks:cli", ...OWNER });
    expect(cron?.personal?.projectHealth ?? "").not.toContain("memory.md");
    expect(cron?.healthFindings).toBeUndefined();
    // T-1895: the owner's assembly still points it out — as a finding sponge tells, not in the model's line.
    expect(owner?.healthFindings?.map((f) => f.target)).toContain("memory.md");
  });

  it("PM-25 CX-4 좌표가 없으면 개인층 파트가 없다", async () => {
    const result = await service.assembleWithParts({ sessionKey: "project:stocks:cron:job" });
    expect(result?.personal).toBeUndefined();
    const all = `${result!.context.stable}\n${result!.context.variable ?? ""}`;
    expect(all).not.toContain(MEMORY_MARKER);
    expect(all).not.toContain(TODO_MARKER);
  });

  it("PM-25 CX-5 소유자 대화는 memory.md·todo.md 원문을 그대로 받는다", async () => {
    const result = await service.assembleWithParts({ sessionKey: "project:stocks:cli", ...OWNER });
    expect(result?.personal?.memoryMd).toBe(MEMORY_MARKER);
    expect(result?.personal?.todoMd).toBe(TODO_MARKER);
  });

  it("PM-25 CX-6 크론 조립 로그에 withheld 가 남고 소유자 조립에는 없다", async () => {
    const logger = new InMemoryStructuredLogger();
    const svc = new ProjectContextService({ blockPrompts: realBlockPrompts(), store, skillsPrompt: async () => undefined, logger });
    await svc.assembleWithParts({ sessionKey: "project:stocks:cron:job", ...CRON });
    await svc.assembleWithParts({ sessionKey: "project:stocks:cli", ...OWNER });
    const assembled = logger.snapshot().filter((e) => e.event === "project.context.assembled");
    expect(assembled).toHaveLength(2);
    expect(assembled[0]?.withheld).toBe("personal-memory");
    expect(assembled[1]?.withheld).toBeUndefined();
  });

  it("PM-25 CX-7 크론은 사용자 프로필을 읽지 않는다 — 프롬프트에도 없다", async () => {
    const read = vi.fn(() => "프로필 본문 PROFILE_SECRET");
    const svc = new ProjectContextService({
      blockPrompts: realBlockPrompts(),
      store,
      skillsPrompt: async () => undefined,
      logger: new InMemoryStructuredLogger(),
      userProfile: { read },
    });
    const cron = await svc.assembleWithParts({ sessionKey: "project:stocks:cron:job", ...CRON });
    expect(read).not.toHaveBeenCalled();
    expect(`${cron!.context.stable}${cron!.context.variable ?? ""}`).not.toContain("PROFILE_SECRET");
    const owner = await svc.assembleWithParts({ sessionKey: "project:stocks:cli", ...OWNER });
    expect(`${owner!.context.stable}`).toContain("PROFILE_SECRET");
  });
});

describe("ProjectContextService — 집 파일 읽기는 주입 계약 안에서만 (PM-25·PM-15·PM-18, T-084 D2)", () => {
  const CRON = { reach: "owner-only", trust: "deferred-owner" } as const;
  const PROJECT_MARK = "PROJECT_MARK_지시";
  const STRUCTURE_MARK = "STRUCTURE_MARK_폴더";

  beforeEach(() => {
    const dir = store.projectDir("stocks");
    writeFileSync(path.join(dir, "PROJECT.md"), `# stocks\n\n${PROJECT_MARK}\n`, "utf-8");
    writeFileSync(path.join(dir, "STRUCTURE.md"), `## Project folders\n\n${STRUCTURE_MARK}\n\n## Shared folders\n`, "utf-8");
  });

  function cronService(read: () => string): ProjectContextService {
    return new ProjectContextService({
      blockPrompts: realBlockPrompts(),
      store,
      skillsPrompt: async () => undefined,
      logger: new InMemoryStructuredLogger(),
      userProfile: { read },
    });
  }

  it("PM-25 PM-18 CX-9 예약 실행 조립에는 지시 파일만 있고 기억·할 일·로그·프로필은 없다", async () => {
    const result = await cronService(() => "PROF_MARK").assembleWithParts({ sessionKey: "project:stocks:cron:job", ...CRON });
    const all = `${result!.context.stable}\n${result!.context.variable ?? ""}`;
    expect(all).toContain(PROJECT_MARK);
    expect(all).toContain(STRUCTURE_MARK);
    for (const marker of [MEMORY_MARKER, TODO_MARKER, DAILY_MARKER, "PROF_MARK"]) expect(all).not.toContain(marker);
  });

  it("PM-25 CX-10 세 세션 모두 집에서 읽는 이름은 INJECTED_FILE_NAMES 안이고, 예약 실행은 개인 이름을 읽지도 않는다", async () => {
    const injected: readonly string[] = INJECTED_FILE_NAMES;
    const read = vi.spyOn(store, "readProjectFile");
    const namesFor = async (params: Parameters<ProjectContextService["assembleWithParts"]>[0]): Promise<string[]> => {
      read.mockClear();
      await service.assembleWithParts(params);
      return read.mock.calls.map((call) => call[1]);
    };
    const owner = await namesFor({ sessionKey: "project:stocks:cli", reach: "owner-only", trust: "live-owner" });
    const cron = await namesFor({ sessionKey: "project:stocks:cron:job", ...CRON });
    const third = await namesFor({ sessionKey: "project:stocks:tg:999", reach: "third-party", trust: "third-party" });
    for (const name of [...owner, ...cron, ...third]) expect(injected, name).toContain(name);
    expect(owner).toEqual(expect.arrayContaining(["PROJECT.md", "STRUCTURE.md", "memory.md", "todo.md"]));
    expect(cron).not.toContain("memory.md");
    expect(cron).not.toContain("todo.md");
  });

  it("PM-15 CX-11 예약 실행은 기억 파일을 읽지도 못한다 — 조립 파트에 기억·할 일이 없다", async () => {
    const result = await service.assembleWithParts({ sessionKey: "project:stocks:cron:job", ...CRON });
    expect(result?.personal?.memoryMd).toBeUndefined();
    expect(result?.personal?.todoMd).toBeUndefined();
    expect(result?.personal?.structureMd).toContain(STRUCTURE_MARK);
  });
});

describe("ProjectContextService — 일일 요약 주입 (일일 요약 D3~D7)", () => {
  const TODAY = new Date(2026, 9, 18, 9, 0);
  const YESTERDAY = new Date(2026, 9, 17, 12, 0);
  const SUMMARY = "# 2026-10-17 — summary of memory/logs/2026-10-17.md\n\n- 삼성 스킬 — 대기 (00:39~00:52)\n";
  const owner = { sessionKey: "project:stocks:cli:main", reach: "owner-only" as const, trust: "live-owner" as const, now: TODAY };
  const entry = (day: string, i: number): string => `- 1${String(i % 10)}:${String(i).padStart(2, "0")} [cli] chat: "${day}-q${String(i)}" → a`;
  let requests: string[];
  let resetAt: number | undefined;

  function makeSummaryService(withRequester = true): ProjectContextService {
    return new ProjectContextService({
      blockPrompts: realBlockPrompts(),
      store,
      skillsPrompt: async () => undefined,
      logger: new InMemoryStructuredLogger(),
      sessionResetAt: () => resetAt,
      ...(withRequester
        ? { dailySummary: { prepare: (projectId: string) => void requests.push(projectId) } }
        : {}),
    });
  }

  beforeEach(() => {
    requests = [];
    resetAt = undefined;
    // 공통 준비가 실제 오늘 날짜로 쓴 로그를 지운다 — 남겨 두면 실제 날짜가 이 절의 고정 날짜(어제)와 겹치는 날 판정이 흔들린다.
    rmSync(path.join(store.projectDir("stocks"), ...DAILY_LOG_DIR, dailyLogFileName(new Date())), { force: true });
    for (let i = 0; i < 20; i += 1) writer.appendDailyLog("stocks", YESTERDAY, entry("Y", i));
  });

  it("C1 어제 요약이 있으면 stable 끝에 요약, 어제 원본은 없고 생성 요청도 없다", async () => {
    writer.writeDailySummary("stocks", YESTERDAY, SUMMARY);
    const ctx = (await makeSummaryService().assembleWithParts(owner))?.context;
    expect(ctx!.stable.endsWith("<daily_summary>\n" + SUMMARY.trim() + "\n</daily_summary>")).toBe(true);
    expect(ctx!.variable ?? "").not.toContain("Y-q");
    expect(ctx!.variable ?? "").not.toContain("<daily_summary>");
    expect(requests).toEqual([]);
  });

  it("C2 R-6c 어제 로그가 요약 상한 이상이고 요약이 없으면 준비를 요청하고, 이번 조립은 어제 마지막 8개 항목(각 400자 이하)으로 간다", async () => {
    writer.appendDailyLog("stocks", YESTERDAY, `- 23:59 [cli] chat: "${"가".repeat(900)}" → 네`);
    expect(store.readDailyLog("stocks", YESTERDAY)!.trim().length).toBeGreaterThanOrEqual(DAILY_SUMMARY_MAX_CHARS);
    const ctx = (await makeSummaryService().assembleWithParts(owner))?.context;
    expect(requests).toEqual(["stocks"]);
    expect(ctx!.stable).not.toContain("<daily_summary>");
    const variable = ctx!.variable ?? "";
    expect(variable).toContain("# 2026-10-17");
    expect(variable).not.toContain("Y-q12\"");
    for (const i of [13, 14, 15, 16, 17, 18, 19]) expect(variable).toContain(`Y-q${String(i)}"`);
    const longLine = variable.split("\n").find((line) => line.startsWith("- 23:59"))!;
    expect(longLine.length).toBeLessThanOrEqual(400);
  });

  it("C3 요약 서비스가 없어도 같은 대체 경로로 조립되고 예외가 없다", async () => {
    const ctx = (await makeSummaryService(false).assembleWithParts(owner))?.context;
    expect(ctx!.variable ?? "").toContain("Y-q19\"");
  });

  it("C4 어제 로그가 없으면 요약도 대체 꼬리도 생성 요청도 없다", async () => {
    const ctx = (await makeSummaryService().assembleWithParts({ ...owner, now: new Date(2026, 9, 25, 9, 0) }))?.context;
    expect(requests).toEqual([]);
    expect(`${ctx!.stable}\n${ctx!.variable ?? ""}`).not.toContain("<daily_summary>");
    expect(ctx!.variable ?? "").not.toContain("Y-q");
  });

  it("C5 오늘 항목이 30개면 오늘 부분은 마지막 12개다", async () => {
    writer.writeDailySummary("stocks", YESTERDAY, SUMMARY);
    for (let i = 0; i < 30; i += 1) writer.appendDailyLog("stocks", TODAY, entry("T", i));
    const variable = ((await makeSummaryService().assembleWithParts(owner))?.context)!.variable ?? "";
    expect(variable).not.toContain("T-q17\"");
    for (let i = 18; i < 30; i += 1) expect(variable).toContain(`T-q${String(i)}"`);
  });

  it("C6 시계가 다음 날로 가면 '어제'가 새 날짜가 되고 그 날짜의 로그로 판정한다", async () => {
    writer.writeDailySummary("stocks", YESTERDAY, SUMMARY);
    writer.appendDailyLog("stocks", TODAY, entry("T", 1));
    (await makeSummaryService().assembleWithParts({ ...owner, now: new Date(2026, 9, 19, 9, 0) }))?.context;
    expect(requests).toEqual([]); // 10-18 log is short — carried raw, nothing to ask for
    writer.appendDailyLog("stocks", TODAY, `- 23:59 [cli] chat: "${"가".repeat(DAILY_SUMMARY_MAX_CHARS)}" → 네`);
    (await makeSummaryService().assembleWithParts({ ...owner, now: new Date(2026, 9, 19, 9, 0) }))?.context;
    expect(requests).toEqual(["stocks"]);
  });

  it("D6 어제 로그가 요약 상한보다 짧고 요약이 없으면 원본 전부를 싣고 준비를 요청하지 않는다", async () => {
    expect(store.readDailyLog("stocks", YESTERDAY)!.trim().length).toBeLessThan(DAILY_SUMMARY_MAX_CHARS);
    const ctx = (await makeSummaryService().assembleWithParts(owner))?.context;
    const variable = ctx!.variable ?? "";
    expect(variable).toContain("# 2026-10-17");
    for (let i = 0; i < 20; i += 1) expect(variable).toContain(`Y-q${String(i)}"`);
    expect(ctx!.stable).not.toContain("<daily_summary>");
    expect(requests).toEqual([]);
  });

  it("R-6b 짧은 어제 로그도 어제 중의 /clear 이전 항목은 싣지 않는다", async () => {
    writer.appendDailyLog("stocks", YESTERDAY, "- 23:30 [cli] chat: \"리셋 후 어제\" → a");
    resetAt = new Date(2026, 9, 17, 23, 0).getTime();
    const ctx = (await makeSummaryService().assembleWithParts(owner))?.context;
    const variable = ctx!.variable ?? "";
    expect(variable).toContain("리셋 후 어제");
    expect(variable).not.toContain("Y-q");
    expect(requests).toEqual([]);
  });

  it("R-6a 준비 요청이 끝나지 않아도 조립은 기다리지 않는다", async () => {
    writer.appendDailyLog("stocks", YESTERDAY, `- 23:59 [cli] chat: "${"가".repeat(DAILY_SUMMARY_MAX_CHARS)}" → 네`);
    let calls = 0;
    const service = new ProjectContextService({
      blockPrompts: realBlockPrompts(),
      store,
      skillsPrompt: async () => undefined,
      logger: new InMemoryStructuredLogger(),
      dailySummary: {
        prepare: () => {
          calls += 1;
          void new Promise<never>(() => undefined);
        },
      },
    });
    const ctx = (await service.assembleWithParts(owner))?.context;
    expect(ctx).toBeDefined();
    expect(calls).toBe(1);
  });

  it("오늘 로그가 한 줄 늘어도 stable 블록은 바이트까지 같다 (D4 — 캐시 prefix)", async () => {
    writer.writeDailySummary("stocks", YESTERDAY, SUMMARY);
    const before = ((await makeSummaryService().assembleWithParts(owner))?.context)!.stable;
    writer.appendDailyLog("stocks", TODAY, entry("T", 2));
    const after = ((await makeSummaryService().assembleWithParts(owner))?.context)!.stable;
    expect(after).toBe(before);
  });

  it("R1 오늘 /clear 뒤에는 어제 요약도 어제 꼬리도 없고, 오늘은 리셋 뒤 항목만 (TC-CHAT-04)", async () => {
    writer.writeDailySummary("stocks", YESTERDAY, SUMMARY);
    writer.appendDailyLog("stocks", TODAY, "- 08:00 [cli] chat: \"리셋 전\" → a");
    writer.appendDailyLog("stocks", TODAY, "- 08:40 [cli] chat: \"리셋 후\" → a");
    resetAt = new Date(2026, 9, 18, 8, 30).getTime();
    const ctx = (await makeSummaryService().assembleWithParts(owner))?.context;
    const all = `${ctx!.stable}\n${ctx!.variable ?? ""}`;
    expect(all).not.toContain("<daily_summary>");
    expect(all).not.toContain("Y-q");
    expect(all).not.toContain("리셋 전");
    expect(all).toContain("리셋 후");
  });

  it("R2 요약 대상 날짜(어제) 중에 /clear 했으면 오늘 조립에 요약이 보인다", async () => {
    writer.writeDailySummary("stocks", YESTERDAY, SUMMARY);
    resetAt = new Date(2026, 9, 17, 22, 0).getTime();
    const ctx = (await makeSummaryService().assembleWithParts(owner))?.context;
    expect(ctx!.stable).toContain("<daily_summary>");
  });

  it("R3 오늘 /clear 했고 어제 요약이 없으면 생성을 요청하지 않는다 (D7)", async () => {
    resetAt = new Date(2026, 9, 18, 8, 30).getTime();
    (await makeSummaryService().assembleWithParts(owner))?.context;
    expect(requests).toEqual([]);
  });

  it("PM-25 예약 실행 조립에 일일 요약·어제 꼬리·오늘 꼬리가 없고 생성 요청도 없다", async () => {
    writer.writeDailySummary("stocks", YESTERDAY, SUMMARY);
    writer.appendDailyLog("stocks", TODAY, entry("T", 3));
    const readSummary = vi.spyOn(store, "readDailySummary");
    const readLog = vi.spyOn(store, "readDailyLog");
    const ctx = (await makeSummaryService().assembleWithParts({ ...owner, sessionKey: "project:stocks:cron:job1", trust: "deferred-owner" }))?.context;
    const all = `${ctx!.stable}\n${ctx!.variable ?? ""}`;
    expect(all).not.toContain("<daily_summary>");
    expect(all).not.toContain("Y-q");
    expect(all).not.toContain("T-q");
    expect(readSummary).not.toHaveBeenCalled();
    expect(readLog).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it("PM-25 예약 실행은 어제 로그가 있고 요약이 없어도 생성을 요청하지 않는다", async () => {
    (await makeSummaryService().assembleWithParts({ ...owner, sessionKey: "project:stocks:cron:job1", trust: "deferred-owner" }))?.context;
    expect(requests).toEqual([]);
  });

  it("PM-15 제3자 세션 조립에도 일일 요약이 없다 (회귀)", async () => {
    writer.writeDailySummary("stocks", YESTERDAY, SUMMARY);
    const ctx = (await makeSummaryService().assembleWithParts({ sessionKey: "project:stocks:tg:999", reach: "third-party", now: TODAY }))?.context;
    expect(`${ctx!.stable}\n${ctx!.variable ?? ""}`).not.toContain("삼성 스킬");
    expect(requests).toEqual([]);
  });
});

describe("ProjectContextService — 그저께 이전 미완료 (T-1421)", () => {
  const TODAY = new Date(2026, 9, 25, 9, 0);
  const day = (n: number): Date => new Date(2026, 9, 25 - n, 12, 0);
  const key = (n: number): string => `2026-10-${String(25 - n)}`;
  const title = (n: number): string => `# ${key(n)} — unfinished and waiting lines of memory/summary/${key(n)}.md`;
  const owner = { sessionKey: "project:stocks:cli:main", reach: "owner-only" as const, trust: "live-owner" as const, now: TODAY };
  const YESTERDAY_SUMMARY = `# ${key(1)} — summary of memory/logs/${key(1)}.md\n\n- ${key(1)} 어제 일 — unfinished (10:00~10:10)\n`;
  let requests: string[];
  let resetAt: number | undefined;

  function svc(): ProjectContextService {
    return new ProjectContextService({
      blockPrompts: realBlockPrompts(),
      store,
      skillsPrompt: async () => undefined,
      logger: new InMemoryStructuredLogger(),
      sessionResetAt: () => resetAt,
      dailySummary: { prepare: (projectId: string) => void requests.push(projectId) },
    });
  }
  /** A day with a log (D3 — only days with a log are candidates) and, unless `summary` is undefined, a summary. */
  function seedDay(n: number, summary: string | undefined, log = `- 10:00 [cli] chat: "LOG-${key(n)}" → a`): void {
    writer.appendDailyLog("stocks", day(n), log);
    if (summary !== undefined) writer.writeDailySummary("stocks", day(n), summary);
  }
  const lines = (n: number): string[] => [
    `- ${key(n)} 조사 — unfinished (09:00~09:30)`,
    `- ${key(n)} 승인 — waiting (11:00)`,
    `- ${key(n)} 정리 — done (13:00~13:10)`,
  ];
  const summaryOf = (n: number, body: string[] = lines(n)): string =>
    `# ${key(n)} — summary of memory/logs/${key(n)}.md\n\n${body.join("\n")}\n`;
  const block = (stable: string): string => {
    const start = stable.lastIndexOf("<daily_summary>\n");
    expect(start).toBeGreaterThanOrEqual(0);
    return stable.slice(start + "<daily_summary>\n".length, stable.lastIndexOf("\n</daily_summary>"));
  };
  const count = (text: string, needle: string): number => text.split(needle).length - 1;
  const assemble = async (params: Parameters<ProjectContextService["assembleWithParts"]>[0] = owner) => {
    const ctx = (await svc().assembleWithParts(params))?.context;
    return { stable: ctx!.stable, variable: ctx!.variable ?? "", all: `${ctx!.stable}\n${ctx!.variable ?? ""}` };
  };

  beforeEach(() => {
    requests = [];
    resetAt = undefined;
  });

  it("V1 어제 요약 아래에 그저께·그 전날의 미완료 줄만, 최근 날부터 싣는다", async () => {
    seedDay(1, YESTERDAY_SUMMARY);
    seedDay(2, summaryOf(2));
    seedDay(3, summaryOf(3, [lines(3)[0]!]));
    const { stable } = await assemble();
    expect(stable.endsWith("</daily_summary>")).toBe(true);
    expect(block(stable)).toBe(
      [YESTERDAY_SUMMARY.trim(), "", title(2), lines(2)[0], lines(2)[1], title(3), lines(3)[0]].join("\n"),
    );
    expect(stable).not.toContain(`${key(2)} 정리`);
  });

  const markDistilled = (until: string): void => {
    const m = store.loadManifest("stocks");
    if (!m.ok) throw new Error("manifest");
    store.saveManifest("stocks", { ...m.value, distilledUntil: until });
  };

  // T-1426 이 뒤집은 동작 — 증류는 미완료를 남기지 않고 요약 파일을 지우지 않으므로, 증류 표시는 싣는 날을 가리지 않는다.
  it("V2 증류 표시한 날과 그 전도 최근 6일이면 싣는다 (T-1426)", async () => {
    seedDay(1, YESTERDAY_SUMMARY);
    seedDay(2, summaryOf(2));
    seedDay(3, summaryOf(3));
    markDistilled(key(3));
    const { all } = await assemble();
    expect(all).toContain(title(3));
    expect(all).toContain(`${key(3)} 조사`);
    expect(all).toContain(title(2));
    expect(all.indexOf(title(2))).toBeLessThan(all.indexOf(title(3)));
  });

  it("W1 T-1426 증류 표시가 오늘이어도 2~7일 전 미완료가 모두 실린다", async () => {
    seedDay(1, YESTERDAY_SUMMARY);
    for (let n = 2; n <= 7; n += 1) seedDay(n, summaryOf(n, [lines(n)[0]!]));
    markDistilled(key(0));
    const { all } = await assemble();
    for (let n = 2; n <= 7; n += 1) expect(all, key(n)).toContain(title(n));
  });

  it("W2 T-1426 로그 없이 요약만 있는 날도 싣는다", async () => {
    seedDay(1, YESTERDAY_SUMMARY);
    writer.writeDailySummary("stocks", day(2), summaryOf(2));
    const { all } = await assemble();
    expect(all).toContain(title(2));
    expect(all).toContain(lines(2)[0]);
  });

  it("W3 T-1426 창은 달력 6일 — 빈 날이 끼어도 더 앞으로 내려가지 않는다", async () => {
    seedDay(1, YESTERDAY_SUMMARY);
    seedDay(2, summaryOf(2));
    seedDay(9, summaryOf(9));
    const { all } = await assemble();
    expect(all).toContain(title(2));
    expect(all).not.toContain(title(9));
    expect(all).not.toContain(`${key(9)} 조사`);
  });

  it("W4 T-1426 지난 날의 로그 파일은 열지 않는다", async () => {
    seedDay(1, YESTERDAY_SUMMARY);
    for (let n = 2; n <= 7; n += 1) seedDay(n, summaryOf(n));
    const undistilled = vi.spyOn(store, "undistilledLogDates");
    const readLog = vi.spyOn(store, "readDailyLog");
    try {
      await assemble();
      expect(undistilled).not.toHaveBeenCalled();
      const allowed = new Set([key(0), key(1)]);
      for (const [, date] of readLog.mock.calls) {
        const k = dailyLogFileName(date).replace(/\.md$/, "");
        expect(allowed.has(k), k).toBe(true);
      }
    } finally {
      undistilled.mockRestore();
      readLog.mockRestore();
    }
  });

  it("W5 T-1426 어제·오늘은 지난 미완료 창에 들지 않는다", async () => {
    seedDay(1, summaryOf(1));
    writer.writeDailySummary("stocks", day(0), summaryOf(0));
    seedDay(2, summaryOf(2));
    const { all } = await assemble();
    expect(all).not.toContain(title(1));
    expect(all).not.toContain(title(0));
    expect(count(all, `${key(1)} 조사`)).toBe(1);
    expect(all).toContain(title(2));
  });

  it("W6 T-1426 예약 실행·제3자 조립은 요약 목록도 보지 않는다", async () => {
    seedDay(1, YESTERDAY_SUMMARY);
    seedDay(2, summaryOf(2));
    const list = vi.spyOn(store, "dailySummaryDates");
    try {
      await assemble({ ...owner, sessionKey: "project:stocks:cron:job1", trust: "deferred-owner" });
      await assemble({ sessionKey: "project:stocks:tg:999", reach: "third-party", now: TODAY });
      expect(list).not.toHaveBeenCalled();
      await assemble();
      expect(list).toHaveBeenCalled();
    } finally {
      list.mockRestore();
    }
  });

  it("V3 오늘 요약·로그는 미완료 구획에 오지 않는다", async () => {
    seedDay(1, YESTERDAY_SUMMARY);
    seedDay(0, summaryOf(0));
    seedDay(2, summaryOf(2));
    const { all } = await assemble();
    expect(all).not.toContain(title(0));
    expect(all).not.toContain(`${key(0)} 조사`);
  });

  it("V4 어제 미완료 줄은 한 번만 나온다", async () => {
    seedDay(1, YESTERDAY_SUMMARY);
    seedDay(2, summaryOf(2));
    const { all } = await assemble();
    expect(count(all, `${key(1)} 어제 일`)).toBe(1);
    expect(all).not.toContain(title(1));
  });

  it("V4b 어제 앞 최근 6일만 본다", async () => {
    for (let n = 2; n <= 8; n += 1) seedDay(n, summaryOf(n, [lines(n)[0]!]));
    const { all } = await assemble();
    for (let n = 2; n <= 7; n += 1) expect(all, key(n)).toContain(title(n));
    expect(all).not.toContain(title(8));
    expect(all).not.toContain(`${key(8)} 조사`);
  });

  it("V5 /clear 뒤에는 그보다 앞선 날의 줄을 싣지 않는다 — 어제 요약과 같은 경계", async () => {
    seedDay(1, YESTERDAY_SUMMARY);
    seedDay(2, summaryOf(2));
    seedDay(3, summaryOf(3));
    resetAt = new Date(2026, 9, 23, 15, 0).getTime();
    let { all } = await assemble();
    expect(all).toContain(`${key(2)} 조사`);
    expect(all).not.toContain(`${key(3)} 조사`);
    resetAt = new Date(2026, 9, 24, 15, 0).getTime();
    ({ all } = await assemble());
    expect(all).not.toContain(`${key(2)} 조사`);
    expect(all).not.toContain(`${key(3)} 조사`);
  });

  it("V6 PM-25 예약 실행·제3자 조립에는 미완료 구획이 없고 요약을 읽지도 않는다", async () => {
    seedDay(1, YESTERDAY_SUMMARY);
    seedDay(2, summaryOf(2));
    const readSummary = vi.spyOn(store, "readDailySummary");
    const cron = await assemble({ ...owner, sessionKey: "project:stocks:cron:job1", trust: "deferred-owner" });
    const third = await assemble({ sessionKey: "project:stocks:tg:999", reach: "third-party", now: TODAY });
    for (const { all } of [cron, third]) {
      expect(all).not.toContain(title(2));
      expect(all).not.toContain(`${key(2)} 조사`);
    }
    expect(readSummary).not.toHaveBeenCalled();
    readSummary.mockRestore();
    expect((await assemble()).all).toContain(title(2));
  });

  it("V7 어제 요약이 없고 어제 로그가 짧으면 로그는 원본으로, 지난 미완료는 요약 블록에", async () => {
    seedDay(1, undefined, `- 10:00 [cli] chat: "SHORT-YESTERDAY" → a`);
    seedDay(2, summaryOf(2));
    const { stable, variable } = await assemble();
    expect(variable).toContain("SHORT-YESTERDAY");
    expect(block(stable)).toBe([title(2), lines(2)[0], lines(2)[1]].join("\n"));
    expect(`${stable}\n${variable}`).not.toContain(`LOG-${key(2)}`);
  });

  it("V7b 어제 로그·요약이 없어도 지난 미완료만으로 블록이 있고, 생성 요청은 없다", async () => {
    seedDay(2, summaryOf(2));
    const { stable } = await assemble();
    expect(block(stable)).toBe([title(2), lines(2)[0], lines(2)[1]].join("\n"));
    expect(requests).toEqual([]);
  });

  it("V7c 로그만 있고 요약이 없는 날은 아무것도 주지 않는다", async () => {
    seedDay(1, YESTERDAY_SUMMARY);
    seedDay(2, undefined);
    const { all } = await assemble();
    expect(all).not.toContain(title(2));
    expect(all).not.toContain(`LOG-${key(2)}`);
  });

  it("V8 지난 미완료 구획은 1,500자 안에서 줄 단위로 잘린다", async () => {
    seedDay(1, YESTERDAY_SUMMARY);
    const longLines = (n: number): string[] =>
      Array.from({ length: 5 }, (_, i) => `- ${key(n)} 긴 일 ${String(i)} ${"가".repeat(80)} — unfinished (09:00~09:10)`);
    for (let n = 2; n <= 7; n += 1) seedDay(n, summaryOf(n, longLines(n)));
    const { stable } = await assemble();
    const inner = block(stable);
    const earlier = inner.slice(inner.indexOf(title(2)));
    expect(earlier.startsWith(title(2))).toBe(true);
    expect(earlier.length).toBeLessThanOrEqual(DAILY_SUMMARY_MAX_CHARS);
    const all = new Set([2, 3, 4, 5, 6, 7].flatMap(longLines));
    for (const line of earlier.split("\n")) expect(line.startsWith("# ") || all.has(line), line).toBe(true);
  });

  it("V9 지난 요약에 미완료가 없으면 출력이 지난 요약이 없을 때와 같다", async () => {
    seedDay(1, YESTERDAY_SUMMARY);
    const before = await assemble();
    seedDay(2, summaryOf(2, [lines(2)[2]!]));
    seedDay(3, summaryOf(3, [lines(3)[2]!]));
    const after = await assemble();
    expect(after.stable).toBe(before.stable);
    expect(after.variable).toBe(before.variable);
  });
});

// 소유자 1:1 지시의 블록 구성 — 다른 프로젝트 이름 목록은 없고(PM-10), 공유 폴더를 내놓은 프로젝트만 공용 구역 블록에 실린다(PM-18).
describe("ProjectContextService — 다른 프로젝트가 지시에 나오는 범위", () => {
  let zoneDir: string;
  let zoneService: ProjectContextService;

  beforeEach(() => {
    zoneDir = mkdtempSync(path.join(tmpdir(), "sponge-ctx-zone-"));
    const zoneStore = new ProjectStore({ dataDir: zoneDir });
    for (const name of ["daily", "news", "pub"]) zoneStore.createProject({ name, tone: "concise and natural." });
    // pub 만 공유 폴더에 내놓은 것이 있다. news 는 공유 폴더에 아무것도 없다.
    mkdirSync(path.join(zoneDir, "shared", "pub", "summary"), { recursive: true });
    writeFileSync(path.join(zoneDir, "shared", "pub", "summary", "a.md"), "SHARED", "utf-8");
    zoneService = new ProjectContextService({
      blockPrompts: realBlockPrompts(),
      store: zoneStore,
      skillsPrompt: async () => undefined,
      basePrompt: basePromptFixture(),
      logger: new InMemoryStructuredLogger(),
    });
  });
  afterEach(() => rmSync(zoneDir, { recursive: true, force: true }));

  const livePrompt = async (sessionKey = "project:daily:cli:main"): Promise<string> =>
    (await zoneService.assembleWithParts({ sessionKey, reach: "owner-only", trust: "live-owner" }))!.stable.runtimePrompt!;
  const sharedBlock = (prompt: string): string =>
    prompt.includes("<shared_projects>")
      ? prompt.slice(prompt.indexOf("<shared_projects>"), prompt.indexOf("</shared_projects>"))
      : "";

  it("PM-10 live-owner 지시에 다른 프로젝트 이름이 없다 — 공유 폴더가 없는 프로젝트는 어떤 블록에도 안 나온다", async () => {
    const prompt = await livePrompt();
    expect(prompt).not.toContain("<projects>");
    expect(prompt).not.toContain("news");
  });

  it("PM-18 (옛 TC-PM-18-1 ⑥) 공유 폴더를 내놓은 다른 프로젝트는 이름과 위치가 블록에 실리고, 자기 자신은 실리지 않는다", async () => {
    const prompt = await livePrompt();
    const block = sharedBlock(prompt);
    expect(block).toContain("<name>pub</name>");
    expect(block).toContain(path.join(zoneDir, "shared", "pub"));
    expect(block).not.toContain("<name>daily</name>");
    expect(block).not.toContain("a.md"); // 자료의 내용·파일명은 자동으로 주입되지 않는다
    expect(prompt.split("<shared_projects>")).toHaveLength(2); // 블록은 하나

    const fromPub = sharedBlock(await livePrompt("project:pub:cli:main"));
    expect(fromPub).not.toContain("<name>pub</name>");
  });

  it("같은 프로젝트 집합이면 같은 바이트 — 프롬프트 캐시", async () => {
    expect(await livePrompt()).toBe(await livePrompt());
  });
});

/**
 * T-1432 — a 1st-version project made before `STRUCTURE.md` was a skeleton name, whose user keeps a folder or a
 * file under that name (held, T-1424). The assembly asks `skeletonNameUsable` before reading it: a held entry is
 * never read as sponge's structure doc, so a folder no longer makes the read throw and the user's text never
 * reaches the prompt. The real `SkeletonNames` decides, on the real store.
 */
describe("ProjectContextService — held 사용자 STRUCTURE.md (T-1432)", () => {
  const OWNER_KEY = "project:stocks:cli:main";
  const USER_MARKER = "USER_OWN_STRUCTURE_메모";
  const asVersionOne = (): void => {
    const updated = store.updateManifest("stocks", (manifest) => ({ ...manifest, templateVersion: 1 }));
    expect(updated.ok).toBe(true);
  };
  const structurePath = (): string => path.join(store.projectDir("stocks"), "STRUCTURE.md");
  const withSkeletonNames = (): ProjectContextService => {
    const names = new SkeletonNames({ manifests: store });
    return new ProjectContextService({
      blockPrompts: realBlockPrompts(),
      store,
      skillsPrompt: async () => undefined,
      logger: new InMemoryStructuredLogger(),
      skeletonNameUsable: (projectId, name) => names.usable(projectId, name),
    });
  };
  const assembled = async (svc: ProjectContextService): Promise<string> => {
    const context = (await svc.assembleWithParts({ sessionKey: OWNER_KEY, reach: "owner-only", trust: "live-owner" }))?.context;
    return `${context!.stable}\n${context!.variable ?? ""}`;
  };

  it("T-1899 S5 사용자가 STRUCTURE.md 이름을 쥔 프로젝트는 되돌림 신호가 있어도 싣지 않고 실었다고도 하지 않는다", async () => {
    rmSync(structurePath());
    mkdirSync(structurePath());
    asVersionOne();
    const names = new SkeletonNames({ manifests: store });
    const svc = new ProjectContextService({
      blockPrompts: realBlockPrompts(),
      store,
      skillsPrompt: async () => undefined,
      logger: new InMemoryStructuredLogger(),
      skeletonNameUsable: (projectId, name) => names.usable(projectId, name),
      structureRevertedPending: () => true,
    });
    const result = await svc.assembleWithParts({ sessionKey: OWNER_KEY, reach: "owner-only", trust: "live-owner" });
    expect(result!.context.variable ?? "").not.toContain("was reverted");
    expect(result!.structureRevertedShown).toBeUndefined();
  });

  it("C-H1 1판 프로젝트의 사용자 STRUCTURE.md/ 폴더 — 조립이 던지지 않고 구조 블록도 구조 문서 신호도 없다", async () => {
    rmSync(structurePath());
    mkdirSync(structurePath());
    writeFileSync(path.join(structurePath(), "notes.md"), USER_MARKER);
    asVersionOne();
    const result = await withSkeletonNames().assembleWithParts({ sessionKey: OWNER_KEY, reach: "owner-only", trust: "live-owner" });
    const all = `${result!.context.stable}\n${result!.context.variable ?? ""}`;
    expect(all).not.toContain("<project_structure>");
    expect(all).not.toContain(USER_MARKER);
    // T-1895: the held name is the user's to settle — sponge tells it (healthFindings), not the model's line.
    expect(result!.healthFindings?.find((f) => f.kind === "skeleton_name_held")?.target).toContain("STRUCTURE.md");
    expect(all).not.toContain(MODEL_COPY.projectHealth.structureMissing);
  });

  it("C-H2 1판 프로젝트의 사용자 STRUCTURE.md 파일 — 본문이 프롬프트에 실리지 않고 읽지도 않는다", async () => {
    writeFileSync(structurePath(), `# 내 구조 메모\n${USER_MARKER}\n`);
    asVersionOne();
    const svc = withSkeletonNames();
    const read = vi.spyOn(store, "readProjectFile");
    const all = await assembled(svc);
    expect(all).not.toContain(USER_MARKER);
    expect(all).not.toContain("<project_structure>");
    expect(read.mock.calls.filter((call) => call[1] === "STRUCTURE.md")).toEqual([]);
    read.mockRestore();
  });

  it("C-H3 1판 프로젝트라도 STRUCTURE.md 가 없었으면 sponge 것 — 이후 sponge 가 만든 표는 그대로 실린다", async () => {
    rmSync(structurePath());
    asVersionOne();
    const svc = withSkeletonNames();
    await assembled(svc); // decides: not there, so the name is sponge's from now on
    writeFileSync(structurePath(), renderStructureMd());
    expect(await assembled(svc)).toContain("<project_structure>");
  });

  it("C-H4 usable 은 (projectId, STRUCTURE.md) 로 묻는다 · C-H5 주입이 없으면 지금처럼 읽는다", async () => {
    const asked: Array<[string, string]> = [];
    const svc = new ProjectContextService({
      blockPrompts: realBlockPrompts(),
      store,
      skillsPrompt: async () => undefined,
      logger: new InMemoryStructuredLogger(),
      skeletonNameUsable: (projectId, name) => {
        asked.push([projectId, name]);
        return true;
      },
    });
    const withUsable = await assembled(svc);
    expect(asked).toContainEqual(["stocks", "STRUCTURE.md"]);
    expect(withUsable).toContain("<project_structure>");
    expect(await assembled(service)).toBe(withUsable);
  });

  it("C-H6 held 프로젝트의 조립은 집의 파일을 고치지 않는다 (WM-04)", async () => {
    writeFileSync(structurePath(), `${USER_MARKER}\n`);
    asVersionOne();
    const svc = withSkeletonNames();
    const dir = store.projectDir("stocks");
    const snapshot = (): string =>
      readdirSync(dir, { recursive: true }).map(String).sort().map((f) => `${f}:${statSync(path.join(dir, f)).mtimeMs}`).join("|");
    const before = snapshot();
    await assembled(svc);
    expect(snapshot()).toBe(before);
    expect(readFileSync(structurePath(), "utf-8")).toBe(`${USER_MARKER}\n`);
  });
});

describe("ProjectContextService — 사이트 경험 블록 (T-1473 R-8 · X1~X5)", () => {
  const SITE = "fin.land.naver.com";
  const file = { version: 1 as const, sites: [{ site: SITE, lastVisit: "2026-11-25T03:00:00.000Z", worked: { anonymous: "2026-11-25T03:00:00.000Z" } }] };
  function withSites(read: () => typeof file) {
    const calls: string[] = [];
    const svc = new ProjectContextService({
      blockPrompts: realBlockPrompts(),
      store,
      skillsPrompt: async () => undefined,
      logger: new InMemoryStructuredLogger(),
      browserSites: {
        read: (projectId) => {
          calls.push(projectId);
          return read();
        },
      },
    });
    return { svc, calls };
  }

  it("X1 소유자 대화 — variable 에 <browser_sites> 블록이 있다", async () => {
    const { svc, calls } = withSites(() => file);
    const context = (await svc.assembleWithParts({ sessionKey: "project:stocks:main", reach: "owner-only", trust: "live-owner" }))?.context;
    expect(context?.variable ?? "").toContain("<browser_sites>");
    expect(context?.variable ?? "").toContain(SITE);
    expect(context?.stable ?? "").not.toContain(SITE);
    expect(calls).toEqual(["stocks"]);
  });

  it("PM-25 X2 예약 실행 조립에 사이트 경험 블록은 실리고 기억·할 일·일일 기록은 없다", async () => {
    const { svc } = withSites(() => file);
    const context = (await svc.assembleWithParts({ sessionKey: "project:stocks:cron:abc", reach: "owner-only", trust: "deferred-owner" }))?.context;
    const all = `${context?.stable ?? ""}\n${context?.variable ?? ""}`;
    expect(all).toContain(SITE);
    expect(all).not.toContain(MEMORY_MARKER);
    expect(all).not.toContain(TODO_MARKER);
    expect(all).not.toContain(DAILY_MARKER);
  });

  it("X3 출력이 제3자에게 닿으면 읽지도 싣지도 않는다", async () => {
    const { svc, calls } = withSites(() => file);
    const context = (await svc.assembleWithParts({ sessionKey: "project:stocks:main", reach: "third-party" }))?.context;
    expect(JSON.stringify(context)).not.toContain(SITE);
    expect(calls).toEqual([]);
  });

  it("X4 읽기가 던지면 블록만 빠지고 나머지는 포트 없을 때와 같다", async () => {
    const { svc } = withSites(() => {
      throw new Error("boom");
    });
    const args = { sessionKey: "project:stocks:main", reach: "owner-only", trust: "live-owner", now: new Date("2026-11-25T03:00:00Z") } as const;
    const broken = (await svc.assembleWithParts(args))?.context;
    const plain = (await makeService().assembleWithParts(args))?.context;
    expect(broken).toEqual(plain);
  });

  it("X5 기록이 비면 블록이 없고 포트 없을 때와 같다", async () => {
    const { svc } = withSites(() => ({ version: 1, sites: [] }) as never);
    const args = { sessionKey: "project:stocks:main", reach: "owner-only", trust: "live-owner", now: new Date("2026-11-25T03:00:00Z") } as const;
    expect((await svc.assembleWithParts(args))?.context).toEqual((await makeService().assembleWithParts(args))?.context);
  });
});

/** T-1895 — assembly reports the user's findings and keeps no told record (run 20261206_health-signal-notice §5 HN-40~42). */
describe("ProjectContextService — sponge 가 알릴 발견 (T-1895)", () => {
  const OWNER_KEY = "project:stocks:cli:main";
  const LATER = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  const prepare = (): void => {
    const dir = store.projectDir("stocks");
    writeFileSync(path.join(dir, "todo.md"), "# todo\n\n- [ ] 리밸런싱\n", "utf-8");
    writeFileSync(path.join(dir, "memory.md.bak-1124"), "x");
    const projectMd = readFileSync(path.join(dir, "PROJECT.md"), "utf-8");
    writeFileSync(path.join(dir, "PROJECT.md"), projectMd.replace("배당주 포트폴리오 관리", ""), "utf-8");
  };
  const assemble = (trust: "live-owner" | "deferred-owner") =>
    service.assembleWithParts({ sessionKey: OWNER_KEY, reach: "owner-only", trust, now: LATER });

  it("HN-40 소유자 실시간 대화 — 오래된 todo·바로 아래 파일은 healthFindings 로, 모델 줄에는 identity 만", async () => {
    prepare();
    const result = (await assemble("live-owner"))!;
    expect(result.healthFindings?.map((f) => f.kind).sort()).toEqual(["stale_todo", "top_level_file"]);
    const health = result.personal?.projectHealth ?? "";
    expect(health).toContain(MODEL_COPY.projectHealth.identityEmpty.slice(0, 40));
    expect(health).not.toContain("todo.md untouched");
    expect(health).not.toContain("memory.md.bak-1124");
  });

  it("HN-41 소유자가 없는 조립에는 healthFindings 가 없다", async () => {
    prepare();
    const result = (await assemble("deferred-owner"))!;
    expect(result.healthFindings).toBeUndefined();
    expect(result.personal?.projectHealth).toBeUndefined();
  });

  it("HN-42 같은 조립을 두 번 해도 같은 healthFindings — 조립은 알린 기록을 갖지 않는다", async () => {
    prepare();
    const first = (await assemble("live-owner"))!.healthFindings;
    const second = (await assemble("live-owner"))!.healthFindings;
    expect(second).toEqual(first);
    expect(first?.length).toBe(2);
  });
});

describe("countOpenTodoItems — 표기와 무관하게 열린 항목을 센다 (T-1907)", () => {
  it.each([
    ["P1", "- [ ] 할 일", 1],
    ["P2", "- 할 일", 1],
    ["P3", "* 할 일", 1],
    ["P4", "+ 할 일", 1],
    ["P5", "1. 할 일", 1],
    ["P6", "1) 할 일", 1],
    ["P7", "  - 하위 항목", 1],
    ["P8", "- 상위\n  - 하위1\n  - 하위2\n2. 다른 일", 4],
    ["D1", "- [x] 끝남", 0],
    ["D2", "- [X] 끝남", 0],
    ["D3", "* [x] 끝남\n+ [x] 끝남", 0],
    ["D4", "1. [x] 끝남\n1) [X] 끝남", 0],
    ["N1", "# 할 일 목록\n## 섹션", 0],
    ["N2", "\n   \n", 0],
    ["N3", "이번 주에 할 것을 정리한다.", 0],
    ["N4", "---\n***\n___", 0],
    ["N5", "- - -\n* * *", 0],
    ["N6", "-붙여쓴 줄\n*강조*로 시작하는 산문", 0],
    ["N7", "- \n1. ", 0],
    ["N8", "1.5배 늘었다\n2026.12.06 기록", 0],
    ["N9", "# todo\n\n산문 하나\n산문 둘\n---\n\n- [x] 끝\n- 열림\n1. 열림\n- [ ] 열림", 3],
    ["빈 todo.md", "# todo", 0],
  ])("%s", (_name, text, expected) => {
    expect(countOpenTodoItems(text)).toBe(expected);
  });
});

describe("ProjectContextService — 체크박스가 아닌 표기의 오래된 todo (T-1907)", () => {
  const OWNER_KEY = "project:stocks:cli:main";
  const LATER = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  const kindsFor = async (todoMd: string): Promise<string[]> => {
    writeFileSync(path.join(store.projectDir("stocks"), "todo.md"), todoMd, "utf-8");
    const result = await service.assembleWithParts({
      sessionKey: OWNER_KEY,
      reach: "owner-only",
      trust: "live-owner",
      now: LATER,
    });
    return (result?.healthFindings ?? []).map((f) => f.kind);
  };

  it("S1 글머리·번호 목록만 있는 오래된 todo.md 는 stale_todo 가 뜬다", async () => {
    expect(await kindsFor("# todo\n\n- 할 일\n1. 다른 일\n")).toContain("stale_todo");
  });

  it("S2 끝난 항목만 있으면 stale_todo 가 뜨지 않는다", async () => {
    expect(await kindsFor("# todo\n\n- [x] 끝남\n")).not.toContain("stale_todo");
  });

  it("S3 목록 줄이 없으면 stale_todo 가 뜨지 않는다", async () => {
    expect(await kindsFor("# todo\n\n그냥 메모다.\n")).not.toContain("stale_todo");
  });
});
