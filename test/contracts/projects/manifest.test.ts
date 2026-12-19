import { describe, expect, it } from "vitest";
import {
  CURRENT_TEMPLATE_VERSION,
  DEFAULT_BUDGETS,
  MAX_PROJECT_ID_LENGTH,
  PROJECT_ID_RE,
  projectBudgets,
  validateProjectManifest,
} from "../../../src/contracts/projects/manifest.js";
import { validateProjectRegistry } from "../../../src/contracts/projects/registry.js";
import { lintProject } from "../../../src/core/projects/lint.js";

describe("템플릿 판", () => {
  const manifest = (templateVersion: number) => ({
    name: "daily",
    createdAt: "2026-10-11T00:00:00.000Z",
    templateVersion,
    agent: {},
  });
  const outdated = (templateVersion: number): boolean =>
    lintProject({ manifest: manifest(templateVersion), sizes: {}, currentTemplateVersion: CURRENT_TEMPLATE_VERSION }).some(
      (finding) => finding.kind === "template_outdated",
    );

  it("J2 낮은 판의 매니페스트도 읽히고 건강 신호로만 드러난다 — 판 4이면 신호가 없다", () => {
    expect(validateProjectManifest(manifest(2)).ok).toBe(true);
    expect(validateProjectManifest(manifest(3)).ok).toBe(true);
    expect(outdated(2)).toBe(true);
    expect(outdated(3)).toBe(true);
    expect(outdated(4)).toBe(false);
  });
});

/** 예산은 저장하지 않고 만들 때의 언어로 구한다 (T-1420). */
describe("projectBudgets · locale", () => {
  const valid = {
    name: "daily",
    createdAt: "2026-11-21T00:00:00.000Z",
    templateVersion: CURRENT_TEMPLATE_VERSION,
    agent: {},
  };
  it("T-1420-1 en 은 기본값의 2배, ko 와 언어 없음은 기본값이고, 결과를 고쳐도 DEFAULT_BUDGETS 는 그대로다", () => {
    expect(projectBudgets({ locale: "en" })).toEqual({ projectMd: 40_000, todoMd: 16_000, memoryMd: 32_000 });
    expect(projectBudgets({ locale: "ko" })).toEqual(DEFAULT_BUDGETS);
    const plain = projectBudgets({});
    expect(plain).toEqual(DEFAULT_BUDGETS);
    const snapshot = { ...DEFAULT_BUDGETS };
    plain.memoryMd = 1;
    expect(DEFAULT_BUDGETS).toEqual(snapshot);
  });

  it.each([["모르는 언어", "xx"], ["숫자", 1]])("T-1420-3 locale 이 %s 면 거부된다", (_label, locale) => {
    expect(validateProjectManifest({ ...valid, locale }).ok).toBe(false);
  });

  it("T-1420-4 budgets 도 locale 도 없는 매니페스트가 읽히고 예산은 기본값이다", () => {
    const result = validateProjectManifest(valid);
    expect(result.ok).toBe(true);
    if (result.ok) expect(projectBudgets(result.value)).toEqual(DEFAULT_BUDGETS);
  });
});

/** 은퇴한 키는 더 이상 벗기지 않는다 (T-1731) — 스키마가 판정한다. */
describe("validateProjectManifest — 은퇴한 키 (T-1731)", () => {
  const valid = {
    name: "daily",
    createdAt: "2026-09-24T00:00:00.000Z",
    templateVersion: 1,
    agent: {},
  };

  it.each([["repoPath", "/r"], ["budgets", { projectMd: 1, todoMd: 1, memoryMd: 1 }]])(
    "manifest-retired-top-keys-newer 최상위 %s 가 남은 파일은 더 새 파일처럼 읽기 전용으로 읽힌다",
    (key, value) => {
      const result = validateProjectManifest({ ...valid, [key]: value });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.readOnly).toEqual({ kind: "fields", paths: [`/${key}`] });
      expect(key in result.value).toBe(false);
    },
  );

  it.each(["bashMode", "toolProfile", "model", "tone"])(
    "manifest-agent-old-keys-open agent.%s 가 남은 파일은 쓰기 가능한 값으로 읽힌다 — agent 는 열린 객체",
    (key) => {
      const result = validateProjectManifest({ ...valid, agent: { [key]: "x" } });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.readOnly).toBeUndefined();
    },
  );

  it("T-A27 T-1542 다른 모르는 키는 쓰기 가능한 값으로 통과하지 않는다 — 읽기 전용(readOnly)", () => {
    const result = validateProjectManifest({ ...valid, foo: 1 });
    expect(result.ok && result.readOnly?.kind).toBe("fields");
  });
});

describe("프로젝트 이름 규칙 — 원본 하나, 판정이 모두 같다 (T-208 P1~P14)", () => {
  const table: Array<[string, boolean]> = [
    ["a", true],
    ["0", true],
    ["app2", true],
    ["my_app", true],
    ["a_b_c", true],
    ["a".repeat(64), true],
    ["a".repeat(65), false],
    ["", false],
    ["_x", false],
    ["x_", false],
    ["a__b", false],
    ["my-app", false],
    ["My", false],
    ["a b", false],
    ["ab\n", false],
    ["프로젝트", false],
    ["ä", false],
  ];
  const manifestOf = (name: string) => ({
    name,
    createdAt: "2026-10-27T00:00:00.000Z",
    templateVersion: CURRENT_TEMPLATE_VERSION,
    agent: {},
  });

  it("PROJECT_ID_RE · manifest name · registry lastProject 값이 표대로 판정한다", () => {
    for (const [name, allowed] of table) {
      expect(PROJECT_ID_RE.test(name), `re ${JSON.stringify(name)}`).toBe(allowed);
      expect(validateProjectManifest(manifestOf(name)).ok, `manifest ${JSON.stringify(name)}`).toBe(allowed);
      const last = { projects: {}, lastProject: { "cli:default": name } };
      expect(validateProjectRegistry(last).ok, `lastProject ${JSON.stringify(name)}`).toBe(allowed);
    }
  });

  it("C1 규칙 안 키만 있으면 그대로 남고 invalidEntries 는 비어 있다", () => {
    const result = validateProjectRegistry({ projects: { ok_app: { dir: "/a" }, daily: { dir: "/d" } }, lastProject: {} });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.keys(result.value.projects).sort()).toEqual(["daily", "ok_app"]);
    expect(result.invalidEntries).toEqual([]);
  });

  const mixed = () => ({
    projects: {
      ok_app: { dir: "/a" },
      "my-app": { dir: "/m" },
      MyApp: { dir: "/M" },
      ".hidden": { dir: "/h" },
    },
    lastProject: {},
  });

  it("C2 섞인 registry 는 규칙 안 키만 남기고 규칙 밖 키는 폴더와 함께 따로 돌려준다", () => {
    const result = validateProjectRegistry(mixed());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.keys(result.value.projects)).toEqual(["ok_app"]);
    expect([...result.invalidEntries].sort((a, b) => a.name.localeCompare(b.name))).toEqual(
      [
        { name: ".hidden", dir: "/h" },
        { name: "my-app", dir: "/m" },
        { name: "MyApp", dir: "/M" },
      ].sort((a, b) => a.name.localeCompare(b.name)),
    );
  });

  it("R1 registry 의 규칙 밖 프로젝트 키는 그 항목만 빠지고 파일 전체를 거부하지 않는다 (C3)", () => {
    const result = validateProjectRegistry({ projects: { "my-app": { dir: "/x" } }, lastProject: {} });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.projects).toEqual({});
    expect(result.invalidEntries).toEqual([{ name: "my-app", dir: "/x" }]);
  });

  it("C4·C5 깨진 값은 키가 규칙 안이든 밖이든 실패한다", () => {
    expect(validateProjectRegistry({ projects: { "my-app": 42 }, lastProject: {} }).ok).toBe(false);
    expect(validateProjectRegistry({ projects: { ok_app: 42 }, lastProject: {} }).ok).toBe(false);
  });

  it("C6 lastProject 가 규칙 밖 이름이면 지금처럼 실패한다", () => {
    expect(
      validateProjectRegistry({ projects: { "my-app": { dir: "/x" } }, lastProject: { "cli:default": "my-app" } }).ok,
    ).toBe(false);
  });

  it("C7 입력 객체를 바꾸지 않는다", () => {
    const input = mixed();
    validateProjectRegistry(input);
    expect(Object.keys(input.projects)).toHaveLength(4);
  });

  it("R2·R3 registry lastProject 값에는 새 규칙이 적용된다", () => {
    expect(validateProjectRegistry({ projects: { crawl: { dir: "/x" } }, lastProject: { "cli:default": "my-app" } }).ok).toBe(false);
    expect(validateProjectRegistry({ projects: { my_app: { dir: "/x" } }, lastProject: { "cli:default": "my_app" } }).ok).toBe(true);
  });

  it("길이 상한은 원본 상수와 같다", () => {
    expect(MAX_PROJECT_ID_LENGTH).toBe(64);
    expect(PROJECT_ID_RE.test("a".repeat(MAX_PROJECT_ID_LENGTH))).toBe(true);
    expect(PROJECT_ID_RE.test("a".repeat(MAX_PROJECT_ID_LENGTH + 1))).toBe(false);
  });
});

describe("projects.json 의 더 새 모양 (T-1542)", () => {
  it("T-1542 최상위 모르는 칸이면 그 칸만 빼고 읽고 readOnly 로 표시한다", () => {
    const registry = { projects: { ok_app: { dir: "/a" } }, lastProject: {} };
    const result = validateProjectRegistry({ ...registry, futureField: 1 });
    expect(result).toEqual({ ok: true, value: registry, invalidEntries: [], readOnly: { kind: "fields", paths: ["/futureField"] } });
  });

  it("T-1542 항목 안 모르는 칸이면 못 읽음 + newer — 항목을 제한하는 칸을 빼고 읽지 않는다", () => {
    const result = validateProjectRegistry({ projects: { ok_app: { dir: "/a", futureField: 1 } }, lastProject: {} });
    expect(result.ok).toBe(false);
    expect(!result.ok ? result.newer : undefined).toEqual({ kind: "fields", paths: ["/projects/ok_app/futureField"] });
  });

  it("T-1542 모르는 칸 + 진짜 불일치는 newer 가 아닌 못 읽음", () => {
    const result = validateProjectRegistry({ projects: { ok_app: { dir: 5 } }, lastProject: {}, futureField: 1 });
    expect(result.ok).toBe(false);
    expect(!result.ok ? result.newer : "x").toBeUndefined();
  });
});

/** 판 판정을 모양보다 먼저 하게 바꾼 뒤에도 지금 스키마의 결과는 전체가 그대로다 — 값은 바꾸기 전 코드에서 얻었다. */
describe("지금 스키마의 읽기 결과는 그대로다 (T-1766)", () => {
  const manifest = { name: "daily", createdAt: "2026-11-21T00:00:00.000Z", templateVersion: 4, agent: {} };
  const grant = { path: "/x", mode: "read", grantedAt: "2026-11-26T00:00:00Z", via: "cli" };
  const versionNewer = { kind: "version", found: 2, known: 1 };

  it.each<[string, unknown, unknown]>([
    ["projects 없음", { lastProject: {} }, { ok: false, reason: "/projects: Expected required property" }],
    [
      "dir 이 숫자",
      { projects: { daily: { dir: 1 } }, lastProject: {} },
      { ok: false, reason: "/projects/daily/dir: Expected string" },
    ],
    [
      "항목 안 모르는 칸",
      { projects: { daily: { dir: "/x", extra: 1 } }, lastProject: {} },
      {
        ok: false,
        reason: "/projects/daily/extra: Unexpected property",
        newer: { kind: "fields", paths: ["/projects/daily/extra"] },
      },
    ],
    ["판 2", { version: 2, projects: {}, lastProject: {} }, { ok: false, reason: "/version: Expected 1", newer: versionNewer }],
  ])("T-1766 RG-6 registry %s", (_label, raw, expected) => {
    expect(validateProjectRegistry(raw)).toStrictEqual(expected);
  });

  it.each<[string, unknown, unknown]>([
    [
      "name 없음",
      { createdAt: manifest.createdAt, templateVersion: 4, agent: {} },
      { ok: false, reason: "/name: Expected required property" },
    ],
    [
      "모르는 grant mode",
      { ...manifest, grants: [{ ...grant, mode: "execute" }] },
      { ok: false, reason: "/grants/0/mode: Expected union value" },
    ],
    [
      "항목 안 모르는 칸",
      { ...manifest, grants: [{ ...grant, expiresAt: 1 }] },
      {
        ok: false,
        reason: "/grants/0/expiresAt: Unexpected property",
        newer: { kind: "fields", paths: ["/grants/0/expiresAt"] },
      },
    ],
    ["판 2", { ...manifest, version: 2 }, { ok: false, reason: "/version: Expected 1", newer: versionNewer }],
  ])("T-1766 RG-6 manifest %s", (_label, raw, expected) => {
    expect(validateProjectManifest(raw)).toStrictEqual(expected);
  });

  it("T-1766 RG-7 최상위 모르는 칸 — registry 는 규칙 밖 이름과 readOnly 를 함께, manifest 는 그 칸을 뺀 값과 readOnly 를 낸다", () => {
    const readOnly = { kind: "fields", paths: ["/future"] };
    expect(
      validateProjectRegistry({ projects: { daily: { dir: "/x" }, "my-app": { dir: "/y" } }, lastProject: {}, future: 1 }),
    ).toStrictEqual({
      ok: true,
      value: { projects: { daily: { dir: "/x" } }, lastProject: {} },
      invalidEntries: [{ name: "my-app", dir: "/y" }],
      readOnly,
    });
    expect(validateProjectManifest({ ...manifest, future: 1 })).toStrictEqual({ ok: true, value: manifest, readOnly });
  });
});
