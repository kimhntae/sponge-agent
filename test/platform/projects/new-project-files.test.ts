import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CURRENT_TEMPLATE_VERSION } from "../../../src/contracts/projects/manifest.js";
import { lintProject } from "../../../src/core/projects/lint.js";
import { checkManagedFile } from "../../../src/core/projects/write-guard.js";
import { ProjectStore } from "../../../src/platform/projects/store.js";
import { loadPromptTemplates } from "../../../src/platform/prompts/loader.js";
import { defaultTone } from "../../../src/core/projects/project-seed-text.js";
import { fileURLToPath } from "node:url";

/** 옛 템플릿이 프로젝트 파일에 복사하던 sponge 공통 지시 — 새 프로젝트의 어느 파일에도 있으면 안 된다. */
const COMMON_INSTRUCTIONS = [
  "추측하지 말고",
  "[note]",
  "SKILL.md",
  "되돌리기 어려운 작업은 실행 전에 확인받는다",
  "증류된 장기 기억",
  "진행할 일이 생기면",
];
const FILES = ["PROJECT.md", "STRUCTURE.md", "todo.md", "memory.md"] as const;

let dataDir: string;
let store: ProjectStore;
beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "sponge-newproj-"));
  store = new ProjectStore({ dataDir });
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

const read = (name: string, file: (typeof FILES)[number]): string => store.readProjectFile(name, file)!;

describe("WM-01 sponge가 쓰는 지시는 프로젝트 폴더에 복사하지 않는다 — 새 프로젝트", () => {
  it("WM-01 설명 없이 만든 프로젝트의 파일에는 sponge 공통 지시가 없다", () => {
    expect(store.createProject({ name: "daily", tone: "일상 비서" }).ok).toBe(true);
    for (const file of FILES) {
      for (const phrase of COMMON_INSTRUCTIONS) expect(read("daily", file), `${file}: ${phrase}`).not.toContain(phrase);
    }
  });

  /** 기본 지시문의 정체성·기본 태도 문단의 줄 — 실제 파일에서 읽는다. 프로젝트 파일에 이 줄이 있으면 사본이다. */
  const basePromptLines = (): string[] => {
    const template = loadPromptTemplates(fileURLToPath(new URL("../../../prompts", import.meta.url))).base;
    return [template.identity, template.attitude]
      .flatMap((section) => section.split("\n"))
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  };
  const expectNoBasePromptCopy = (name: string): void => {
    const lines = basePromptLines();
    expect(lines.length).toBeGreaterThan(3);
    for (const file of FILES) {
      expect(lines.filter((line) => read(name, file).includes(line)), `${file}에 복사된 기본 지시문 줄`).toEqual([]);
    }
  };

  it("WM-01 설명 없이 만든 프로젝트의 파일에는 기본 지시문의 어느 줄도 없다", () => {
    store.createProject({ name: "daily", tone: "concise and natural." });
    expectNoBasePromptCopy("daily");
  });

  it("WM-01 설명 없이 만든 프로젝트의 Identity 는 비어 있고 기본 문장을 지어내지 않는다 — 말투 줄만 있다 (T-162)", () => {
    store.createProject({ name: "bare", tone: defaultTone("ko") });
    expectNoBasePromptCopy("bare");
    expect(read("bare", "PROJECT.md")).toBe(`# bare\n\n## Identity\n\nTone: ${defaultTone("ko")}\n\n## Always\n\n## Never\n`);
    expect(read("bare", "PROJECT.md")).not.toContain("personal assistant");
  });

  it("WM-01 설명으로 만든 프로젝트의 PROJECT.md 에는 그 설명·말투·제목만 있고 첫 실행 지시가 없다 (T-162)", () => {
    store.createProject({ name: "news", purpose: "뉴스 요약", tone: "건조하게" });
    expect(read("news", "PROJECT.md")).toBe("# news\n\n## Identity\n\n뉴스 요약\nTone: 건조하게\n\n## Always\n\n## Never\n");
  });

  it("WM-01 첫 실행 지시(project-kickoff)의 어느 줄도 새 프로젝트 파일에 없다 — WM-04 초안 항목에 STRUCTURE 가 없다 (T-162)", () => {
    const kickoff = loadPromptTemplates(fileURLToPath(new URL("../../../prompts", import.meta.url))).projectKickoff.body;
    expect(kickoff).not.toMatch(/STRUCTURE/);
    const lines = kickoff
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => line.replace("{{name}}", "news"));
    store.createProject({ name: "news", purpose: "뉴스 요약", tone: "건조하게" });
    store.createProject({ name: "bare", tone: "concise and natural." });
    for (const name of ["news", "bare"]) {
      for (const file of FILES) {
        expect(lines.filter((line) => read(name, file).includes(line)), `${name}/${file}`).toEqual([]);
      }
    }
  });
});

// 2026-10-13 — 새 파일의 제목 줄과 sponge 가 쓰는 문장은 영어, 사용자의 답은 쓴 그대로 (design §5 N·W1).
describe("새 프로젝트 파일의 언어", () => {
  const HANGUL = /[가-힣]/;
  const paths: Array<[label: string, create: (name: string) => void]> = [
    ["시드 없이", (name) => void store.createProject({ name, tone: "concise and natural." })],
    ["한국어 기본 말투로", (name) => void store.createProject({ name, tone: defaultTone("ko") })],
    ["영어 기본 말투로", (name) => void store.createProject({ name, tone: defaultTone("en") })],
    ["설명과 말투를 준", (name) => void store.createProject({ name, purpose: "뉴스 요약", tone: "친근하게" })],
  ];

  it.each(paths)("N1 %s 만든 프로젝트 — 제목 줄이 계약의 영어 표기이고 자기 계약의 검사와 건강 신호를 통과한다", (_label, create) => {
    create("proj");
    const projectMd = read("proj", "PROJECT.md");
    expect(projectMd.split("\n").filter((line) => line.startsWith("## "))).toEqual(["## Identity", "## Always", "## Never"]);
    const structureMd = read("proj", "STRUCTURE.md");
    expect(structureMd.split("\n").filter((line) => line.startsWith("#"))).toEqual(["# Structure", "## Project folders", "## Shared folders"]);
    expect(checkManagedFile(projectMd, "PROJECT.md", { projectMd: 20000, todoMd: 1, memoryMd: 1 })).toEqual([]);
    expect(checkManagedFile(structureMd, "STRUCTURE.md", { projectMd: 1, todoMd: 1, memoryMd: 1 })).toEqual([]);
    const manifest = store.loadManifest("proj");
    const top = store.listTopLevel("proj");
    expect(
      lintProject({
        manifest: manifest.ok ? manifest.value : (undefined as never),
        sizes: { projectMd: projectMd.length },
        currentTemplateVersion: CURRENT_TEMPLATE_VERSION,
        structure: { content: structureMd, topLevelDirs: top.dirs, topLevelFiles: top.files },
      }),
    ).toEqual([]);
  });

  it("N2 사용자의 말은 글자 그대로 들어가고, 한글은 그 말에만 있다", () => {
    store.createProject({ name: "news", purpose: "뉴스 요약", tone: "친근하게" });
    const md = read("news", "PROJECT.md");
    expect(md).toContain("\n뉴스 요약\n");
    expect(md).toContain("Tone: 친근하게");
    const withoutAnswers = ["뉴스 요약", "친근하게"].reduce((text, answer) => text.split(answer).join(""), md);
    expect(withoutAnswers).not.toMatch(HANGUL);
  });

  it("N2 한국어 기본 말투 줄은 언어 이름을 담지 않는다", () => {
    expect(defaultTone("ko")).toBe("간결하고 자연스럽게");
    store.createProject({ name: "ko", tone: defaultTone("ko") });
    expect(read("ko", "PROJECT.md")).toContain("Tone: 간결하고 자연스럽게");
    // 답변 언어는 기본 지시문의 언어 줄이 정한다 — 톤 줄이 언어를 말하면 설정을 바꿔도 이 파일이 옛 언어를 고집한다.
    expect(read("ko", "PROJECT.md")).not.toContain("한국어");
    store.createProject({ name: "en", tone: defaultTone("en") });
    expect(read("en", "PROJECT.md")).not.toMatch(HANGUL);
    expect(read("en", "PROJECT.md")).not.toMatch(/Korean|English/);
  });

  it("W1 WM-01 응답 언어 줄은 새 프로젝트의 어느 파일에도 들어가지 않는다", () => {
    const language = loadPromptTemplates(fileURLToPath(new URL("../../../prompts", import.meta.url))).base.language;
    expect(language).toContain("User's preferred language:");
    paths.forEach(([, create], index) => create(`p${String(index)}`));
    for (const [index] of paths.entries()) {
      for (const file of FILES) {
        const content = read(`p${String(index)}`, file);
        expect(content, file).not.toContain("User's preferred language:");
        for (const name of ["Korean", "English"]) expect(content, `${file}: ${name}`).not.toContain(language.replace("{{responseLanguage}}", name));
      }
    }
  });
});

// 판 3의 초기 파일은 판 2와 글자까지 같다 — 아래 기대값은 판을 올리며 바꾸지 않았다.
describe("새 프로젝트의 초기 구성 (템플릿 v3 — 내용은 v2 그대로)", () => {
  beforeEach(() => {
    store.createProject({ name: "daily", tone: "concise and natural." });
  });

  it("T-K9-3 답이 없으면 'Never'는 제목만 있다", () => {
    const md = read("daily", "PROJECT.md");
    expect(md.trimEnd().endsWith("## Never")).toBe(true);
    expect(checkManagedFile(md, "PROJECT.md", { projectMd: 20000, todoMd: 1, memoryMd: 1 })).toEqual([]);
  });

  it("N2 시드 없이 만든 프로젝트의 파일은 하는 일을 지어내지 않고 한글이 한 글자도 없다", () => {
    const md = read("daily", "PROJECT.md");
    expect(md).not.toContain("personal assistant");
    expect(md).toContain("Tone: concise and natural.");
    for (const file of FILES) expect(read("daily", file), file).not.toMatch(/[가-힣]/);
  });

  it("T-K9-4 memory.md·todo.md는 제목 한 줄뿐이다", () => {
    expect(read("daily", "memory.md")).toBe("# memory\n");
    expect(read("daily", "todo.md")).toBe("# todo\n");
  });

  it("T-K9-6 sponge의 폴더만 있고 작업 폴더는 미리 만들지 않는다", () => {
    const top = store.listTopLevel("daily");
    expect(top.dirs.sort()).toEqual(["memory", "skills"]);
    // C12 — the log folder is there from the start; the other kinds are made when first written (D4).
    expect(fs.readdirSync(path.join(store.projectDir("daily"), "memory"))).toEqual(["logs"]);
    expect(top.files.sort()).toEqual(["PROJECT.md", "STRUCTURE.md", "memory.md", "todo.md"]);
  });

  it("T-K9-7 판 번호는 지금의 템플릿 판이다", () => {
    const manifest = store.loadManifest("daily");
    expect(manifest.ok && manifest.value.templateVersion).toBe(CURRENT_TEMPLATE_VERSION);
  });

  it("T-K9-8 만든 직후에는 건강 신호가 하나도 없다", () => {
    const manifest = store.loadManifest("daily");
    const top = store.listTopLevel("daily");
    expect(
      lintProject({
        manifest: manifest.ok ? manifest.value : (undefined as never),
        sizes: { projectMd: read("daily", "PROJECT.md").length },
        currentTemplateVersion: CURRENT_TEMPLATE_VERSION,
        structure: { content: read("daily", "STRUCTURE.md"), topLevelDirs: top.dirs, topLevelFiles: top.files },
      }),
    ).toEqual([]);
  });
});
