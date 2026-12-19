/**
 * T-1566 — `projects.json` 을 열 수 없어도(권한·폴더) 파손과 같은 길이다: 던지지 않고 `{ok:false}`, 쓰기는 거절, 사건당 한 번
 * 알린다. fs 오류가 아닌 예외는 그대로 던진다. root 로 돌아도 막히도록 폴더 배치를 주 상황으로 쓰고, 권한 상황만 root 에서 건너뛴다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectStore } from "../../../src/platform/projects/store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

let dataDir: string;
let store: ProjectStore;

beforeEach(() => {
  dataDir = makeTempDir("sponge-registry-io-");
  store = new ProjectStore({ dataDir });
});
afterEach(() => cleanupDir(dataDir));

const asRoot = process.getuid?.() === 0;
const REGISTRY = JSON.stringify({
  projects: { secretname: { dir: "/x/secretname" } },
  lastProject: { "cli:default": "secretname" },
});
const stateDir = (): string => path.join(dataDir, "state");
const registryFile = (): string => path.join(stateDir(), "projects.json");

/** 파일 자리에 폴더 — EISDIR. */
function folderAtRegistry(): void {
  fs.mkdirSync(registryFile(), { recursive: true });
}

/** 부모 폴더 자리에 파일 — ENOTDIR. */
function fileAtStateDir(): void {
  fs.writeFileSync(stateDir(), "not a folder", "utf-8");
}

/** 읽기 권한을 뺀 정상 파일 — EACCES. 끝나면 권한을 되돌린다. */
function withoutPermission(run: () => void): void {
  fs.mkdirSync(stateDir(), { recursive: true });
  fs.writeFileSync(registryFile(), REGISTRY, "utf-8");
  fs.chmodSync(registryFile(), 0o000);
  try {
    run();
  } finally {
    fs.chmodSync(registryFile(), 0o600);
  }
}

function watched() {
  const logger = new InMemoryStructuredLogger();
  const kinds: string[] = [];
  const watchedStore = new ProjectStore({ dataDir, logger, onRegistryUnreadable: (kind) => kinds.push(kind) });
  return {
    store: watchedStore,
    kinds,
    entries: () => logger.snapshot(),
    warns: () => logger.snapshot().filter((entry) => entry.event === "projects.registry.unreadable"),
  };
}

function expectReadError(): void {
  const result = store.loadRegistry();
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.reason.startsWith("projects.json read error:")).toBe(true);
  // 종류·code 는 store 안에서만 쓴다 — 돌려주는 모양은 파손과 같다.
  expect(Object.keys(result).sort()).toEqual(["ok", "reason"]);
}

/** 네 가지 쓰기 호출이 모두 던지지 않고 거절한다. */
function expectWritesRefused(): void {
  expect(store.setBinding("cli:default", "secretname")).toBe(false);
  expect(() => store.clearBinding("cli:default")).not.toThrow();
  const created = store.createProject({ name: "my_app", tone: "concise and natural." });
  expect(created.ok).toBe(false);
  if (!created.ok) expect(created.reason).toContain("projects.json read error:");
  expect(store.deleteProject("secretname").ok).toBe(false);
}

/** 그 이름의 홈·상태 폴더가 없다. */
function expectNoProjectFolders(name: string): void {
  expect(fs.existsSync(path.join(dataDir, "projects", name))).toBe(false);
  expect(fs.existsSync(path.join(stateDir(), "projects", name))).toBe(false);
}

describe("ProjectStore — 열 수 없는 registry (T-1566)", () => {
  it("IO1 파일 자리에 폴더 — loadRegistry 는 던지지 않고 {ok:false}", () => {
    folderAtRegistry();
    expectReadError();
  });

  it("IO2 부모 폴더 자리에 파일 — loadRegistry 는 던지지 않고 {ok:false}", () => {
    fileAtStateDir();
    expectReadError();
  });

  it.skipIf(asRoot)("IO3 읽기 권한이 없으면 loadRegistry 는 던지지 않고 {ok:false}", () => {
    withoutPermission(expectReadError);
  });

  it("파일이 없으면 지금처럼 빈 레지스트리 — 콜백·warn 없음", () => {
    const { store: s, kinds, entries } = watched();
    expect(s.loadRegistry().ok).toBe(true);
    expect(kinds).toEqual([]);
    expect(entries()).toEqual([]);
  });

  describe.each([
    ["파일 자리에 폴더", folderAtRegistry],
    ["부모 자리에 파일", fileAtStateDir],
  ])("%s", (_label, arrange) => {
    beforeEach(arrange);

    it("W1 목록·바인딩 조회는 빈 값이고 이름을 제안하지 않는다", () => {
      expect(store.listProjectNames()).toMatchObject({ ok: false });
      expect(store.resolveBinding("cli:default")).toBeUndefined();
      expect(store.listBindings()).toEqual({});
      expect(store.suggestName("My-App")).toBeUndefined();
    });

    it("규칙 안 이름의 생성은 읽기 실패 사유로 거절하고 폴더를 만들지 않는다", () => {
      const created = store.createProject({ name: "my_app", tone: "concise and natural." });
      expect(created.ok).toBe(false);
      if (!created.ok) expect(created.reason).toContain("projects.json read error:");
      expectNoProjectFolders("my_app");
    });

    it("규칙 밖 이름의 생성은 이름 규칙 사유만 — 추천 이름이 없다", () => {
      const created = store.createProject({ name: "My-App", tone: "concise and natural." });
      expect(created.ok).toBe(false);
      if (!created.ok) {
        expect(created.refusal).toEqual({ kind: "invalid_name" });
        expect(created.reason).not.toContain("try:");
      }
      expectNoProjectFolders("My-App");
      expectNoProjectFolders("my_app");
    });
  });

  it("W1 파일 자리에 폴더 — 쓰기는 모두 거절하고 파일 자리는 빈 폴더 그대로다", () => {
    folderAtRegistry();
    expectWritesRefused();
    expect(fs.statSync(registryFile()).isDirectory()).toBe(true);
    expect(fs.readdirSync(registryFile())).toEqual([]);
    expectNoProjectFolders("my_app");
  });

  it.skipIf(asRoot)("W1 읽기 권한 없음 — 쓰기를 거절하고 파일 바이트는 그대로다", () => {
    withoutPermission(expectWritesRefused);
    expect(fs.readFileSync(registryFile(), "utf-8")).toBe(REGISTRY);
    expectNoProjectFolders("my_app");
  });

  it.each([
    ["code 없음", new Error("boom")],
    ["code 가 문자열이 아님", Object.assign(new Error("boom"), { code: 42 })],
  ])("W2 fs 오류가 아닌 예외(%s)는 그대로 던지고 알리지 않는다", (_label, bug) => {
    const { store: s, kinds, entries } = watched();
    const spy = vi.spyOn(fs, "readFileSync").mockImplementation(() => {
      throw bug;
    });
    let thrown: unknown;
    try {
      s.loadRegistry();
    } catch (error) {
      thrown = error;
    } finally {
      spy.mockRestore();
    }
    expect(thrown).toBe(bug);
    expect(kinds).toEqual([]);
    expect(entries()).toEqual([]);
  });

  it("W3 warn 에는 kind 와 errno code 만 있다 — 오류 문구·경로가 없다 (A-06)", () => {
    const { store: s, warns } = watched();
    folderAtRegistry();
    s.loadRegistry();
    expect(warns()).toHaveLength(1);
    const logged = JSON.stringify(warns());
    expect(logged).toContain('"kind":"io"');
    expect(logged).toContain('"code":"EISDIR"');
    expect(logged).not.toContain("illegal operation");
    expect(logged).not.toContain(dataDir);
  });

  it.skipIf(asRoot)("W3 권한 없음의 warn 은 EACCES 이고 프로젝트 이름·문구가 없다 (A-06)", () => {
    const { store: s, warns } = watched();
    withoutPermission(() => void s.loadRegistry());
    expect(warns()).toHaveLength(1);
    const logged = JSON.stringify(warns());
    expect(logged).toContain('"code":"EACCES"');
    expect(logged).not.toContain("permission denied");
    expect(logged).not.toContain("secretname");
    expect(logged).not.toContain(dataDir);
  });

  it("W4 여러 읽기에서 만나도 사건당 한 번, kind io", () => {
    const { store: s, kinds, warns } = watched();
    folderAtRegistry();
    s.loadRegistry();
    s.listProjectNames();
    s.resolveBinding("cli:default");
    s.loadRegistry();
    expect(kinds).toEqual(["io"]);
    expect(warns()).toHaveLength(1);
  });

  it("W4 열 수 없음 → 복구 → 다시 열 수 없음 이면 두 번 알린다", () => {
    const { store: s, kinds } = watched();
    folderAtRegistry();
    expect(s.registryUnreadable()).toBe(true);
    fs.rmdirSync(registryFile());
    fs.writeFileSync(registryFile(), JSON.stringify({ projects: {}, lastProject: {} }), "utf-8");
    expect(s.registryUnreadable()).toBe(false);
    fs.rmSync(registryFile());
    folderAtRegistry();
    expect(s.registryUnreadable()).toBe(true);
    expect(kinds).toEqual(["io", "io"]);
  });

  it("W4 읽힘 없이 파손에서 열 수 없음으로 바뀌면 같은 사건이다", () => {
    const { store: s, kinds } = watched();
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.writeFileSync(registryFile(), "{ broken", "utf-8");
    s.loadRegistry();
    fs.rmSync(registryFile());
    folderAtRegistry();
    s.loadRegistry();
    expect(kinds).toEqual(["parse"]);
  });

  it("W4 파손·스키마·열 수 없음의 warn 은 같은 이벤트이고 kind 만 다르다", () => {
    const { store: s, warns } = watched();
    const good = JSON.stringify({ projects: {}, lastProject: {} });
    fs.mkdirSync(stateDir(), { recursive: true });
    for (const content of ["{ broken", JSON.stringify({ projects: {} })]) {
      fs.writeFileSync(registryFile(), content, "utf-8");
      s.loadRegistry();
      fs.writeFileSync(registryFile(), good, "utf-8");
      s.loadRegistry();
    }
    fs.rmSync(registryFile());
    folderAtRegistry();
    s.loadRegistry();
    const logged = JSON.stringify(warns());
    expect(warns()).toHaveLength(3);
    expect(logged.match(/"kind":"[a-z]+"/g)).toEqual(['"kind":"parse"', '"kind":"schema"', '"kind":"io"']);
    expect(logged.match(/"code":/g)).toHaveLength(1);
  });

  it("W4 콜백 없이 만든 store 도 던지지 않는다", () => {
    folderAtRegistry();
    expect(() => store.listProjectNames()).not.toThrow();
    expect(store.registryUnreadable()).toBe(true);
  });
});
