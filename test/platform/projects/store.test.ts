import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProjectStore } from "../../../src/platform/projects/store.js";
import type { ProjectNamesResult } from "../../../src/contracts/projects/registry.js";
import { PersonalLayerWriter } from "../../../src/platform/projects/personal-layer-writer.js";
import { CURRENT_TEMPLATE_VERSION, DEFAULT_BUDGETS, PROJECT_ID_RE, projectBudgets } from "../../../src/contracts/projects/manifest.js";
import { REQUIRED_PROJECT_MD_HEADINGS } from "../../../src/platform/projects/templates.js";
import { lintProject } from "../../../src/core/projects/lint.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { findJsonSyntaxPosition } from "../../../src/core/text/json-syntax-error.js";
import { checkFsPermissions } from "../../../src/platform/security/fs-audit.js";
import { BROKEN_JSON_WITH_MARK, JSON_MARK, withQuotingJsonParser } from "../../helpers/broken-json.js";

let dataDir: string;
let store: ProjectStore;
let writer: PersonalLayerWriter;

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "sponge-projects-"));
  store = new ProjectStore({ dataDir });
  writer = new PersonalLayerWriter(store);
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

/** 폴더를 재귀로 훑은 (상대 경로, 내용) 목록 — "내용 그대로"의 비교 단위. */
function snapshotTree(root: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const walk = (dir: string, rel: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        out.push([`${childRel}/`, ""]);
        walk(path.join(dir, entry.name), childRel);
      } else {
        out.push([childRel, readFileSync(path.join(dir, entry.name), "base64")]);
      }
    }
  };
  walk(root, "");
  return out;
}

describe("ProjectStore — archiveDir (T-349 §5 C4)", () => {
  it("데이터 폴더마다 <dataDir>/state/archive — 삭제가 옮기는 곳과 같은 원본", () => {
    const a = mkdtempSync(path.join(tmpdir(), "sponge-archive-a-"));
    const b = mkdtempSync(path.join(tmpdir(), "sponge-archive-b-"));
    try {
      const storeA = new ProjectStore({ dataDir: a });
      const storeB = new ProjectStore({ dataDir: b });
      expect(storeA.archiveDir).toBe(path.join(a, "state", "archive"));
      expect(storeB.archiveDir).toBe(path.join(b, "state", "archive"));
      expect(storeA.archiveDir).not.toBe(storeB.archiveDir);
      expect(storeA.createProject({ name: "news", tone: "concise and natural." }).ok).toBe(true);
      const removed = storeA.deleteProject("news");
      expect(removed.ok && removed.archivedTo?.startsWith(`${storeA.archiveDir}${path.sep}`)).toBe(true);
    } finally {
      rmSync(a, { recursive: true, force: true });
      rmSync(b, { recursive: true, force: true });
    }
  });
});

describe("ProjectStore — 더 새 빌드가 쓴 projects.json·project.json (T-1542)", () => {
  const registryPath = (): string => path.join(dataDir, "state", "projects.json");
  const addFutureField = (file: string): string => {
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...parsed, futureField: { x: 1 } }));
    return readFileSync(file, "utf-8");
  };

  it.each([
    ["setBinding", (s: ProjectStore) => s.setBinding("cli:x", "alpha")],
    ["clearBinding", (s: ProjectStore) => s.clearBinding("cli:main")],
    ["createProject", (s: ProjectStore) => s.createProject({ name: "beta", tone: "concise and natural." })],
    ["deleteProject", (s: ProjectStore) => s.deleteProject("alpha")],
  ])("T-1542 최상위 모르는 칸이면 목록은 읽히고 %s 는 projects.json 을 고쳐 쓰지 않는다", (_label, act) => {
    const s = new ProjectStore({ dataDir });
    s.createProject({ name: "alpha", tone: "concise and natural." });
    s.setBinding("cli:main", "alpha");
    const before = addFutureField(registryPath());
    const kinds: string[] = [];
    const watchedStore = new ProjectStore({ dataDir, onRegistryUnreadable: (kind) => kinds.push(kind) });
    expect(watchedStore.listProjectNames()).toEqual({ ok: true, value: ["alpha"] });
    expect(watchedStore.resolveBinding("cli:main")).toBe("alpha");
    act(watchedStore);
    expect(readFileSync(registryPath(), "utf-8")).toBe(before);
    expect(kinds).toEqual([]);
  });

  it("T-1542 항목 안 모르는 칸이면 못 읽음이지만 '못 읽음' 알림은 내지 않는다(기동 훑기가 알린다)", () => {
    const s = new ProjectStore({ dataDir });
    s.createProject({ name: "alpha", tone: "concise and natural." });
    const parsed = JSON.parse(readFileSync(registryPath(), "utf-8")) as { projects: Record<string, Record<string, unknown>> };
    parsed.projects.alpha = { ...parsed.projects.alpha, futureField: 1 };
    writeFileSync(registryPath(), JSON.stringify(parsed));
    const kinds: string[] = [];
    const watchedStore = new ProjectStore({ dataDir, onRegistryUnreadable: (kind) => kinds.push(kind) });
    expect(watchedStore.listProjectNames()).toMatchObject({ ok: false });
    expect(kinds).toEqual([]);
  });

  it("T-1542 project.json 최상위 모르는 칸이면 아는 부분으로 읽고 updateManifest 는 거부한다", () => {
    const s = new ProjectStore({ dataDir });
    s.createProject({ name: "alpha", tone: "concise and natural." });
    const before = addFutureField(s.manifestPath("alpha"));
    const loaded = s.loadManifest("alpha");
    expect(loaded.ok && loaded.readOnly?.kind).toBe("fields");
    const updated = s.updateManifest("alpha", (m) => ({ ...m, templateVersion: m.templateVersion + 1 }));
    expect(updated.ok).toBe(false);
    expect(readFileSync(s.manifestPath("alpha"), "utf-8")).toBe(before);
  });
});

describe("ProjectStore — registry", () => {
  it("레지스트리 부재 → 빈 레지스트리 (정상 상태)", () => {
    const result = store.loadRegistry();
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual({ projects: {}, lastProject: {} });
  });

  it("레지스트리를 읽을 수 없으면(없음이 아닌 오류) 빈 레지스트리로 바꾸지 않고 명시 실패로 돌려준다 (T-1566)", () => {
    // 레지스트리 파일 자리에 폴더가 있다 — 읽기가 ENOENT가 아닌 오류(EISDIR)로 실패한다.
    mkdirSync(path.join(dataDir, "state", "projects.json"), { recursive: true });
    const result = store.loadRegistry();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason.startsWith("projects.json read error:")).toBe(true);
  });

  it("D6-1 T-1617 B9-S3 레지스트리가 깨지면 listProjectNames 는 못 읽음(ok:false, loadRegistry 와 같은 이유)이고 같은 이유로는 경고 1건만 남긴다 (T-1229)", () => {
    const logger = new InMemoryStructuredLogger();
    const logged = new ProjectStore({ dataDir, logger });
    mkdirSync(path.join(dataDir, "state"), { recursive: true });
    writeFileSync(path.join(dataDir, "state", "projects.json"), '{"projects": {"secretname"', "utf-8");
    for (let i = 0; i < 3; i += 1) expect(logged.listProjectNames()).toMatchObject({ ok: false });
    const unread = logged.listProjectNames();
    const loaded = logged.loadRegistry();
    expect(unread.ok || loaded.ok).toBe(false);
    if (!unread.ok && !loaded.ok) {
      expect(unread.reason.length).toBeGreaterThan(0);
      expect(unread.reason).toBe(loaded.reason);
    }
    const warns = () => logger.snapshot().filter((e) => e.event === "projects.registry.unreadable");
    expect(warns()).toHaveLength(1);
    expect(warns()[0]?.level).toBe("warn");
    // D6-3: no project name in the log (A-06).
    expect(JSON.stringify(warns())).not.toContain("secretname");

    // D6-2: reads again, then breaks again → warns again.
    writeFileSync(path.join(dataDir, "state", "projects.json"), JSON.stringify({ projects: {}, lastProject: {} }), "utf-8");
    expect(logged.listProjectNames()).toEqual({ ok: true, value: [] });
    writeFileSync(path.join(dataDir, "state", "projects.json"), '{"projects": {"secretname"', "utf-8");
    logged.listProjectNames();
    expect(warns()).toHaveLength(2);
  });

  it("파손된 projects.json → 명시 실패 (침묵 금지)", () => {
    mkdirSync(path.join(dataDir, "state"), { recursive: true });
    writeFileSync(path.join(dataDir, "state", "projects.json"), "{not json", "utf-8");
    const result = store.loadRegistry();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("parse error");
  });

  it("스키마 위반 레지스트리 → 명시 실패", () => {
    mkdirSync(path.join(dataDir, "state"), { recursive: true });
    writeFileSync(path.join(dataDir, "state", "projects.json"), JSON.stringify({ projects: {} }), "utf-8");
    const result = store.loadRegistry();
    expect(result.ok).toBe(false);
  });
});

describe("ProjectStore — 못 읽은 registry 를 한 곳에서 알린다 (T-1520)", () => {
  const registryFile = (): string => path.join(dataDir, "state", "projects.json");
  const writeRegistry = (content: string): void => {
    mkdirSync(path.join(dataDir, "state"), { recursive: true });
    writeFileSync(registryFile(), content, "utf-8");
  };
  const GOOD = JSON.stringify({ projects: {}, lastProject: {} });
  const BROKEN_JSON = '{"projects": {"secretname"';
  // Valid JSON that breaks the schema (projects must be an object) and quotes a project-like name.
  const BROKEN_SCHEMA = JSON.stringify({ projects: "secret-proj-name", lastProject: {} });

  function watched(logger?: InMemoryStructuredLogger): { store: ProjectStore; kinds: string[] } {
    const kinds: string[] = [];
    const watchedStore = new ProjectStore({ dataDir, ...(logger ? { logger } : {}), onRegistryUnreadable: (kind) => kinds.push(kind) });
    return { store: watchedStore, kinds };
  }

  it("S1 같은 파손을 loadRegistry 로 여러 번 읽어도 콜백은 1회(kind parse), warn 도 1회", () => {
    const logger = new InMemoryStructuredLogger();
    const { store: s, kinds } = watched(logger);
    writeRegistry(BROKEN_JSON);
    for (let i = 0; i < 3; i += 1) expect(s.loadRegistry().ok).toBe(false);
    expect(kinds).toEqual(["parse"]);
    expect(logger.snapshot().filter((e) => e.event === "projects.registry.unreadable")).toHaveLength(1);
  });

  it("S2 같은 파손에서 목록·바인딩 조회를 섞어도 콜백은 누적 1회", () => {
    const { store: s, kinds } = watched();
    writeRegistry(BROKEN_JSON);
    expect(s.listProjectNames()).toMatchObject({ ok: false });
    expect(s.resolveBinding("cli:x")).toBeUndefined();
    expect(s.listBindings()).toEqual({});
    expect(s.listProjectNames()).toMatchObject({ ok: false });
    expect(kinds).toHaveLength(1);
  });

  it("S3 파손 → 복구 → 재파손 이면 콜백 2회, 복구 구간에서는 registryUnreadable() 이 false", () => {
    const { store: s, kinds } = watched();
    writeRegistry(BROKEN_JSON);
    expect(s.registryUnreadable()).toBe(true);
    writeRegistry(GOOD);
    expect(s.registryUnreadable()).toBe(false);
    s.listProjectNames();
    writeRegistry(BROKEN_JSON);
    expect(s.registryUnreadable()).toBe(true);
    expect(kinds).toHaveLength(2);
  });

  it("S4 읽힘 구간 없이 파손 종류만 바뀌면 같은 사건 — 콜백을 다시 부르지 않는다", () => {
    const { store: s, kinds } = watched();
    writeRegistry(BROKEN_JSON);
    s.loadRegistry();
    writeRegistry(BROKEN_SCHEMA);
    s.loadRegistry();
    expect(kinds).toEqual(["parse"]);
  });

  it("S5 스키마 파손의 warn 에는 kind 만 있고 파일 속 이름이 없다 (A-06)", () => {
    const logger = new InMemoryStructuredLogger();
    const { store: s, kinds } = watched(logger);
    writeRegistry(BROKEN_SCHEMA);
    s.listProjectNames();
    const warns = logger.snapshot().filter((e) => e.event === "projects.registry.unreadable");
    expect(warns).toHaveLength(1);
    expect(JSON.stringify(warns)).not.toContain("secret-proj-name");
    expect(JSON.stringify(warns)).toContain('"kind":"schema"');
    expect(kinds).toEqual(["schema"]);
  });

  it("S6 파일이 없으면 정상 — 빈 목록, 콜백·warn 없음", () => {
    const logger = new InMemoryStructuredLogger();
    const { store: s, kinds } = watched(logger);
    expect(s.listProjectNames()).toEqual({ ok: true, value: [] });
    expect(s.registryUnreadable()).toBe(false);
    expect(kinds).toEqual([]);
    expect(logger.snapshot().filter((e) => e.event === "projects.registry.unreadable")).toHaveLength(0);
  });

  it("S7 콜백 없이 만든 store 도 깨진 파일에서 던지지 않는다", () => {
    writeRegistry(BROKEN_JSON);
    expect(() => store.listProjectNames()).not.toThrow();
    expect(store.registryUnreadable()).toBe(true);
  });

  it("S8 깨진 registry 에서 daily 를 만들려 하면 거절하고 파일 바이트는 그대로다", () => {
    const { store: s } = watched();
    writeRegistry(BROKEN_JSON);
    const before = readFileSync(registryFile());
    const created = s.createProject({ name: "daily", tone: "everyday assistant" });
    expect(created.ok).toBe(false);
    expect(readFileSync(registryFile()).equals(before)).toBe(true);
  });
});

describe("ProjectStore — registry 의 규칙 밖 프로젝트 키 (T-214)", () => {
  const writeRegistry = (projects: Record<string, unknown>, lastProject: Record<string, string> = {}): void => {
    mkdirSync(path.join(dataDir, "state"), { recursive: true });
    writeFileSync(path.join(dataDir, "state", "projects.json"), JSON.stringify({ projects, lastProject }), "utf-8");
  };
  const readRegistryFile = (): { projects: Record<string, unknown> } =>
    JSON.parse(readFileSync(path.join(dataDir, "state", "projects.json"), "utf-8"));
  const invalidNameWarnings = (logger: InMemoryStructuredLogger) =>
    logger.snapshot().filter((e) => e.event === "projects.registry.invalid_name");

  it("S1 규칙 밖 키는 목록에서 빠지고 폴더 경로로 warn 한다 — 이름 칸은 없다 (T-370)", () => {
    writeRegistry({ ok_app: { dir: "/x/ok" }, "my-app": { dir: "/x/bad" } });
    const logger = new InMemoryStructuredLogger();
    const s = new ProjectStore({ dataDir, logger });
    expect(s.listProjectNames()).toEqual({ ok: true, value: ["ok_app"] });
    const warnings = invalidNameWarnings(logger);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ level: "warn", dir: "/x/bad" });
    expect(warnings[0]).not.toHaveProperty("project");
    expect(JSON.stringify(warnings[0])).not.toContain('"my-app"');
  });

  it("S2 같은 store 에서 여러 번 읽어도 이름당 warn 은 한 번이다", () => {
    writeRegistry({ ok_app: { dir: "/x/ok" }, "my-app": { dir: "/x/bad" } });
    const logger = new InMemoryStructuredLogger();
    const s = new ProjectStore({ dataDir, logger });
    for (let i = 0; i < 3; i += 1) s.listProjectNames();
    s.resolveBinding("cli:default");
    expect(invalidNameWarnings(logger)).toHaveLength(1);
  });

  it("S3 이름마다, store 인스턴스마다 따로 한 번씩 남긴다", () => {
    writeRegistry({ "my-app": { dir: "/x/a" }, MyApp: { dir: "/x/b" } });
    const loggerA = new InMemoryStructuredLogger();
    const loggerB = new InMemoryStructuredLogger();
    new ProjectStore({ dataDir, logger: loggerA }).listProjectNames();
    new ProjectStore({ dataDir, logger: loggerB }).listProjectNames();
    expect(invalidNameWarnings(loggerA)).toHaveLength(2);
    expect(invalidNameWarnings(loggerB)).toHaveLength(2);
    expect(invalidNameWarnings(loggerA).map((e) => e["dir"]).sort()).toEqual(["/x/a", "/x/b"]);
    for (const e of [...invalidNameWarnings(loggerA), ...invalidNameWarnings(loggerB)]) expect(e).not.toHaveProperty("project");
  });

  it("S4 목록에서 뺀 항목은 다음 저장 뒤에도 파일에 원문 그대로 남는다 (T-1627 — 예전엔 사라졌다)", () => {
    writeRegistry({ ok_app: { dir: "/x/ok" }, "my-app": { dir: "/x/bad" } });
    const s = new ProjectStore({ dataDir });
    expect(s.setBinding("cli:default", "ok_app")).toBe(true);
    const onDisk = readRegistryFile();
    expect(Object.keys(onDisk.projects).sort()).toEqual(["my-app", "ok_app"]);
    expect(onDisk.projects["my-app"]).toStrictEqual({ dir: "/x/bad" });
    expect(s.listProjectNames()).toEqual({ ok: true, value: ["ok_app"] });
  });

  it("T-1627 S4b 쓰는 길 모두(바인딩 지우기·만들기·지우기·saveRegistry)에서 이름 밖 항목이 남는다", () => {
    writeRegistry({ ok_app: { dir: "/x/ok" }, "my-app": { dir: "/x/bad" } }, { "cli:default": "ok_app" });
    const s = new ProjectStore({ dataDir });
    const kept = (): unknown => readRegistryFile().projects["my-app"];
    s.clearBinding("cli:default");
    expect(kept()).toStrictEqual({ dir: "/x/bad" });
    expect(s.createProject({ name: "daily", tone: "concise and natural." }).ok).toBe(true);
    expect(kept()).toStrictEqual({ dir: "/x/bad" });
    expect(s.deleteProject("daily").ok).toBe(true);
    expect(kept()).toStrictEqual({ dir: "/x/bad" });
    const reg = s.loadRegistry();
    if (reg.ok) s.saveRegistry(reg.value);
    expect(kept()).toStrictEqual({ dir: "/x/bad" });
    expect(registeredNames(s)).not.toContain("my-app");
  });

  it("T-1627 S4c 남기는 것은 쓰기 직전 파일의 원문이다 — 그 사이 손으로 지웠으면 다시 쓰지 않는다", () => {
    writeRegistry({ ok_app: { dir: "/x/ok" }, "my-app": { dir: "/x/bad" } });
    const s = new ProjectStore({ dataDir });
    const reg = s.loadRegistry();
    writeRegistry({ ok_app: { dir: "/x/ok" } });
    if (reg.ok) s.saveRegistry(reg.value);
    expect(Object.keys(readRegistryFile().projects)).toEqual(["ok_app"]);
  });

  it("S5 logger 없는 store 도 던지지 않고 규칙 안 이름만 돌려준다", () => {
    writeRegistry({ ok_app: { dir: "/x/ok" }, "my-app": { dir: "/x/bad" } });
    const s = new ProjectStore({ dataDir });
    expect(() => s.listProjectNames()).not.toThrow();
    expect(s.listProjectNames()).toEqual({ ok: true, value: ["ok_app"] });
  });

  it("S6 lastProject 가 목록 밖 이름이면 resolveBinding 은 undefined 다", () => {
    writeRegistry({ ok_app: { dir: "/x/ok" } }, { "cli:default": "gone" });
    expect(new ProjectStore({ dataDir }).resolveBinding("cli:default")).toBeUndefined();
  });

  it("S7 규칙 밖 키 하나가 나머지 프로젝트를 감추지 않는다", () => {
    writeRegistry({ "my-app": { dir: "/x/bad" }, ok_app: { dir: "/x/ok" }, daily: { dir: "/x/d" } });
    expect(registeredNames(new ProjectStore({ dataDir }))).toHaveLength(2);
  });
});

describe("ProjectStore — createProject 예산 (T-165)", () => {
  it("T-165 표시 언어가 en 이면 새 프로젝트의 예산이 기본값의 2배이고, ko 이면 기본값 그대로다", () => {
    const en = new ProjectStore({ dataDir, locale: "en" }).createProject({ name: "english", tone: "concise and natural." });
    const ko = new ProjectStore({ dataDir, locale: "ko" }).createProject({ name: "korean", tone: "concise and natural." });
    if (!en.ok || !ko.ok) throw new Error("setup");
    expect(en.manifest.locale).toBe("en");
    expect(ko.manifest.locale).toBe("ko");
    expect(projectBudgets(en.manifest)).toEqual({ projectMd: 40_000, todoMd: 16_000, memoryMd: 32_000 });
    expect(projectBudgets(ko.manifest)).toEqual(DEFAULT_BUDGETS);
    expect(en.manifest).not.toHaveProperty("budgets");
  });

  it("T-165 언어를 주지 않으면 기본값 그대로이고, 저장된 프로젝트는 다른 언어로 다시 열어도 만들 때의 언어를 쓴다", () => {
    const created = store.createProject({ name: "plain", tone: "concise and natural." });
    if (!created.ok) throw new Error("setup");
    expect(created.manifest).not.toHaveProperty("locale");
    expect(projectBudgets(created.manifest)).toEqual(DEFAULT_BUDGETS);
    new ProjectStore({ dataDir, locale: "en" }).createProject({ name: "kept", tone: "concise and natural." });
    const reopened = new ProjectStore({ dataDir, locale: "ko" }).loadManifest("kept");
    if (!reopened.ok) throw new Error("setup");
    expect(projectBudgets(reopened.value).memoryMd).toBe(32_000);
  });

  it("T-1420-6 en 프로젝트는 만든 직후와 로드→저장 뒤 모두 디스크에 budgets 가 없고 locale·판 4 만 있다", () => {
    const s = new ProjectStore({ dataDir, locale: "en" });
    s.createProject({ name: "roundtrip", tone: "concise and natural." });
    const read = () => JSON.parse(readFileSync(s.manifestPath("roundtrip"), "utf-8"));
    const first = read();
    expect(first).not.toHaveProperty("budgets");
    expect(first.locale).toBe("en");
    expect(first.templateVersion).toBe(4);
    const loaded = s.loadManifest("roundtrip");
    if (!loaded.ok) throw new Error(loaded.reason);
    s.saveManifest("roundtrip", loaded.value);
    const second = read();
    expect(second).not.toHaveProperty("budgets");
    expect(second.locale).toBe("en");
    expect(second.templateVersion).toBe(4);
  });

  it("T-1420-6b 언어 없이 만든 프로젝트의 디스크에는 locale 도 budgets 도 없다", () => {
    store.createProject({ name: "nolocale", tone: "concise and natural." });
    const onDisk = JSON.parse(readFileSync(store.manifestPath("nolocale"), "utf-8"));
    expect(onDisk).not.toHaveProperty("locale");
    expect(onDisk).not.toHaveProperty("budgets");
  });

  it("T-1420-5 옛 en 숫자가 든 판 3 파일은 로드되고, 옛 숫자를 무시해 기본 예산이며 template_outdated 가 나고, 읽기 전용이라 updateManifest 가 거부해 파일은 그대로다", () => {
    const s = new ProjectStore({ dataDir });
    s.createProject({ name: "legacy", tone: "concise and natural." });
    const manifestPath = s.manifestPath("legacy");
    const parsed = JSON.parse(readFileSync(manifestPath, "utf-8"));
    delete parsed.locale;
    parsed.templateVersion = 3;
    parsed.budgets = { projectMd: 40_000, todoMd: 16_000, memoryMd: 32_000, dailyLog: 16_000 };
    writeFileSync(manifestPath, JSON.stringify(parsed), "utf-8");
    const before = readFileSync(manifestPath);

    const loaded = s.loadManifest("legacy");
    if (!loaded.ok) throw new Error(loaded.reason);
    expect(loaded.readOnly?.kind).toBe("fields");
    expect(loaded.value).not.toHaveProperty("budgets");
    expect(projectBudgets(loaded.value)).toEqual(DEFAULT_BUDGETS);
    const findings = lintProject({ manifest: loaded.value, sizes: {}, currentTemplateVersion: CURRENT_TEMPLATE_VERSION });
    expect(findings.map((f) => f.kind)).toContain("template_outdated");

    const updated = s.updateManifest("legacy", (m) => ({ ...m, templateVersion: CURRENT_TEMPLATE_VERSION }));
    expect(updated.ok).toBe(false);
    expect(readFileSync(manifestPath).equals(before)).toBe(true);
  });
});

describe("ProjectStore — createProject", () => {
  it("디렉토리 구조 + 매니페스트 + 템플릿 파일 + 레지스트리 등록", () => {
    const result = store.createProject({ name: "stocks", tone: "간결하게" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.manifest.templateVersion).toBe(CURRENT_TEMPLATE_VERSION);
    // 코드 프로젝트 모드 폐지(D-A2) — 새 매니페스트에 repoPath 키 자체가 없다.
    expect("repoPath" in result.manifest).toBe(false);

    const projectMd = store.readProjectFile("stocks", "PROJECT.md");
    for (const heading of REQUIRED_PROJECT_MD_HEADINGS) {
      expect(projectMd).toContain(heading);
    }
    expect(projectMd).toContain("간결하게");
    expect(store.readProjectFile("stocks", "todo.md")).toBeDefined();
    expect(store.readProjectFile("stocks", "memory.md")).toBeDefined();
    expect(store.listProjectNames()).toEqual({ ok: true, value: ["stocks"] });

    const manifest = store.loadManifest("stocks");
    expect(manifest.ok).toBe(true);
  });

  it("중복 이름 → 실패", () => {
    expect(store.createProject({ name: "stocks", tone: "concise and natural." }).ok).toBe(true);
    const dup = store.createProject({ name: "stocks", tone: "concise and natural." });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.reason).toContain("already exists");
  });

  it("T-A28 repoPath가 남은 구 project.json도 로드되고 읽은 값에는 없으며, 읽기 전용이라 updateManifest 가 거부해 파일은 그대로다", () => {
    store.createProject({ name: "dev", tone: "concise and natural." });
    const manifestPath = store.manifestPath("dev");
    const legacy = { ...JSON.parse(readFileSync(manifestPath, "utf-8")), repoPath: "/home/u/repo" };
    writeFileSync(manifestPath, JSON.stringify(legacy), "utf-8");
    const before = readFileSync(manifestPath);

    const loaded = store.loadManifest("dev");
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.readOnly?.kind).toBe("fields");
    expect("repoPath" in loaded.value).toBe(false);

    const updated = store.updateManifest("dev", (m) => ({ ...m, templateVersion: m.templateVersion + 1 }));
    expect(updated.ok).toBe(false);
    expect(readFileSync(manifestPath).equals(before)).toBe(true);
  });

  it("CR-1 U-6: 지운 이름으로 다시 만들면 성공하고 옛 파일·상태를 이어받지 않는다 (G2)", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    writer.replaceFile("stocks", "memory.md", "PRECIOUS ARCHIVED MEMORY", "distillation");
    const stateDir = path.join(dataDir, "state", "projects", "stocks");
    mkdirSync(path.join(stateDir, "sessions"), { recursive: true });
    writeFileSync(path.join(stateDir, "sessions.json"), "{\"old\":1}", "utf-8");
    writeFileSync(path.join(stateDir, "cron.json"), "{\"version\":1,\"jobs\":[]}", "utf-8");
    writeFileSync(path.join(stateDir, "sessions", "old.jsonl"), "old line\n", "utf-8");
    expect(store.deleteProject("stocks").ok).toBe(true);
    expect(store.listProjectNames()).toEqual({ ok: true, value: [] });

    const recreate = store.createProject({ name: "stocks", tone: "다른톤" });
    expect(recreate.ok).toBe(true);
    expect(store.readProjectFile("stocks", "memory.md")).not.toContain("PRECIOUS ARCHIVED MEMORY");
    expect(existsSync(path.join(stateDir, "sessions.json"))).toBe(false);
    expect(existsSync(path.join(stateDir, "cron.json"))).toBe(false);
    expect(existsSync(path.join(stateDir, "sessions"))).toBe(false);
  });

  it("CR-2 이름 경로에 상태 폴더만 남아 있으면 거부하고 그 경로를 알린다 (OQ4)", () => {
    for (const withFile of [true, false]) {
      const name = withFile ? "left" : "left_empty";
      const stateDir = path.join(dataDir, "state", "projects", name);
      mkdirSync(stateDir, { recursive: true });
      if (withFile) writeFileSync(path.join(stateDir, "sessions.json"), "{\"old\":1}", "utf-8");
      const before = snapshotTree(stateDir);

      const result = store.createProject({ name, tone: "concise and natural." });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain(stateDir);
      expect(snapshotTree(stateDir)).toEqual(before);
      expect(existsSync(path.join(dataDir, "projects", name))).toBe(false);
      expect(registeredNames(store)).not.toContain(name);
    }
  });

  it("CR-3 CR-4 집만 남았거나 둘 다 남았으면 거부하고 남은 경로를 각각 알린다 — 옛 문구는 쓰지 않는다", () => {
    const homeOnly = path.join(dataDir, "projects", "home_only");
    mkdirSync(homeOnly, { recursive: true });
    const a = store.createProject({ name: "home_only", tone: "concise and natural." });
    expect(a.ok).toBe(false);
    if (!a.ok) {
      expect(a.reason).toContain(homeOnly);
      expect(a.reason).not.toContain("previously deleted");
    }

    const bothHome = path.join(dataDir, "projects", "both");
    const bothState = path.join(dataDir, "state", "projects", "both");
    mkdirSync(bothHome, { recursive: true });
    mkdirSync(bothState, { recursive: true });
    const b = store.createProject({ name: "both", tone: "concise and natural." });
    expect(b.ok).toBe(false);
    if (!b.ok) {
      expect(b.reason).toContain(bothHome);
      expect(b.reason).toContain(bothState);
      expect(b.reason).not.toContain("previously deleted");
    }
  });

  it("U-7: 디렉토리가 없는 정상 신규 생성은 회귀 없이 그대로 성공", () => {
    const result = store.createProject({ name: "brand_new", tone: "concise and natural." });
    expect(result.ok).toBe(true);
    expect(store.listProjectNames()).toEqual({ ok: true, value: ["brand_new"] });
  });
});

describe("ProjectStore — deleteProject (보관 이동)", () => {
  const NOW = new Date("2026-10-13T03:04:05Z");
  const archiveOf = (name: string, stamp: string): string => path.join(dataDir, "state", "archive", `${name}-${stamp}`);
  const homeOf = (name: string): string => path.join(dataDir, "projects", name);
  const stateOf = (name: string): string => path.join(dataDir, "state", "projects", name);

  /** 집과 상태 폴더 양쪽에 표식 파일이 있는 프로젝트를 만든다. */
  function seed(target: ProjectStore, name: string, mark = "mark"): void {
    expect(target.createProject({ name, tone: "concise and natural." }).ok).toBe(true);
    new PersonalLayerWriter(target).replaceFile(name, "memory.md", `${mark}-memory`, "distillation");
    mkdirSync(path.join(stateOf(name), "sessions"), { recursive: true });
    writeFileSync(path.join(stateOf(name), "sessions.json"), `{"${mark}":1}`, "utf-8");
    writeFileSync(path.join(stateOf(name), "cron.json"), `{"version":1,"jobs":[],"mark":"${mark}"}`, "utf-8");
    writeFileSync(path.join(stateOf(name), "sessions", "s1.jsonl"), `${mark} line\n`, "utf-8");
  }

  it("ST-1 U-1 WM-02 삭제하면 집과 상태 폴더가 시각이 붙은 보관 폴더로 내용 그대로 옮겨진다 (G1)", () => {
    const s = new ProjectStore({ dataDir, now: () => NOW });
    seed(s, "news");
    const homeBefore = snapshotTree(homeOf("news"));
    const stateBefore = snapshotTree(stateOf("news"));

    const result = s.deleteProject("news");

    const archive = archiveOf("news", "20261013-030405");
    expect(result).toEqual({ ok: true, archivedTo: archive, unboundKeys: [] });
    expect(snapshotTree(path.join(archive, "home"))).toEqual(homeBefore);
    expect(snapshotTree(path.join(archive, "state"))).toEqual(stateBefore);
    expect(existsSync(homeOf("news"))).toBe(false);
    expect(existsSync(stateOf("news"))).toBe(false);
    expect(s.listProjectNames()).toEqual({ ok: true, value: [] });
    // WM-02: 보관본에서도 상태는 home/ 안에 있지 않다
    const homeNames = snapshotTree(path.join(archive, "home")).map(([rel]) => rel);
    for (const banned of ["project.json", "sessions.json", "cron.json"]) {
      expect(homeNames.some((rel) => rel === banned || rel.endsWith(`/${banned}`))).toBe(false);
    }
    expect(homeNames.some((rel) => rel.startsWith("sessions/"))).toBe(false);
  });

  it("T819 지운 프로젝트에 묶여 있던 키를 돌려주고, 다른 프로젝트의 묶임은 남긴다", () => {
    const s = new ProjectStore({ dataDir, now: () => NOW });
    seed(s, "news");
    seed(s, "other");
    s.setBinding("telegram:dm:1:topic:5", "news");
    s.setBinding("cli:default", "news");
    s.setBinding("telegram:dm:1:topic:6", "other");

    const result = s.deleteProject("news");

    expect(result.ok && [...result.unboundKeys].sort()).toEqual(["cli:default", "telegram:dm:1:topic:5"]);
    expect(s.listBindings()).toEqual({ "telegram:dm:1:topic:6": "other" });
  });

  it("ST-2 보관 폴더 이름의 시각은 UTC 다 — 프로세스 시간대와 무관하다", () => {
    const s = new ProjectStore({ dataDir, now: () => new Date("2026-12-31T23:59:59Z") });
    seed(s, "news");
    expect(s.deleteProject("news")).toEqual({ ok: true, archivedTo: archiveOf("news", "20261231-235959"), unboundKeys: [] });
  });

  it("ST-3 없는 폴더는 건너뛴다 — 상태 폴더만 없음 / 집만 없음 / 둘 다 없음", () => {
    const s = new ProjectStore({ dataDir, now: () => NOW });
    seed(s, "no_state");
    rmSync(stateOf("no_state"), { recursive: true });
    seed(s, "no_home");
    rmSync(homeOf("no_home"), { recursive: true });
    seed(s, "none");
    rmSync(homeOf("none"), { recursive: true });
    rmSync(stateOf("none"), { recursive: true });

    const a = s.deleteProject("no_state");
    expect(a.ok).toBe(true);
    expect(existsSync(path.join(archiveOf("no_state", "20261013-030405"), "home"))).toBe(true);
    expect(existsSync(path.join(archiveOf("no_state", "20261013-030405"), "state"))).toBe(false);

    const b = s.deleteProject("no_home");
    expect(b.ok).toBe(true);
    expect(existsSync(path.join(archiveOf("no_home", "20261013-030405"), "state"))).toBe(true);
    expect(existsSync(path.join(archiveOf("no_home", "20261013-030405"), "home"))).toBe(false);

    // 옮길 것이 없으면 보관 폴더를 만들지 않고 archivedTo 도 없다 (D14 ③)
    expect(s.deleteProject("none")).toEqual({ ok: true, unboundKeys: [] });
    expect(existsSync(archiveOf("none", "20261013-030405"))).toBe(false);
    expect(s.listProjectNames()).toEqual({ ok: true, value: [] });
  });

  it("ST-4 시각이 다르면 같은 이름을 두 번 지워도 보관 폴더가 둘이고 서로 섞이지 않는다 (G3)", () => {
    let now = NOW;
    const s = new ProjectStore({ dataDir, now: () => now });
    seed(s, "news", "first");
    expect(s.deleteProject("news").ok).toBe(true);
    const first = archiveOf("news", "20261013-030405");
    const firstBefore = snapshotTree(first);

    seed(s, "news", "second");
    now = new Date(NOW.getTime() + 1000);
    expect(s.deleteProject("news")).toEqual({ ok: true, archivedTo: archiveOf("news", "20261013-030406"), unboundKeys: [] });

    expect(snapshotTree(first)).toEqual(firstBefore);
    expect(readdirSync(path.join(dataDir, "state", "archive")).sort()).toEqual([
      "news-20261013-030405",
      "news-20261013-030406",
    ]);
    expect(readFileSync(path.join(archiveOf("news", "20261013-030406"), "home", "memory.md"), "utf-8")).toContain(
      "second-memory",
    );
  });

  it("ST-5 같은 시각의 두 번째 삭제는 실패하고 아무것도 옮기지 않는다 — 앞의 보관본을 덮어쓰지 않는다", () => {
    const moves: string[] = [];
    const s = new ProjectStore({
      dataDir,
      now: () => NOW,
      moveDir: (from, to) => {
        moves.push(from);
        renameSync(from, to);
      },
    });
    seed(s, "news", "first");
    expect(s.deleteProject("news").ok).toBe(true);
    const firstBefore = snapshotTree(archiveOf("news", "20261013-030405"));
    seed(s, "news", "second");
    const homeBefore = snapshotTree(homeOf("news"));
    const stateBefore = snapshotTree(stateOf("news"));
    moves.length = 0;

    const again = s.deleteProject("news");

    expect(again.ok).toBe(false);
    expect(moves).toEqual([]);
    expect(snapshotTree(homeOf("news"))).toEqual(homeBefore);
    expect(snapshotTree(stateOf("news"))).toEqual(stateBefore);
    expect(s.listProjectNames()).toEqual({ ok: true, value: ["news"] });
    expect(snapshotTree(archiveOf("news", "20261013-030405"))).toEqual(firstBefore);
  });

  it("ST-6 첫 이동(상태 폴더)이 실패하면 아무것도 바뀌지 않는다", () => {
    const s = new ProjectStore({
      dataDir,
      now: () => NOW,
      moveDir: () => {
        throw new Error("boom-first");
      },
    });
    seed(s, "news");
    s.setBinding("cli:default", "news");
    const homeBefore = snapshotTree(homeOf("news"));
    const stateBefore = snapshotTree(stateOf("news"));

    const result = s.deleteProject("news");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("boom-first");
    expect(snapshotTree(homeOf("news"))).toEqual(homeBefore);
    expect(snapshotTree(stateOf("news"))).toEqual(stateBefore);
    expect(s.listProjectNames()).toEqual({ ok: true, value: ["news"] });
    expect(s.resolveBinding("cli:default")).toBe("news");
  });

  it("ST-7 두 번째 이동(집)만 실패하면 상태 폴더가 이름 경로로 돌아온다", () => {
    let calls = 0;
    const s = new ProjectStore({
      dataDir,
      now: () => NOW,
      moveDir: (from, to) => {
        calls += 1;
        if (calls === 2) throw new Error("boom-second");
        renameSync(from, to);
      },
    });
    seed(s, "news");
    s.setBinding("cli:default", "news");
    const homeBefore = snapshotTree(homeOf("news"));
    const stateBefore = snapshotTree(stateOf("news"));

    const result = s.deleteProject("news");

    expect(result.ok).toBe(false);
    expect(snapshotTree(stateOf("news"))).toEqual(stateBefore);
    expect(snapshotTree(homeOf("news"))).toEqual(homeBefore);
    expect(s.listProjectNames()).toEqual({ ok: true, value: ["news"] });
    expect(s.resolveBinding("cli:default")).toBe("news");
    const archive = archiveOf("news", "20261013-030405");
    expect(existsSync(path.join(archive, "home"))).toBe(false);
    expect(existsSync(path.join(archive, "state"))).toBe(false);
  });

  it("ST-8 되돌리기까지 실패하면 사유에 두 폴더가 지금 있는 경로가 모두 들어 있다 (G5)", () => {
    let calls = 0;
    const s = new ProjectStore({
      dataDir,
      now: () => NOW,
      moveDir: (from, to) => {
        calls += 1;
        if (calls >= 2) throw new Error("boom");
        renameSync(from, to);
      },
    });
    seed(s, "news");

    const result = s.deleteProject("news");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain(path.join(archiveOf("news", "20261013-030405"), "state"));
      expect(result.reason).toContain(homeOf("news"));
    }
    expect(s.listProjectNames()).toEqual({ ok: true, value: ["news"] });
    expect(s.createProject({ name: "news", tone: "concise and natural." }).ok).toBe(false);
  });

  it("ST-9 두 이동은 됐는데 레지스트리 쓰기가 실패하면 두 폴더가 이름 경로로 돌아온다", () => {
    const registryPath = path.join(dataDir, "state", "projects.json");
    const registryAside = path.join(dataDir, "state", "projects.json.aside");
    let calls = 0;
    const s = new ProjectStore({
      dataDir,
      now: () => NOW,
      moveDir: (from, to) => {
        calls += 1;
        renameSync(from, to);
        // 두 번째 이동 직후 레지스트리 파일 자리를 비어 있지 않은 폴더로 바꾼다 — 권한과 무관하게 쓰기가 실패한다.
        if (calls === 2) {
          renameSync(registryPath, registryAside);
          mkdirSync(path.join(registryPath, "blocker"), { recursive: true });
        }
      },
    });
    seed(s, "news");
    const homeBefore = snapshotTree(homeOf("news"));
    const stateBefore = snapshotTree(stateOf("news"));

    const result = s.deleteProject("news");

    expect(result.ok).toBe(false);
    expect(snapshotTree(homeOf("news"))).toEqual(homeBefore);
    expect(snapshotTree(stateOf("news"))).toEqual(stateBefore);
    rmSync(registryPath, { recursive: true });
    renameSync(registryAside, registryPath);
    expect(s.listProjectNames()).toEqual({ ok: true, value: ["news"] });
  });

  it("ST-10 U-3: 미등록 이름 삭제 시도 → 실패, reason에 이름 포함, 아무것도 옮기지 않는다", () => {
    let calls = 0;
    const s = new ProjectStore({ dataDir, now: () => NOW, moveDir: () => void (calls += 1) });
    const result = s.deleteProject("ghost");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("ghost");
    expect(calls).toBe(0);
    expect(existsSync(path.join(dataDir, "state", "archive"))).toBe(false);
  });

  it("ST-11 U-4: 여러 채널이 같은 프로젝트를 가리키던 lastProject는 전부 청소되고, 무관한 채널의 다른 프로젝트 바인딩은 영향받지 않는다", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    store.createProject({ name: "health", tone: "concise and natural." });
    store.setBinding("cli:default", "stocks");
    store.setBinding("telegram:dm:1", "stocks");
    store.setBinding("telegram:dm:2", "health");

    store.deleteProject("stocks");

    expect(store.resolveBinding("cli:default")).toBeUndefined();
    expect(store.resolveBinding("telegram:dm:1")).toBeUndefined();
    expect(store.resolveBinding("telegram:dm:2")).toBe("health");
  });

  it("ST-12 이동 함수를 주입하지 않은 기본 생성자도 실제로 옮긴다", () => {
    seed(store, "news");
    const result = store.deleteProject("news");
    expect(result.ok).toBe(true);
    if (!result.ok || result.archivedTo === undefined) throw new Error("expected an archive path");
    expect(result.archivedTo.startsWith(path.join(dataDir, "state", "archive", "news-"))).toBe(true);
    expect(existsSync(path.join(result.archivedTo, "home", "memory.md"))).toBe(true);
    expect(existsSync(path.join(result.archivedTo, "state", "sessions.json"))).toBe(true);
    expect(existsSync(homeOf("news"))).toBe(false);
  });
});

describe("ProjectStore — binding (D7 lastProject)", () => {
  it("바인딩 설정·조회 왕복", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    expect(store.setBinding("cli:default", "stocks")).toBe(true);
    expect(store.resolveBinding("cli:default")).toBe("stocks");
    expect(store.resolveBinding("telegram:dm:1")).toBeUndefined();
  });

  it("미등록 프로젝트 바인딩 거부", () => {
    expect(store.setBinding("cli:default", "ghost")).toBe(false);
    expect(store.resolveBinding("cli:default")).toBeUndefined();
  });

  it("레지스트리에서 삭제된 프로젝트를 가리키는 stale 바인딩 → undefined", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    store.setBinding("cli:default", "stocks");
    const reg = store.loadRegistry();
    if (reg.ok) {
      delete reg.value.projects["stocks"];
      store.saveRegistry(reg.value);
    }
    expect(store.resolveBinding("cli:default")).toBeUndefined();
  });
});

describe("ProjectStore — 바인딩 한 건 지우기·목록 (T-164 토픽)", () => {
  const ROOM = "telegram:dm:7";
  const T374 = "telegram:dm:7:topic:374";
  const T377 = "telegram:dm:7:topic:377";
  const seed = () => {
    for (const name of ["a", "b", "c"]) store.createProject({ name, tone: "concise and natural." });
    store.setBinding(ROOM, "a");
    store.setBinding(T374, "b");
    store.setBinding(T377, "a");
    store.setBinding("cli:default", "c");
  };

  it("S1 clearBinding 은 그 키 하나만 지운다", () => {
    seed();
    store.clearBinding(T374);
    expect(store.listBindings()).toEqual({ [ROOM]: "a", [T377]: "a", "cli:default": "c" });
    expect(store.listProjectNames()).toEqual({ ok: true, value: ["a", "b", "c"] });
  });

  it("S2 지운 결과는 디스크에 남는다", () => {
    seed();
    store.clearBinding(T374);
    const reopened = new ProjectStore({ dataDir });
    expect(reopened.listBindings()).toEqual({ [ROOM]: "a", [T377]: "a", "cli:default": "c" });
    expect(reopened.resolveBinding(T374)).toBeUndefined();
  });

  it("S3 없는 키를 지워도 아무것도 바뀌지 않는다", () => {
    seed();
    const before = readFileSync(path.join(dataDir, "state", "projects.json"), "utf-8");
    expect(() => store.clearBinding("telegram:dm:7:topic:999")).not.toThrow();
    expect(readFileSync(path.join(dataDir, "state", "projects.json"), "utf-8")).toBe(before);
  });

  it("S4 listBindings 는 사본이다", () => {
    seed();
    const listed = store.listBindings();
    listed[ROOM] = "c";
    delete listed[T377];
    expect(store.resolveBinding(ROOM)).toBe("a");
    expect(store.resolveBinding(T377)).toBe("a");
  });

  it("S5 토픽 키가 없는 옛 registry 도 그대로 읽힌다", () => {
    store.createProject({ name: "a", tone: "concise and natural." });
    store.setBinding(ROOM, "a");
    const reopened = new ProjectStore({ dataDir });
    expect(reopened.loadRegistry().ok).toBe(true);
    expect(reopened.resolveBinding(ROOM)).toBe("a");
    expect(reopened.listBindings()).toEqual({ [ROOM]: "a" });
  });

  it("S6 프로젝트를 지우면 그 프로젝트의 방 키·토픽 키가 함께 지워진다", () => {
    seed();
    expect(store.deleteProject("a").ok).toBe(true);
    expect(store.listBindings()).toEqual({ [T374]: "b", "cli:default": "c" });
  });
});

describe("ProjectStore — stats", () => {
  it("statProjectFile은 크기·mtime, 부재는 undefined", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    const stat = store.statProjectFile("stocks", "todo.md");
    expect(stat?.size).toBeGreaterThan(0);
    expect(store.statProjectFile("ghost", "todo.md")).toBeUndefined();
  });
});

describe("ProjectStore — Phase 2 헬퍼", () => {
  it("rewriteProjectFile은 원자적으로 교체하고 tmp 잔존이 없다", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    store.rewriteProjectFile("stocks", "PROJECT.md", "새 내용");
    expect(store.readProjectFile("stocks", "PROJECT.md")).toBe("새 내용");
    const leftover = readFileSync(path.join(store.projectDir("stocks"), "PROJECT.md"), "utf-8");
    expect(leftover).toBe("새 내용");
    expect(readdirSync(store.projectDir("stocks")).some((f) => f.includes(".tmp-"))).toBe(false);
  });

  it("snapshotFile은 현재 내용을 상태 폴더의 snapshots에 복사하고 경로 반환", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    writer.replaceFile("stocks", "memory.md", "원본 메모리", "distillation");
    const snap = store.snapshotFile("stocks", "memory.md", "recuration-2026");
    expect(snap).toBe(path.join(store.snapshotsDir("stocks"), "recuration-2026-memory.md"));
    expect(readFileSync(snap!, "utf-8")).toBe("원본 메모리");
    expect(store.snapshotFile("ghost", "memory.md", "x")).toBeUndefined();
  });

  it("C11 snapshotFile 은 원자적으로 쓴다 — 내용이 원본과 같고 스냅샷 폴더에 임시 파일이 없다 (T-1543)", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    writer.replaceFile("stocks", "memory.md", "원본 바이트 ✓", "distillation");
    const snap = store.snapshotFile("stocks", "memory.md", "atomic");
    expect(readFileSync(snap!, "utf-8")).toBe(readFileSync(path.join(store.projectDir("stocks"), "memory.md"), "utf-8"));
    expect(readdirSync(store.snapshotsDir("stocks")).some((f) => f.includes(".tmp-"))).toBe(false);
  });

  it("S1 T-1748 snapshotContent 는 디스크 내용이 아니라 받은 내용을 snapshotFile 과 같은 이름으로 쓴다", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    writer.replaceFile("stocks", "memory.md", "B", "distillation");
    const snap = store.snapshotContent("stocks", "memory.md", "pre-write-123", "A");
    expect(snap).toBe(path.join(store.snapshotsDir("stocks"), "pre-write-123-memory.md"));
    expect(readFileSync(snap, "utf-8")).toBe("A");
    expect(store.readProjectFile("stocks", "memory.md")).toBe("B");
  });

  it("S3 T-1748 snapshotContent 는 원자적으로 쓴다 — 스냅숏 폴더에 그 파일 하나뿐, 임시 파일 없음", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    store.snapshotContent("stocks", "memory.md", "atomic", "내용 ✓");
    expect(readdirSync(store.snapshotsDir("stocks"))).toEqual(["atomic-memory.md"]);
  });

  it("readUndistilledLogChunk는 maxChars를 넘기 직전 날짜에서 멈추되 첫 날은 항상 포함한다", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    for (let d = 1; d <= 4; d += 1) {
      writer.appendDailyLog("stocks", new Date(2026, 6, d), `- ${"가".repeat(100)}`);
    }
    const capped = store.readUndistilledLogChunk("stocks", new Date(2026, 6, 20), undefined, 28, 250);
    expect(capped?.fileCount).toBeLessThan(4);
    expect(capped?.fileCount).toBeGreaterThanOrEqual(1);
    const tiny = store.readUndistilledLogChunk("stocks", new Date(2026, 6, 20), undefined, 28, 1);
    expect(tiny?.fileCount).toBe(1); // 하루가 상한보다 커도 진행한다
    expect(tiny?.chunkEnd).toBe("2026-07-01");
    const unbounded = store.readUndistilledLogChunk("stocks", new Date(2026, 6, 20), undefined, 28);
    expect(unbounded?.fileCount).toBe(4);
  });

  it("R-2 undistilledLogDates 는 증류 입력이 고르는 날짜와 같다 — 빈 로그·오늘·워터마크 이하 제외, 오래된 순", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    for (const d of [2, 3, 5, 8]) writer.appendDailyLog("stocks", new Date(2026, 6, d), `- ${String(d)}`);
    writer.appendDailyLog("stocks", new Date(2026, 6, 20), "- 오늘");
    const logDir = path.join(store.projectDir("stocks"), "memory", "logs");
    writeFileSync(path.join(logDir, "2026-07-06.md"), "  \n", "utf-8");
    const until = new Date(2026, 6, 20);
    const dates = store.undistilledLogDates("stocks", until, "2026-07-02");
    expect(dates).toEqual(["2026-07-03", "2026-07-05", "2026-07-08"]);
    const chunk = store.readUndistilledLogChunk("stocks", until, "2026-07-02", 28);
    expect(chunk?.chunkStart).toBe(dates[0]);
    expect(chunk?.chunkEnd).toBe(dates[dates.length - 1]);
    expect(chunk?.fileCount).toBe(dates.length);
  });

  describe("증류 입력 후보 — readUndistilledLogChunk 가 읽는 날", () => {
    const UNTIL = new Date(2026, 6, 20);
    const day = (d: number): Date => new Date(2026, 6, d);
    const otherDir = (sub: string): string => path.join(store.projectDir("stocks"), "memory", sub);
    beforeEach(() => {
      store.createProject({ name: "stocks", tone: "concise and natural." });
    });

    it("워터마크 뒤에 로그가 없으면 읽을 날이 없다", () => {
      for (const d of [1, 2, 3]) writer.appendDailyLog("stocks", day(d), `- ${String(d)}`);
      expect((store.readUndistilledLogChunk("stocks", UNTIL, "2026-07-03", 10_000, 1e9)?.fileCount ?? 0)).toBe(0); // 07-04~07-19는 로그 없음
    });

    it("로그가 있는 날만 센다 — 8일치면 8, 40일치면 40 (상한 없음)", () => {
      for (let d = 1; d <= 8; d += 1) writer.appendDailyLog("stocks", day(d), `- ${String(d)}`);
      expect((store.readUndistilledLogChunk("stocks", UNTIL, undefined, 10_000, 1e9)?.fileCount ?? 0)).toBe(8);
      for (let d = 1; d <= 28; d += 1) writer.appendDailyLog("stocks", new Date(2026, 4, d), `- m${String(d)}`);
      for (let d = 9; d <= 12; d += 1) writer.appendDailyLog("stocks", day(d), `- ${String(d)}`);
      expect((store.readUndistilledLogChunk("stocks", UNTIL, undefined, 10_000, 1e9)?.fileCount ?? 0)).toBe(40);
    });

    it("워터마크는 초과만 센다(같은 날짜 제외·다음 날 포함), 워터마크가 없으면 전부", () => {
      for (const d of [3, 4, 5]) writer.appendDailyLog("stocks", day(d), `- ${String(d)}`);
      expect((store.readUndistilledLogChunk("stocks", UNTIL, "2026-07-03", 10_000, 1e9)?.fileCount ?? 0)).toBe(2);
      expect((store.readUndistilledLogChunk("stocks", UNTIL, undefined, 10_000, 1e9)?.fileCount ?? 0)).toBe(3);
    });

    it("until(오늘)과 같은 날짜는 세지 않고 전날은 센다", () => {
      writer.appendDailyLog("stocks", day(19), "- 어제");
      writer.appendDailyLog("stocks", day(20), "- 오늘");
      expect((store.readUndistilledLogChunk("stocks", UNTIL, undefined, 10_000, 1e9)?.fileCount ?? 0)).toBe(1);
    });

    it("memory/logs/ 밖의 날짜 파일(옛 memory/archive/ 등)은 세지 않는다 — 원본 로그는 logs/ 에만 있다 (D1)", () => {
      mkdirSync(otherDir("archive"), { recursive: true });
      writeFileSync(path.join(otherDir("archive"), "2026-07-02.md"), "# a\n- x\n", "utf-8");
      writeFileSync(path.join(store.projectDir("stocks"), "memory", "2026-07-03.md"), "# a\n- x\n", "utf-8");
      writer.appendDailyLog("stocks", day(4), "- logs/ 에만 있는 날");
      expect((store.readUndistilledLogChunk("stocks", UNTIL, undefined, 10_000, 1e9)?.fileCount ?? 0)).toBe(1);
    });

    it("내용이 비어 있는 파일(공백만)은 세지 않는다 — 증류가 건너뛰는 파일이라 신호가 영구화되지 않게", () => {
      mkdirSync(path.join(store.projectDir("stocks"), "memory", "logs"), { recursive: true });
      writeFileSync(path.join(store.projectDir("stocks"), "memory", "logs", "2026-07-02.md"), "  \n\n", "utf-8");
      writer.appendDailyLog("stocks", day(3), "- 내용 있음");
      expect((store.readUndistilledLogChunk("stocks", UNTIL, undefined, 10_000, 1e9)?.fileCount ?? 0)).toBe(1);
    });

    it("C9 증류 기록(memory/distill/)과 logs/ 안의 날짜 아닌 .md는 세지 않는다", () => {
      writer.writeDistillSummary("stocks", new Date(2026, 6, 2, 9, 0, 0), "변경 요약");
      mkdirSync(otherDir("logs"), { recursive: true });
      writeFileSync(path.join(otherDir("logs"), "notes.md"), "내용", "utf-8");
      expect((store.readUndistilledLogChunk("stocks", UNTIL, undefined, 10_000, 1e9)?.fileCount ?? 0)).toBe(0);
    });

    it("프로젝트·memory 디렉토리가 없으면 0이고 예외를 던지지 않는다", () => {
      expect((store.readUndistilledLogChunk("ghost", UNTIL, undefined, 10_000, 1e9)?.fileCount ?? 0)).toBe(0);
      rmSync(path.join(store.projectDir("stocks"), "memory"), { recursive: true, force: true });
      expect((store.readUndistilledLogChunk("stocks", UNTIL, undefined, 10_000, 1e9)?.fileCount ?? 0)).toBe(0);
    });

    it("memory/summary/ 의 일일 요약은 날짜 이름이어도 증류 후보가 아니다", () => {
      writer.writeDailySummary("stocks", day(5), "# 요약\n- 태스크 — 완료 (09:00~09:10)\n");
      expect((store.readUndistilledLogChunk("stocks", UNTIL, undefined, 10_000, 1e9)?.fileCount ?? 0)).toBe(0);
    });

    it("memory/ 바로 아래 옛 위치의 날짜 파일은 후보가 아니다 — 호환 없음 (D12)", () => {
      writeFileSync(path.join(store.projectDir("stocks"), "memory", "2026-07-05.md"), "# old\n- 옛 위치\n", "utf-8");
      expect((store.readUndistilledLogChunk("stocks", UNTIL, undefined, 10_000, 1e9)?.fileCount ?? 0)).toBe(0);
    });
  });

  describe("일일 로그·요약의 위치 — memory/logs/ · memory/summary/ (일일 요약 D1)", () => {
    const day = new Date(2026, 6, 6);
    beforeEach(() => {
      store.createProject({ name: "stocks", tone: "concise and natural." });
    });

    it("writer 로 append 한 로그를 store 가 같은 날짜로 읽고, 실제 파일은 memory/logs/<date>.md 다", () => {
      writer.appendDailyLog("stocks", day, "- 09:00 [cli] chat: \"a\" → b");
      expect(store.readDailyLog("stocks", day)).toContain("[cli] chat");
      expect(existsSync(path.join(store.projectDir("stocks"), "memory", "logs", "2026-07-06.md"))).toBe(true);
    });

    it("writeDailySummary → readDailySummary 왕복, 위치는 memory/summary/<date>.md, 다시 쓰면 교체된다", () => {
      rmSync(path.join(store.projectDir("stocks"), "memory"), { recursive: true, force: true });
      expect(store.readDailySummary("stocks", day)).toBeUndefined();
      writer.writeDailySummary("stocks", day, "첫 번째\n");
      writer.writeDailySummary("stocks", day, "두 번째\n");
      expect(store.readDailySummary("stocks", day)).toBe("두 번째\n");
      expect(existsSync(path.join(store.projectDir("stocks"), "memory", "summary", "2026-07-06.md"))).toBe(true);
    });

    describe("dailySummaryDates (T-1426)", () => {
      const at = (d: number): Date => new Date(2026, 9, d, 12, 0);
      const summaryDir = (): string => path.join(store.projectDir("stocks"), "memory", "summary");

      it("S1 since 포함·before 제외, 오래된 순", () => {
        for (const d of [24, 16, 23, 18, 20]) writer.writeDailySummary("stocks", at(d), `요약 ${String(d)}\n`);
        expect(store.dailySummaryDates("stocks", "2026-10-18", "2026-10-24")).toEqual(["2026-10-18", "2026-10-20", "2026-10-23"]);
      });

      it("S2 요약 폴더가 없으면 빈 목록, 던지지 않는다", () => {
        rmSync(summaryDir(), { recursive: true, force: true });
        expect(store.dailySummaryDates("stocks", "2026-10-01", "2026-11-01")).toEqual([]);
      });

      it("S3 YYYY-MM-DD.md 가 아닌 이름은 거른다", () => {
        mkdirSync(summaryDir(), { recursive: true });
        for (const f of ["notes.md", "2026-10-20.md.tmp", "2026-10-2.md", "2026-10-21.txt", "2026-10-22.md"]) {
          writeFileSync(path.join(summaryDir(), f), "x", "utf-8");
        }
        expect(store.dailySummaryDates("stocks", "2026-10-01", "2026-11-01")).toEqual(["2026-10-22"]);
      });

      it("S4 로그 폴더를 열지 않는다 — 로그 자리가 파일이어도, 로그 없는 날의 요약도 나온다", () => {
        writer.writeDailySummary("stocks", at(19), "a\n");
        writer.writeDailySummary("stocks", at(21), "b\n");
        const logs = path.join(store.projectDir("stocks"), "memory", "logs");
        rmSync(logs, { recursive: true, force: true });
        writeFileSync(logs, "not a dir", "utf-8");
        expect(store.dailySummaryDates("stocks", "2026-10-18", "2026-10-24")).toEqual(["2026-10-19", "2026-10-21"]);
      });

      it("S5 없음 밖의 읽기 오류는 삼키지 않고 던진다", () => {
        rmSync(summaryDir(), { recursive: true, force: true });
        mkdirSync(path.dirname(summaryDir()), { recursive: true });
        writeFileSync(summaryDir(), "not a dir", "utf-8");
        expect(() => store.dailySummaryDates("stocks", "2026-10-01", "2026-11-01")).toThrow();
      });

      it("S6 빈 범위는 빈 목록", () => {
        writer.writeDailySummary("stocks", at(20), "a\n");
        expect(store.dailySummaryDates("stocks", "2026-10-20", "2026-10-20")).toEqual([]);
      });
    });

  });

  it("saveRegistry는 원자적 쓰기 — tmp 잔존 없음 + 재로드 무결 (CT-R4)", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    store.setBinding("cli:default", "stocks"); // saveRegistry 경유
    const loaded = store.loadRegistry();
    expect(loaded.ok && loaded.value.lastProject["cli:default"]).toBe("stocks");
    expect(readdirSync(dataDir).some((f) => f.includes(".tmp-"))).toBe(false);
  });

  it("saveManifest는 distilledUntil 갱신을 영속화", () => {
    const created = store.createProject({ name: "stocks", tone: "concise and natural." });
    if (!created.ok) throw new Error("setup");
    store.saveManifest("stocks", { ...created.manifest, distilledUntil: "2026-07-05" });
    const reloaded = store.loadManifest("stocks");
    expect(reloaded.ok && reloaded.value.distilledUntil).toBe("2026-07-05");
  });

  describe("updateManifest — 한 동기 호출로 읽고 고쳐 쓴다 (T-1206)", () => {
    const manifestFile = (name: string): string => store.manifestPath(name);
    const bytes = (name: string): string => readFileSync(manifestFile(name), "utf-8");

    it("U1 갱신이 저장되고 반환값과 다시 읽은 값이 같다", () => {
      store.createProject({ name: "stocks", tone: "concise and natural." });
      const r = store.updateManifest("stocks", (m) => ({ ...m, distilledUntil: "2026-07-05" }));
      expect(r.ok && r.manifest.distilledUntil).toBe("2026-07-05");
      const reloaded = store.loadManifest("stocks");
      expect(reloaded.ok && reloaded.value.distilledUntil).toBe("2026-07-05");
    });

    it("U2 mutate 는 파일에서 새로 읽은 값을 받는다", () => {
      const created = store.createProject({ name: "stocks", tone: "concise and natural." });
      if (!created.ok) throw new Error("setup");
      const grants = [{ path: "/x", mode: "read" as const, grantedAt: "2026-07-01T00:00:00.000Z", via: "cli" }];
      store.saveManifest("stocks", { ...created.manifest, grants });
      let seen: unknown;
      store.updateManifest("stocks", (m) => ((seen = m.grants), m));
      expect(seen).toEqual(grants);
    });

    it("U3 mutate 결과가 검증에 실패하면 ok:false 이고 파일은 그대로다", () => {
      store.createProject({ name: "stocks", tone: "concise and natural." });
      const before = bytes("stocks");
      const r = store.updateManifest("stocks", (m) => ({
        ...m,
        grants: [{ path: "/x", mode: "bogus" as never, grantedAt: "t", via: "cli" }],
      }));
      expect(r.ok).toBe(false);
      expect(bytes("stocks")).toBe(before);
    });

    it("U4 저장된 파일이 손상이면 mutate 를 부르지 않고 덮어쓰지 않는다", () => {
      store.createProject({ name: "stocks", tone: "concise and natural." });
      for (const broken of ["{", JSON.stringify({ name: 3 })]) {
        writeFileSync(manifestFile("stocks"), broken);
        let calls = 0;
        const r = store.updateManifest("stocks", (m) => (calls++, { ...m, distilledUntil: "2026-07-05" }));
        expect(r.ok).toBe(false);
        expect(calls).toBe(0);
        expect(bytes("stocks")).toBe(broken);
      }
    });

    it("U5 없는 프로젝트는 ok:false 이고 아무것도 만들지 않는다", () => {
      const r = store.updateManifest("ghost", (m) => ({ ...m, distilledUntil: "2026-07-05" }));
      expect(r.ok).toBe(false);
      expect(existsSync(manifestFile("ghost"))).toBe(false);
      expect(existsSync(path.dirname(manifestFile("ghost")))).toBe(false);
    });

    it.skipIf(process.getuid?.() === 0)("U6 쓰기 IO 오류는 던지지 않고 ok:false 로 돌아온다 — 파일·임시 파일 그대로", () => {
      store.createProject({ name: "stocks", tone: "concise and natural." });
      const before = bytes("stocks");
      const dir = path.dirname(manifestFile("stocks"));
      chmodSync(dir, 0o555);
      try {
        const r = store.updateManifest("stocks", (m) => ({ ...m, distilledUntil: "2026-07-05" }));
        expect(r.ok).toBe(false);
        expect(!r.ok && r.reason.length).toBeGreaterThan(0);
      } finally {
        chmodSync(dir, 0o755);
      }
      expect(bytes("stocks")).toBe(before);
      expect(readdirSync(dir).some((f) => f.includes(".tmp-"))).toBe(false);
    });

    it("U7 같은 객체를 돌려주면 쓰지 않는다 (inode·바이트 불변)", () => {
      store.createProject({ name: "stocks", tone: "concise and natural." });
      const before = { ino: statSync(manifestFile("stocks")).ino, text: bytes("stocks") };
      const r = store.updateManifest("stocks", (m) => m);
      expect(r.ok).toBe(true);
      expect(statSync(manifestFile("stocks")).ino).toBe(before.ino);
      expect(bytes("stocks")).toBe(before.text);
    });

    it("U8 동기 호출이다 — Promise 를 돌려주지 않는다", () => {
      store.createProject({ name: "stocks", tone: "concise and natural." });
      const r: unknown = store.updateManifest("stocks", (m) => m);
      expect(r).not.toBeInstanceOf(Promise);
    });
  });

  it("readUndistilledLogChunk는 워터마크 다음날~어제만 병합 + chunkEnd 반환 (CT-R2)", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    writer.appendDailyLog("stocks", new Date(2026, 6, 3), "JUL3");
    writer.appendDailyLog("stocks", new Date(2026, 6, 4), "JUL4");
    writer.appendDailyLog("stocks", new Date(2026, 6, 5), "JUL5");
    writer.appendDailyLog("stocks", new Date(2026, 6, 6), "JUL6_TODAY");
    // until=오늘(7/6), watermark=7/3 → 7/4·7/5만
    const chunk = store.readUndistilledLogChunk("stocks", new Date(2026, 6, 6), "2026-07-03");
    expect(chunk?.logs).toContain("JUL4");
    expect(chunk?.logs).toContain("JUL5");
    expect(chunk?.logs).not.toContain("JUL3");
    expect(chunk?.logs).not.toContain("JUL6_TODAY");
    expect(chunk?.chunkEnd).toBe("2026-07-05");
  });

  it("readUndistilledLogChunk는 maxDays로 유계 — 초과분은 다음 청크 (CT-R2)", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    for (let d = 1; d <= 10; d += 1) {
      writer.appendDailyLog("stocks", new Date(2026, 6, d), `DAY${d}`);
    }
    // until=7/20, maxDays=3 → 7/1~7/3
    const first = store.readUndistilledLogChunk("stocks", new Date(2026, 6, 20), undefined, 3);
    expect(first?.chunkEnd).toBe("2026-07-03");
    expect(first?.logs).toContain("DAY3");
    expect(first?.logs).not.toContain("DAY4");
    // 워터마크를 chunkEnd로 전진하면 다음 청크가 이어진다
    const second = store.readUndistilledLogChunk("stocks", new Date(2026, 6, 20), first?.chunkEnd, 3);
    expect(second?.chunkEnd).toBe("2026-07-06");
    expect(second?.logs).toContain("DAY4");
    // 날짜 갭이 있어도 정상 동작 (7/11~7/19 파일 없음)
    const third = store.readUndistilledLogChunk("stocks", new Date(2026, 6, 20), "2026-07-06", 7);
    expect(third?.chunkEnd).toBe("2026-07-10");
    // 미증류 없으면 undefined
    expect(
      store.readUndistilledLogChunk("stocks", new Date(2026, 6, 20), "2026-07-10"),
    ).toBeUndefined();
  });

  describe("readUndistilledLogChunk — 원본 로그는 memory/logs/ 한 곳 (D1)", () => {
    const otherLog = (sub: string, date: string, text: string): void => {
      const dir = path.join(store.projectDir("stocks"), "memory", sub);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, `${date}.md`), `# ${date}\n\n${text}\n`, "utf-8");
    };

    it("C8 워터마크 이후라도 memory/logs/ 밖(옛 memory/archive/)의 로그는 읽지 않는다 — 기존 archive 읽기 테스트를 뒤집었다", () => {
      store.createProject({ name: "stocks", tone: "concise and natural." });
      otherLog("archive", "2026-07-02", "ARCHIVED_JUL2");
      writer.appendDailyLog("stocks", new Date(2026, 6, 5), "LIVE_JUL5");
      const chunk = store.readUndistilledLogChunk("stocks", new Date(2026, 6, 6), "2026-07-01");
      expect(chunk?.logs).toContain("LIVE_JUL5");
      expect(chunk?.logs).not.toContain("ARCHIVED_JUL2");
      expect(chunk).toEqual({ logs: expect.any(String), chunkStart: "2026-07-05", chunkEnd: "2026-07-05", fileCount: 1 });
    });

    it("C9 일일 요약·증류 기록은 날짜 이름이어도 읽지 않는다", () => {
      store.createProject({ name: "stocks", tone: "concise and natural." });
      writer.writeDailySummary("stocks", new Date(2026, 6, 3), "SUMMARY");
      writer.writeDistillSummary("stocks", new Date(2026, 6, 3, 9, 0, 0), "DISTILL");
      expect(store.readUndistilledLogChunk("stocks", new Date(2026, 6, 6), "2026-07-01")).toBeUndefined();
    });

    it("C10 워터마크 이하의 logs/ 로그는 읽지 않는다", () => {
      store.createProject({ name: "stocks", tone: "concise and natural." });
      writer.appendDailyLog("stocks", new Date(2026, 5, 30), "ALREADY_DISTILLED");
      writer.appendDailyLog("stocks", new Date(2026, 6, 5), "LIVE_JUL5");
      const chunk = store.readUndistilledLogChunk("stocks", new Date(2026, 6, 6), "2026-07-01");
      expect(chunk?.logs).not.toContain("ALREADY_DISTILLED");
      expect(chunk?.fileCount).toBe(1);
    });
  });
});

/**
 * `agent` 에 은퇴한 키(`bashMode`·`toolProfile`·`model`·`tone`)가 남은 옛 `project.json` 은 그대로 로드되고 쓸 수 있다 — 열린
 * 객체라서다. 벗기기·경고는 T-1731 에서 걷었다.
 */
describe("ProjectStore — agent 의 옛 키 (T-1731)", () => {
  it("manifest-agent-old-keys-open 옛 키가 든 agent 는 경고 없이 로드되고 저장할 수 있다", () => {
    const logger = new InMemoryStructuredLogger();
    const s = new ProjectStore({ dataDir, logger });
    s.createProject({ name: "p", tone: "concise and natural." });
    const manifestPath = s.manifestPath("p");
    const parsed = JSON.parse(readFileSync(manifestPath, "utf-8"));
    parsed.agent = { bashMode: "allow", toolProfile: "readonly", model: "claude-x", tone: "차분하게" };
    writeFileSync(manifestPath, JSON.stringify(parsed), "utf-8");
    const loaded = s.loadManifest("p");
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.readOnly).toBeUndefined();
    s.saveManifest("p", loaded.value);
    expect(s.loadManifest("p").ok).toBe(true);
    expect(logger.snapshot().filter((e) => e.level === "warn")).toEqual([]);
  });

  it("T1506-C25 새 프로젝트의 매니페스트는 스키마를 통과하고 agent 가 {} 다", () => {
    const s = new ProjectStore({ dataDir });
    s.createProject({ name: "fresh", tone: "concise and natural." });
    const onDisk = JSON.parse(readFileSync(s.manifestPath("fresh"), "utf-8"));
    expect(onDisk.agent).toEqual({});
    expect(s.loadManifest("fresh").ok).toBe(true);
  });
});

/**
 * 공용 구역(명세 PM-18·PM-19) — 예약 이름, 공유 폴더의 보관 이동, 공유 폴더가 있는 프로젝트 목록, `shared/` 만들기.
 * 케이스 번호는 run `20261013_agent-harness-5-shared-zone`의 합격선이다.
 */
describe("ProjectStore — 공용 구역 (PM-18·PM-19)", () => {
  const NOW = new Date("2026-10-13T03:04:05Z");
  const STAMP = "20261013-030405";
  const archiveOf = (name: string): string => path.join(dataDir, "state", "archive", `${name}-${STAMP}`);
  const homeOf = (name: string): string => path.join(dataDir, "projects", name);
  const stateOf = (name: string): string => path.join(dataDir, "state", "projects", name);
  const sharedOf = (name: string): string => path.join(dataDir, "shared", name);

  /** 프로젝트를 만들고, 에이전트의 첫 쓰기가 한 것처럼 공유 폴더에 파일을 둔다. */
  function seedShared(target: ProjectStore, name: string, mark = name): void {
    expect(target.createProject({ name, tone: "concise and natural." }).ok).toBe(true);
    mkdirSync(path.join(sharedOf(name), "summary"), { recursive: true });
    writeFileSync(path.join(sharedOf(name), "summary", "a.md"), `${mark}-shared`, "utf-8");
  }

  it("PM-19 C-50 예약 이름으로는 프로젝트를 만들 수 없다 — 대소문자 무관, 아무것도 생기지 않고 사용자 스킬은 그대로다 (R-1)", () => {
    mkdirSync(path.join(sharedOf("skills"), "x"), { recursive: true });
    writeFileSync(path.join(sharedOf("skills"), "x", "SKILL.md"), "user-skill", "utf-8");
    const before = snapshotTree(sharedOf("skills"));
    for (const name of ["skills", "Skills", "SKILLS"]) {
      const result = store.createProject({ name, tone: "concise and natural." });
      expect(result.ok, name).toBe(false);
      if (!result.ok) expect(result.reason, name).toContain("reserved");
      expect(existsSync(path.join(dataDir, "projects")), name).toBe(false);
      expect(existsSync(path.join(dataDir, "state", "projects")), name).toBe(false);
    }
    expect(store.listProjectNames()).toEqual({ ok: true, value: [] });
    expect(snapshotTree(sharedOf("skills"))).toEqual(before);
    // 비슷한 이름은 막지 않는다
    expect(store.createProject({ name: "skills2", tone: "concise and natural." }).ok).toBe(true);
  });

  it("S-OK 형식에 맞는 이름은 만든다 — 폴더 이름이 이름 그대로다 (T-206·T-208 S7)", () => {
    for (const name of ["my_proj", "app2", "a_b", "a".repeat(64)]) {
      expect(store.createProject({ name, tone: "concise and natural." }).ok, name).toBe(true);
      expect(existsSync(homeOf(name)), name).toBe(true);
    }
  });

  it("S-REJ 형식에 맞지 않는 이름은 읽을 수 있는 사유로 거부하고 빈 registry 에서는 쓸 수 있는 이름을 알려 준다 — 아무것도 생기지 않는다 (T-206·T-208 S1~S6·S8)", () => {
    const reason =
      'project name must use only lowercase letters and digits, with single "_" between them (up to 64 characters)';
    const cases: Array<[string, string]> = [
      ["MyProject", "myproject"],
      ["my proj", "my_proj"],
      ["a".repeat(65), "a".repeat(64)],
      ["!!!", "daily"],
      ["_x", "x"],
      ["x_", "x"],
      ["a__b", "a_b"],
      ["my-app", "my_app"],
      ["My", "my"],
      ["프로젝트", "daily"],
    ];
    for (const [name, suggestion] of cases) {
      const result = store.createProject({ name, tone: "concise and natural." });
      expect(result.ok, name).toBe(false);
      if (!result.ok) {
        expect(result.reason, name).toBe(`${reason} (try: ${suggestion})`);
        expect(PROJECT_ID_RE.test(suggestion), name).toBe(true);
      }
    }
    // 사유는 더 이상 "-" 를 허용 글자로 적지 않는다
    expect(reason).not.toContain('"-"');
    expect(existsSync(path.join(dataDir, "projects")), "home").toBe(false);
    expect(existsSync(path.join(dataDir, "state", "projects")), "state").toBe(false);
    expect(store.listProjectNames()).toEqual({ ok: true, value: [] });
  });

  describe("T-226 추천 이름에 남은 폴더가 있으면 추천하지 않는다", () => {
    const BASE =
      'project name must use only lowercase letters and digits, with single "_" between them (up to 64 characters)';
    const leave = (dir: string): void => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "old.md"), "left-behind", "utf-8");
    };
    const kinds: Array<[string, (name: string) => string]> = [
      ["L1 집", homeOf],
      ["L2 상태", stateOf],
      ["L3 공유", sharedOf],
    ];

    for (const [label, dirOf] of kinds) {
      it(`T-226 ${label} 폴더만 남은 이름은 추천하지 않고, 그 이름을 직접 만들어도 거부된다 (L5)`, () => {
        leave(dirOf("my"));
        const before = snapshotTree(dirOf("my"));

        const result = store.createProject({ name: "My", tone: "concise and natural." });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.reason).toBe(BASE);
        expect(store.listProjectNames()).toEqual({ ok: true, value: [] });
        expect(snapshotTree(dirOf("my"))).toEqual(before);

        // L5 — 추천이 빠진 이름은 실제로 만들 수 없는 이름이다
        const direct = store.createProject({ name: "my", tone: "concise and natural." });
        expect(direct.ok).toBe(false);
        if (!direct.ok) {
          expect(direct.reason).not.toBe(BASE);
          expect(direct.reason).toContain(dirOf("my"));
        }
        expect(snapshotTree(dirOf("my"))).toEqual(before);
      });
    }

    it("T-226 L4 세 폴더가 모두 남아도 추천하지 않는다", () => {
      for (const [, dirOf] of kinds) leave(dirOf("my"));
      const result = store.createProject({ name: "My", tone: "concise and natural." });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe(BASE);
    });

    it("T-226 L6 다른 이름에만 남은 폴더는 추천을 막지 않는다", () => {
      for (const [, dirOf] of kinds) leave(dirOf("other"));
      const result = store.createProject({ name: "My", tone: "concise and natural." });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe(`${BASE} (try: my)`);
    });

    it("T-226 L7 남은 폴더를 치우면 추천이 돌아오고 그 이름으로 만들어진다", () => {
      leave(homeOf("my"));
      const first = store.createProject({ name: "My", tone: "concise and natural." });
      expect(first.ok).toBe(false);
      if (!first.ok) expect(first.reason).toBe(BASE);

      rmSync(homeOf("my"), { recursive: true, force: true });
      const second = store.createProject({ name: "My", tone: "concise and natural." });
      expect(second.ok).toBe(false);
      if (!second.ok) expect(second.reason).toBe(`${BASE} (try: my)`);
      expect(store.createProject({ name: "my", tone: "concise and natural." }).ok).toBe(true);
    });

    it("T-226 L8 대체 후보 daily 도 남은 폴더가 있으면 추천하지 않는다", () => {
      leave(homeOf("daily"));
      const result = store.createProject({ name: "!!!", tone: "concise and natural." });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe(BASE);
    });
  });

  it("PM-19 C-51 공유 폴더만 남은 이름으로는 다시 만들 수 없다 — 옛 자료를 새 프로젝트가 물려받지 않는다 (R-12)", () => {
    mkdirSync(sharedOf("daily"), { recursive: true });
    writeFileSync(path.join(sharedOf("daily"), "old.md"), "left-behind", "utf-8");
    const before = snapshotTree(sharedOf("daily"));

    const result = store.createProject({ name: "daily", tone: "concise and natural." });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain(sharedOf("daily"));
    expect(existsSync(homeOf("daily"))).toBe(false);
    expect(existsSync(stateOf("daily"))).toBe(false);
    expect(store.listProjectNames()).toEqual({ ok: true, value: [] });
    expect(snapshotTree(sharedOf("daily"))).toEqual(before);
  });

  it("PM-19 C-52 삭제하면 공유 폴더도 보관 폴더로 내용 그대로 옮겨진다 — 다른 프로젝트의 공유 폴더와 사용자 스킬은 그대로다", () => {
    const s = new ProjectStore({ dataDir, now: () => NOW });
    seedShared(s, "daily");
    seedShared(s, "news");
    mkdirSync(path.join(sharedOf("skills"), "x"), { recursive: true });
    writeFileSync(path.join(sharedOf("skills"), "x", "SKILL.md"), "user-skill", "utf-8");
    const sharedBefore = snapshotTree(sharedOf("daily"));
    const newsBefore = snapshotTree(sharedOf("news"));
    const skillsBefore = snapshotTree(sharedOf("skills"));

    const result = s.deleteProject("daily");

    expect(result).toEqual({ ok: true, archivedTo: archiveOf("daily"), unboundKeys: [] });
    expect(existsSync(sharedOf("daily"))).toBe(false);
    expect(snapshotTree(path.join(archiveOf("daily"), "shared"))).toEqual(sharedBefore);
    expect(existsSync(path.join(archiveOf("daily"), "home"))).toBe(true);
    expect(existsSync(path.join(archiveOf("daily"), "state"))).toBe(true);
    expect(snapshotTree(sharedOf("news"))).toEqual(newsBefore);
    expect(snapshotTree(sharedOf("skills"))).toEqual(skillsBefore);
    // 이름이 풀렸다 — 같은 이름으로 다시 만들 수 있고, 새 프로젝트에는 공유 폴더가 없다.
    expect(s.createProject({ name: "daily", tone: "concise and natural." }).ok).toBe(true);
    expect(existsSync(sharedOf("daily"))).toBe(false);
  });

  it("PM-19 C-53 공유 폴더 이동이 실패하면 집·상태·공유 폴더가 원래 자리에 내용 그대로 있고 보관 폴더에 남는 것이 없다 (R-11)", () => {
    let calls = 0;
    const s = new ProjectStore({
      dataDir,
      now: () => NOW,
      moveDir: (from, to) => {
        calls += 1;
        // 순서: 상태 → 집 → 공유. 세 번째가 공유 폴더다.
        if (calls === 3) throw new Error("boom-shared");
        renameSync(from, to);
      },
    });
    seedShared(s, "daily");
    const before = { home: snapshotTree(homeOf("daily")), state: snapshotTree(stateOf("daily")), shared: snapshotTree(sharedOf("daily")) };

    const result = s.deleteProject("daily");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("boom-shared");
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(snapshotTree(homeOf("daily"))).toEqual(before.home);
    expect(snapshotTree(stateOf("daily"))).toEqual(before.state);
    expect(snapshotTree(sharedOf("daily"))).toEqual(before.shared);
    expect(existsSync(archiveOf("daily"))).toBe(false);
    expect(s.listProjectNames()).toEqual({ ok: true, value: ["daily"] });
  });

  it("PM-19 C-54 세 이동은 됐는데 레지스트리 쓰기가 실패하면 공유 폴더까지 이름 경로로 돌아온다 (R-11)", () => {
    const registryPath = path.join(dataDir, "state", "projects.json");
    const registryAside = path.join(dataDir, "state", "projects.json.aside");
    let calls = 0;
    const s = new ProjectStore({
      dataDir,
      now: () => NOW,
      moveDir: (from, to) => {
        calls += 1;
        renameSync(from, to);
        // 마지막(세 번째) 이동 직후 레지스트리 자리를 비어 있지 않은 폴더로 바꾼다 — 권한과 무관하게 쓰기가 실패한다.
        if (calls === 3) {
          renameSync(registryPath, registryAside);
          mkdirSync(path.join(registryPath, "blocker"), { recursive: true });
        }
      },
    });
    seedShared(s, "daily");
    const before = { home: snapshotTree(homeOf("daily")), state: snapshotTree(stateOf("daily")), shared: snapshotTree(sharedOf("daily")) };

    const result = s.deleteProject("daily");

    expect(result.ok).toBe(false);
    expect(snapshotTree(homeOf("daily"))).toEqual(before.home);
    expect(snapshotTree(stateOf("daily"))).toEqual(before.state);
    expect(snapshotTree(sharedOf("daily"))).toEqual(before.shared);
    expect(existsSync(path.join(archiveOf("daily"), "shared"))).toBe(false);
    rmSync(registryPath, { recursive: true });
    renameSync(registryAside, registryPath);
    expect(s.listProjectNames()).toEqual({ ok: true, value: ["daily"] });
  });

  it("C-55 공유 폴더가 없는 프로젝트의 삭제는 그대로 성공하고 보관 폴더에 shared가 생기지 않는다", () => {
    const s = new ProjectStore({ dataDir, now: () => NOW });
    expect(s.createProject({ name: "daily", tone: "concise and natural." }).ok).toBe(true);
    expect(s.deleteProject("daily")).toEqual({ ok: true, archivedTo: archiveOf("daily"), unboundKeys: [] });
    expect(existsSync(path.join(archiveOf("daily"), "home"))).toBe(true);
    expect(existsSync(path.join(archiveOf("daily"), "shared"))).toBe(false);
  });

  it("C-86 옛 레지스트리에 남은 예약 이름의 프로젝트를 지워도 사용자 스킬 폴더는 옮겨지지 않는다 (R-1)", () => {
    const s = new ProjectStore({ dataDir, now: () => NOW });
    mkdirSync(path.join(sharedOf("skills"), "x"), { recursive: true });
    writeFileSync(path.join(sharedOf("skills"), "x", "SKILL.md"), "user-skill", "utf-8");
    const skillsBefore = snapshotTree(sharedOf("skills"));
    // 예약이 생기기 전에 만들어진 프로젝트를 흉내 낸다 — 집을 만들고 레지스트리에 직접 적는다.
    mkdirSync(homeOf("skills"), { recursive: true });
    const registry = s.loadRegistry();
    if (!registry.ok) throw new Error(registry.reason);
    registry.value.projects["skills"] = { dir: homeOf("skills") };
    s.saveRegistry(registry.value);

    const result = s.deleteProject("skills");

    expect(result.ok).toBe(true);
    expect(snapshotTree(sharedOf("skills"))).toEqual(skillsBefore);
    expect(existsSync(path.join(archiveOf("skills"), "shared"))).toBe(false);
    expect(s.projectSharedDir("skills")).toBeUndefined();
  });

  it("PM-10 C-56 공유 폴더가 있는 프로젝트 목록 — 등록된 프로젝트의 폴더만, 이름순 (R-13)", () => {
    seedShared(store, "news");
    seedShared(store, "daily");
    expect(store.createProject({ name: "work", tone: "concise and natural." }).ok).toBe(true); // 공유 폴더 없음
    mkdirSync(sharedOf("skills"), { recursive: true });
    mkdirSync(sharedOf("ghost"), { recursive: true }); // 등록되지 않은 폴더
    writeFileSync(path.join(dataDir, "shared", "USER.md"), "profile", "utf-8"); // 폴더가 아닌 것
    writeFileSync(sharedOf("work"), "a file named like a project", "utf-8"); // 프로젝트 이름의 파일

    expect(store.listSharedProjects()).toEqual([
      { name: "daily", dir: sharedOf("daily") },
      { name: "news", dir: sharedOf("news") },
    ]);
  });

  it("C-56 공용 구역이 아직 없으면 빈 목록이다 — 던지지 않는다", () => {
    expect(store.createProject({ name: "daily", tone: "concise and natural." }).ok).toBe(true);
    expect(existsSync(path.join(dataDir, "shared"))).toBe(false);
    expect(store.listSharedProjects()).toEqual([]);
  });

  it("C-64 목록은 부를 때마다 디스크를 읽는다 — 첫 쓰기 뒤의 다음 호출에 나타나고, 삭제 뒤에는 빠진다", () => {
    const s = new ProjectStore({ dataDir, now: () => NOW });
    expect(s.createProject({ name: "news", tone: "concise and natural." }).ok).toBe(true);
    expect(s.listSharedProjects()).toEqual([]);
    mkdirSync(sharedOf("news"), { recursive: true });
    expect(s.listSharedProjects().map((entry) => entry.name)).toEqual(["news"]);
    expect(s.deleteProject("news").ok).toBe(true);
    expect(s.listSharedProjects()).toEqual([]);
  });

  it("PM-19 C-57 ensureSharedZone은 공용 구역 폴더만 만든다 — 두 번 불러도 되고, 프로젝트의 공유 폴더는 만들지 않는다 (R-14)", () => {
    expect(store.createProject({ name: "daily", tone: "concise and natural." }).ok).toBe(true);
    store.ensureSharedZone();
    store.ensureSharedZone();
    expect(existsSync(path.join(dataDir, "shared"))).toBe(true);
    expect(readdirSync(path.join(dataDir, "shared"))).toEqual([]);
    expect(store.sharedZoneDir()).toBe(path.join(dataDir, "shared"));
    expect(store.projectSharedDir("daily")).toBe(sharedOf("daily"));
    expect(existsSync(sharedOf("daily"))).toBe(false);
  });

  it("C-57 프로젝트를 만들어도 공유 폴더는 생기지 않는다 — 내놓을 것이 없는 프로젝트는 폴더가 없다", () => {
    store.ensureSharedZone();
    expect(store.createProject({ name: "daily", tone: "concise and natural." }).ok).toBe(true);
    expect(existsSync(sharedOf("daily"))).toBe(false);
    expect(store.listSharedProjects()).toEqual([]);
  });

  // T-1422 — `<shared_projects>` 한 줄 설명의 출처. 공유 폴더 바로 아래 폴더 이름만, 날것 그대로(정리는 core).
  describe("listSharedFolders (T-1422)", () => {
    it("PM-10 P-1 P-2 바로 아래 디렉터리 이름만 — 파일도, 하위 폴더도 없다", () => {
      seedShared(store, "daily");
      mkdirSync(path.join(sharedOf("daily"), "notes", "inner"), { recursive: true });
      writeFileSync(path.join(sharedOf("daily"), "README.md"), "x", "utf-8");
      expect(store.listSharedFolders("daily").sort()).toEqual(["notes", "summary"]);
    });

    it("P-3 공유 폴더가 없는 프로젝트·공용 구역 자체가 없음 → 빈 목록, 던지지 않는다", () => {
      expect(store.listSharedFolders("daily")).toEqual([]);
      expect(store.createProject({ name: "daily", tone: "concise and natural." }).ok).toBe(true);
      expect(store.listSharedFolders("daily")).toEqual([]);
    });

    it("P-4 예약 이름은 그 아래에 폴더가 있어도 빈 목록이다", () => {
      mkdirSync(path.join(sharedOf("skills"), "x"), { recursive: true });
      expect(store.listSharedFolders("skills")).toEqual([]);
    });

    it("P-5 숨김 폴더도 그대로 돌려준다 — 거르기는 core 의 몫이다", () => {
      seedShared(store, "daily");
      mkdirSync(path.join(sharedOf("daily"), ".hidden"));
      mkdirSync(path.join(sharedOf("daily"), "a b"));
      expect(store.listSharedFolders("daily").sort()).toEqual([".hidden", "a b", "summary"]);
    });

    it("P-6 공유 경로가 파일이면 던진다 — 없음(ENOENT)만 빈 목록이다", () => {
      expect(store.createProject({ name: "daily", tone: "concise and natural." }).ok).toBe(true);
      mkdirSync(path.join(dataDir, "shared"), { recursive: true });
      writeFileSync(sharedOf("daily"), "not a folder", "utf-8");
      expect(() => store.listSharedFolders("daily")).toThrow();
    });

    it("P-7 부를 때마다 디스크를 읽는다", () => {
      seedShared(store, "daily");
      expect(store.listSharedFolders("daily")).toEqual(["summary"]);
      mkdirSync(path.join(sharedOf("daily"), "new"));
      expect(store.listSharedFolders("daily").sort()).toEqual(["new", "summary"]);
    });
  });
});

describe("ProjectStore — 개인층 쓰기 차단 (PersonalLayerWriter 만 쓴다)", () => {
  it("C6 rewriteProjectFile 은 타입이 개인층 파일을 받지 않는다", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    // 실행하지 않는다 — @ts-expect-error 가 실제 타입 오류를 소모하는지만 typecheck 가 본다.
    const neverRun = (): void => {
      // @ts-expect-error memory.md 는 NonPersonalFileName 이 아니다
      store.rewriteProjectFile("stocks", "memory.md", "x");
      // @ts-expect-error todo.md 는 NonPersonalFileName 이 아니다
      store.rewriteProjectFile("stocks", "todo.md", "x");
    };
    expect(typeof neverRun).toBe("function");
  });

  it("PM-15 writer 를 주입받지 않은 코드는 store 로 memory.md·todo.md·memory/ 에 쓸 수 없다", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    const dir = store.projectDir("stocks");
    for (const file of ["memory.md", "todo.md"] as const) {
      const before = readFileSync(path.join(dir, file));
      expect(() => store.rewriteProjectFile("stocks", file as never, "오염")).toThrow();
      expect(readFileSync(path.join(dir, file)).equals(before)).toBe(true);
    }
    // memory/ 에 쓰는 메서드 자체가 store 에 없다
    expect("appendDailyLog" in store).toBe(false);
    expect("writeArchiveFile" in store).toBe(false);
  });

  it("C9 비개인층 관리 파일(PROJECT.md·STRUCTURE.md)은 그대로 교체된다", () => {
    store.createProject({ name: "stocks", tone: "concise and natural." });
    store.rewriteProjectFile("stocks", "PROJECT.md", "# 새 프로젝트\n");
    store.rewriteProjectFile("stocks", "STRUCTURE.md", "# 새 구조\n");
    expect(store.readProjectFile("stocks", "PROJECT.md")).toBe("# 새 프로젝트\n");
    expect(store.readProjectFile("stocks", "STRUCTURE.md")).toBe("# 새 구조\n");
  });
});

describe("ProjectStore — 이름 거부 사유의 추천 이름 (T-215)", () => {
  const R = 'project name must use only lowercase letters and digits, with single "_" between them (up to 64 characters)';
  const registryFile = () => path.join(dataDir, "state", "projects.json");
  const readRegistryText = () => (existsSync(registryFile()) ? readFileSync(registryFile(), "utf-8") : undefined);

  /** 거부가 아무것도 만들지 않았는지 — 목록·registry 파일·입력/정리 이름의 집과 상태 폴더. */
  const expectNoSideEffect = (before: { names?: ProjectNamesResult; registry: string | undefined }, names: string[]): void => {
    if (before.names) expect(store.listProjectNames()).toEqual(before.names);
    expect(readRegistryText()).toBe(before.registry);
    for (const name of names) {
      expect(existsSync(path.join(dataDir, "projects", name)), `home ${name}`).toBe(false);
      expect(existsSync(path.join(dataDir, "state", "projects", name)), `state ${name}`).toBe(false);
    }
  };

  it("T-215 N1·N1b 정리한 이름이 이미 registry 에 있으면 추천 없이 사유만", () => {
    expect(store.createProject({ name: "daily", tone: "concise and natural." }).ok).toBe(true);
    const before = { names: store.listProjectNames(), registry: readRegistryText() };
    for (const name of ["프로젝트", "!!!", "Daily!"]) {
      const result = store.createProject({ name, tone: "concise and natural." });
      expect(result.ok, name).toBe(false);
      if (!result.ok) expect(result.reason, name).toBe(R);
    }
    expectNoSideEffect(before, []);
  });

  it("T-215 N2 예약 이름으로 정리되는 입력은 이름 규칙 사유만 — 추천 없음", () => {
    const before = { names: store.listProjectNames(), registry: readRegistryText() };
    for (const name of ["skills!", "Skills-", "SKILLS "]) {
      const result = store.createProject({ name, tone: "concise and natural." });
      expect(result.ok, name).toBe(false);
      if (!result.ok) expect(result.reason, name).toBe(R);
    }
    expectNoSideEffect(before, ["skills"]);
  });

  it("T-215 N3 원래 이름이 예약 이름이면 예약 사유 그대로", () => {
    const result = store.createProject({ name: "Skills", tone: "concise and natural." });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("project name is reserved: Skills");
  });

  it("T-215 Y1 빈 registry 에서 빈 이름·한글 이름은 daily 를 추천한다", () => {
    const before = { names: store.listProjectNames(), registry: readRegistryText() };
    for (const name of ["", "프로젝트"]) {
      const result = store.createProject({ name, tone: "concise and natural." });
      expect(result.ok, name).toBe(false);
      if (!result.ok) expect(result.reason, name).toBe(`${R} (try: daily)`);
    }
    expectNoSideEffect(before, ["daily"]);
  });

  it("T-215 Y2·Y3 다른 이름만 registry 에 있으면 추천은 그대로다", () => {
    expect(store.createProject({ name: "stocks", tone: "concise and natural." }).ok).toBe(true);
    const y2 = store.createProject({ name: "My-App", tone: "concise and natural." });
    expect(y2.ok).toBe(false);
    if (!y2.ok) expect(y2.reason).toBe(`${R} (try: my_app)`);
    expect(store.createProject({ name: "daily", tone: "concise and natural." }).ok).toBe(true);
    const y3 = store.createProject({ name: "My-App", tone: "concise and natural." });
    expect(y3.ok).toBe(false);
    if (!y3.ok) expect(y3.reason).toBe(`${R} (try: my_app)`);
  });

  it("T-215 F1·F1b registry 가 파손·스키마 위반이면 던지지 않고 이름 규칙 사유만", () => {
    for (const content of ["{not json", JSON.stringify({ projects: {} })]) {
      mkdirSync(path.join(dataDir, "state"), { recursive: true });
      writeFileSync(registryFile(), content, "utf-8");
      const result = store.createProject({ name: "My-App", tone: "concise and natural." });
      expect(result.ok, content).toBe(false);
      if (!result.ok) expect(result.reason, content).toBe(R);
      expectNoSideEffect({ registry: content }, ["my_app", "My-App"]);
    }
  });

  it("T-215 F2·F2b registry 를 읽을 수 없는 IO 오류도 던지지 않고 거절한다 — 규칙 밖 이름은 이름 규칙 사유만 (T-1566)", () => {
    mkdirSync(registryFile(), { recursive: true });
    const invalid = store.createProject({ name: "My-App", tone: "concise and natural." });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.reason).toBe(R);
    const valid = store.createProject({ name: "my_app", tone: "concise and natural." });
    expect(valid.ok).toBe(false);
    if (!valid.ok) expect(valid.reason).toContain("projects.json read error:");
    expect(existsSync(path.join(registryFile(), "."))).toBe(true);
    for (const name of ["my_app", "My-App"]) {
      expect(existsSync(path.join(dataDir, "projects", name)), `home ${name}`).toBe(false);
      expect(existsSync(path.join(dataDir, "state", "projects", name)), `state ${name}`).toBe(false);
    }
  });

  it("T-215 L1 규칙 안 이름의 거부 순서는 그대로 — 이미 있으면 already exists", () => {
    expect(store.createProject({ name: "daily", tone: "concise and natural." }).ok).toBe(true);
    const result = store.createProject({ name: "daily", tone: "concise and natural." });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("project already exists: daily");
  });
});

describe("ProjectStore — 생성 거부의 구분 값 (T-440 §5 ST1~ST6)", () => {
  const INVALID =
    'project name must use only lowercase letters and digits, with single "_" between them (up to 64 characters)';
  const homeOf = (name: string): string => path.join(dataDir, "projects", name);

  it("ST1 이미 있는 이름 — 영어 사유는 그대로, refusal 은 exists", () => {
    expect(store.createProject({ name: "stocks", tone: "concise and natural." }).ok).toBe(true);
    expect(store.createProject({ name: "stocks", tone: "concise and natural." })).toEqual({
      ok: false,
      reason: "project already exists: stocks",
      refusal: { kind: "exists" },
    });
  });

  it("ST2 예약 이름 — refusal 은 reserved", () => {
    expect(store.createProject({ name: "skills", tone: "concise and natural." })).toEqual({
      ok: false,
      reason: "project name is reserved: skills",
      refusal: { kind: "reserved" },
    });
  });

  it("ST3 잘못된 이름 + 추천 이름 — refusal 에 추천이 실린다", () => {
    expect(store.createProject({ name: "My-App", tone: "concise and natural." })).toEqual({
      ok: false,
      reason: `${INVALID} (try: my_app)`,
      refusal: { kind: "invalid_name", suggestion: "my_app" },
    });
  });

  it("ST4 잘못된 이름 + 추천 없음 — suggestion 칸이 없다", () => {
    // A leftover folder at the normalized name blocks the suggestion (T-226).
    mkdirSync(homeOf("my"), { recursive: true });
    const result = store.createProject({ name: "My", tone: "concise and natural." });
    expect(result).toEqual({ ok: false, reason: INVALID, refusal: { kind: "invalid_name" } });
    if (!result.ok && result.refusal?.kind === "invalid_name") expect("suggestion" in result.refusal).toBe(false);
  });

  it("ST5 등록 안 된 이름에 폴더가 남음 — refusal 의 dirs 가 영어 사유의 경로와 같다", () => {
    mkdirSync(homeOf("old"), { recursive: true });
    expect(store.createProject({ name: "old", tone: "concise and natural." })).toEqual({
      ok: false,
      reason: `a folder is left at this project name — move or remove it first: ${homeOf("old")}`,
      refusal: { kind: "leftover", dirs: [homeOf("old")] },
    });
  });

  it("ST6 레지스트리를 읽지 못한 거부엔 refusal 이 없다", () => {
    mkdirSync(path.join(dataDir, "state"), { recursive: true });
    writeFileSync(path.join(dataDir, "state", "projects.json"), "{not json", "utf-8");
    const result = store.createProject({ name: "stocks", tone: "concise and natural." });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain("parse error");
      expect(result.refusal).toBeUndefined();
    }
  });
});

describe("ProjectStore — 새 매니페스트의 agent (T-553 L4)", () => {
  it("C-3 새 프로젝트의 매니페스트에는 model·tone 이 없고, 말투는 PROJECT.md 에 있다", () => {
    const s = new ProjectStore({ dataDir });
    s.createProject({ name: "fresh", tone: "차분하게" });
    const onDisk = JSON.parse(readFileSync(s.manifestPath("fresh"), "utf-8"));
    expect(onDisk.agent).not.toHaveProperty("model");
    expect(onDisk.agent).not.toHaveProperty("tone");
    expect(s.loadManifest("fresh").ok).toBe(true);
    expect(s.readProjectFile("fresh", "PROJECT.md")).toContain("Tone: 차분하게");
  });
});


describe("T-1617 listProjectNames — 못 읽음과 0개를 구별한다", () => {
  const registryFile = (): string => path.join(dataDir, "state", "projects.json");

  it("T-1617 B9-S1 정상 레지스트리의 두 프로젝트는 ok 와 이름순 목록", () => {
    expect(store.createProject({ name: "beta", tone: "concise and natural." }).ok).toBe(true);
    expect(store.createProject({ name: "alpha", tone: "concise and natural." }).ok).toBe(true);
    expect(store.listProjectNames()).toEqual({ ok: true, value: ["alpha", "beta"] });
  });

  it("T-1617 B9-S2 레지스트리 파일이 없으면(첫 설치) 못 읽음이 아니라 0개다", () => {
    expect(existsSync(registryFile())).toBe(false);
    expect(store.listProjectNames()).toEqual({ ok: true, value: [] });
  });

  it("T-1617 B9-S3 깨진 파일은 ok:false 이고 파일 바이트는 그대로다", () => {
    mkdirSync(path.dirname(registryFile()), { recursive: true });
    const broken = '{"projects": {"a": {"dir": "/x"}';
    writeFileSync(registryFile(), broken, "utf-8");
    const names = store.listProjectNames();
    expect(names.ok).toBe(false);
    if (!names.ok) expect(names.reason).not.toBe("");
    expect(readFileSync(registryFile(), "utf-8")).toBe(broken);
  });

  it("T-1617 B9-S4 깨진 파일에서 listSharedProjects 는 던지지 않고 빈 목록이다(지금과 같다)", () => {
    mkdirSync(path.join(dataDir, "shared", "news"), { recursive: true });
    mkdirSync(path.dirname(registryFile()), { recursive: true });
    writeFileSync(registryFile(), "{ broken", "utf-8");
    expect(store.listSharedProjects()).toEqual([]);
  });
});

/** The names of a readable registry; fails the test when the registry did not read (T-1617). */
function registeredNames(s: { listProjectNames(): ProjectNamesResult }): string[] {
  const names = s.listProjectNames();
  if (!names.ok) throw new Error(`registry did not read: ${names.reason}`);
  return names.value;
}

describe("T-1725 레지스트리·manifest 의 parse 이유는 위치만", () => {
  const sentence = (content: string): string => {
    const at = findJsonSyntaxPosition(content)!;
    return `JSON syntax error (line ${at.line}, column ${at.column})`;
  };

  it.each(BROKEN_JSON_WITH_MARK)("T-1725 projects.json — %s", (_name, content) => {
    mkdirSync(path.join(dataDir, "state"), { recursive: true });
    writeFileSync(path.join(dataDir, "state", "projects.json"), content, "utf-8");
    const logger = new InMemoryStructuredLogger();
    const logged = new ProjectStore({ dataDir, logger });
    const [loaded, names] = withQuotingJsonParser(() => [logged.loadRegistry(), logged.listProjectNames()]);
    const expected = { ok: false, reason: `projects.json parse error: ${sentence(content)}` };
    expect(loaded).toStrictEqual(expected);
    expect(names).toMatchObject(expected);
    expect(logger.snapshot().find((e) => e.event === "projects.registry.unreadable")).toMatchObject({ kind: "parse" });
    expect(JSON.stringify([loaded, names, logger.snapshot()])).not.toContain(JSON_MARK);
  });

  it.each(BROKEN_JSON_WITH_MARK)("T-1725 project.json — %s", (_name, content) => {
    const logger = new InMemoryStructuredLogger();
    const logged = new ProjectStore({ dataDir, logger });
    expect(logged.createProject({ name: "alpha", tone: "plain." }).ok).toBe(true);
    const file = logged.manifestPath("alpha");
    writeFileSync(file, content, "utf-8");
    const [loaded, updated] = withQuotingJsonParser(() => [
      logged.loadManifest("alpha"),
      logged.updateManifest("alpha", (manifest) => manifest),
    ]);
    const expected = { ok: false, reason: `project.json parse error: ${sentence(content)}` };
    expect(loaded).toStrictEqual(expected);
    expect(updated).toStrictEqual(expected);
    expect(JSON.stringify([loaded, updated, logger.snapshot()])).not.toContain(JSON_MARK);
    expect(readFileSync(file, "utf-8")).toBe(content);
  });
});

describe("ProjectStore — 프로젝트 상태 폴더의 권한 (T-2330)", () => {
  // The usual umask, whatever the runner has: under 077 the folder would be owner-only by itself.
  let umask: number;
  beforeEach(() => {
    umask = process.umask(0o022);
  });
  afterEach(() => {
    process.umask(umask);
  });

  const statesDir = () => path.join(dataDir, "state", "projects");
  const mode = () => statSync(statesDir()).mode & 0o777;

  it("WG-40 프로젝트를 만들면 state/projects 가 소유자 전용이다", () => {
    expect(store.createProject({ name: "one", tone: "calm" }).ok).toBe(true);
    expect(mode()).toBe(0o700);
    expect(store.createProject({ name: "two", tone: "calm" }).ok).toBe(true);
    expect(mode()).toBe(0o700);
  });

  it("WG-41 그 폴더에는 권한 경고가 없고, 755 로 넓히면 경고가 있다", async () => {
    store.createProject({ name: "one", tone: "calm" });
    const warnings = async () => {
      const paths = { stateDir: path.join(dataDir, "state"), configPath: path.join(dataDir, "none.json"), sessionsDir: statesDir() };
      return (await checkFsPermissions(paths, "en")).filter((f) => f.checkId === "fs.sessions-dir-permissions");
    };
    expect(await warnings()).toHaveLength(0);
    chmodSync(statesDir(), 0o755);
    expect(await warnings()).toHaveLength(1);
  });
});

describe("데이터 폴더를 처음 만드는 자리 — 프로젝트·공유 구역 (T-2337)", () => {
  const mode = (p: string) => (statSync(p).mode & 0o777).toString(8);
  let umask: number;
  beforeEach(() => {
    umask = process.umask();
  });
  afterEach(() => {
    process.umask(umask);
  });

  it.each([0o022, 0o002])("SA-14·SA-15 umask %o — 만든 폴더는 700, 있던 폴더는 그대로", (mask) => {
    process.umask(mask);
    chmodSync(dataDir, 0o755);
    const made = path.join(dataDir, "by-project");
    expect(new ProjectStore({ dataDir: made }).createProject({ name: "one", tone: "calm" }).ok).toBe(true);
    expect([dataDir, made, path.join(made, "projects"), path.join(made, "state")].map(mode)).toEqual(["755", "700", "700", "700"]);
    const zone = path.join(dataDir, "by-zone");
    new ProjectStore({ dataDir: zone }).ensureSharedZone();
    expect([zone, path.join(zone, "shared")].map(mode)).toEqual(["700", "700"]);
  });
});
