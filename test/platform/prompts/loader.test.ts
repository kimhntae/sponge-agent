/**
 * 프롬프트 로더 하나 — 열 파일을 한 번에 읽고, 하나라도 없거나 깨지면 경로·이유와 함께 던진다
 * (run 20261018_prompt-resources §5 L-1~L-4, 결정 D1·D6). 시스템 프롬프트 블록 문장 네 파일은
 * run 20261019_prompt-usage-blocks(T-117) §5 L-7.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import MODEL_COPY_SHARED from "../../../src/contracts/model-copy/shared.json" with { type: "json" };
import { loadPromptTemplates, type PromptTemplates } from "../../../src/platform/prompts/loader.js";
import { PROMPT_FILE_NAMES } from "../../helpers/prompt-file-names.js";
import { PROMPTS_DIR } from "../../helpers/prompt-templates.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const KEYS = Object.keys(PROMPT_FILE_NAMES) as Array<keyof PromptTemplates>;

let dir: string;
beforeEach(() => {
  dir = makeTempDir("sponge-prompts-");
  for (const name of fs.readdirSync(PROMPTS_DIR)) fs.copyFileSync(path.join(PROMPTS_DIR, name), path.join(dir, name));
});
afterEach(() => cleanupDir(dir));

describe("loadPromptTemplates", () => {
  it("L-1 저장소 prompts/ 를 읽으면 열 템플릿이 모두 있다", () => {
    const prompts = loadPromptTemplates(PROMPTS_DIR);
    expect(Object.keys(prompts).sort()).toEqual([
      "base",
      "compaction",
      "dailySummary",
      "distill",
      "guideUsage",
      "projectHealth",
      "projectKickoff",
      "projectNameExtract",
      "sharedProjectsUsage",
      "skillsUsage",
      "structureReview",
      "userProfileVerify",
    ]);
    for (const key of KEYS) expect(prompts[key], key).toBeDefined();
  });

  it.each(KEYS)("L-2 %s 파일이 없으면 그 경로를 들어 던진다", (key) => {
    const file = path.join(dir, PROMPT_FILE_NAMES[key]);
    fs.rmSync(file);
    expect(() => loadPromptTemplates(dir)).toThrow(`Cannot read the prompt file: ${file}`);
  });

  /** Each file loses one thing its parser requires; the base prompt loses a section. */
  const BREAK: { readonly [K in keyof PromptTemplates]: { readonly from: string | RegExp; readonly reason: string } } = {
    base: { from: /<!--\s*section:\s*identity\s*-->/, reason: "section missing: identity" },
    userProfileVerify: { from: "{{slot}}", reason: "{{slot}}" },
    structureReview: { from: "{{maxOps}}", reason: "{{maxOps}}" },
    distill: { from: "{{dailyLogs}}", reason: "{{dailyLogs}}" },
    dailySummary: { from: "{{log}}", reason: "{{log}}" },
    // No placeholder to drop: a stray one is the defect this file can have.
    compaction: { from: "Summarize", reason: "unknown placeholder {{stray}}" },
    guideUsage: { from: "The index", reason: "unknown placeholder {{stray}}" },
    sharedProjectsUsage: { from: "Other projects", reason: "unknown placeholder {{stray}}" },
    skillsUsage: { from: "When you decide", reason: "unknown placeholder {{stray}}" },
    projectHealth: { from: "{{items}}", reason: "{{items}}" },
    projectKickoff: { from: "{{name}}", reason: "{{name}}" },
    projectNameExtract: { from: "{{message}}", reason: "{{message}}" },
  };

  /** The files with no placeholder can only break by gaining a stray one. */
  const STRAY = new Set<keyof PromptTemplates>(["compaction", "guideUsage", "sharedProjectsUsage", "skillsUsage"]);

  it.each(KEYS)("L-3 %s 파일이 깨지면(필수 자리표시·구획이 빠짐) 경로와 이유를 들어 던진다", (key) => {
    const file = path.join(dir, PROMPT_FILE_NAMES[key]);
    const text = fs.readFileSync(file, "utf-8");
    const { from, reason } = BREAK[key];
    const replacement = STRAY.has(key) ? `{{stray}} ${String(from)}` : "";
    const broken = text.replace(from, replacement);
    expect(broken).not.toBe(text);
    fs.writeFileSync(file, broken, "utf-8");
    expect(() => loadPromptTemplates(dir)).toThrow(`The prompt file is invalid: ${file} — `);
    expect(() => loadPromptTemplates(dir)).toThrow(reason);
  });

  // L-4 (the three old loaders are gone) lists a src folder: test/tooling/platform/prompts/loader.test.ts.

  /** The four prompts that write for the user name their language with one placeholder (run 20261019_output-language-preference). */
  const OUTPUT_LANGUAGE_FILES = ["structure-review.md", "distill.md", "daily-summary.md", "compaction-summary.md"] as const;
  const count = (text: string, needle: string): number => text.split(needle).length - 1;

  it("L-5 결과물을 쓰는 네 프롬프트는 {{outputLanguage}} 를 정확히 한 번 갖고, 기본 지시문의 {{responseLanguage}} 는 두 언어 줄에 하나씩이다", () => {
    expect(() => loadPromptTemplates(PROMPTS_DIR)).not.toThrow();
    for (const name of OUTPUT_LANGUAGE_FILES) {
      const text = fs.readFileSync(path.join(PROMPTS_DIR, name), "utf-8");
      expect(count(text, "{{outputLanguage}}"), name).toBe(1);
      expect(count(text, "{{responseLanguage}}"), name).toBe(0);
    }
    expect(count(fs.readFileSync(path.join(PROMPTS_DIR, "base-prompt.md"), "utf-8"), "{{responseLanguage}}")).toBe(2);
  });

  it.each(OUTPUT_LANGUAGE_FILES)("L-6 %s 의 {{outputLanguage}} 가 빠지거나 두 번이면 기동을 거부한다", (name) => {
    const file = path.join(dir, name);
    const text = fs.readFileSync(file, "utf-8");
    fs.writeFileSync(file, text.replace("{{outputLanguage}}", "the language"), "utf-8");
    expect(() => loadPromptTemplates(dir)).toThrow(`The prompt file is invalid: ${file} — `);
    fs.writeFileSync(file, `${text}\n{{outputLanguage}}`, "utf-8");
    expect(() => loadPromptTemplates(dir)).toThrow(`The prompt file is invalid: ${file} — `);
  });

  /** The fixed sentences of the system prompt blocks (T-117): one line each, the health signal has one slot. */
  const BLOCK_FILES = ["guide-usage.md", "shared-projects-usage.md", "skills-usage.md", "project-health.md"] as const;

  it("L-7 블록 문장 파일은 머리 주석을 빼면 한 줄이고, project-health.md 만 {{items}} 를 정확히 한 번 갖는다", () => {
    const prompts = loadPromptTemplates(PROMPTS_DIR);
    for (const body of [prompts.guideUsage.body, prompts.sharedProjectsUsage.body, prompts.skillsUsage.body, prompts.projectHealth.body]) {
      expect(body.includes("\n"), body).toBe(false);
    }
    expect(count(prompts.projectHealth.body, "{{items}}")).toBe(1);
    for (const name of BLOCK_FILES.filter((n) => n !== "project-health.md")) {
      expect(fs.readFileSync(path.join(PROMPTS_DIR, name), "utf-8")).not.toMatch(/\{\{[A-Za-z0-9_]+\}\}/);
    }
  });

  it.each(["guide-usage.md", "shared-projects-usage.md", "skills-usage.md"])("L-7 %s 에 자리표시가 생기면 기동을 거부한다", (name) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `${fs.readFileSync(file, "utf-8")} {{x}}`, "utf-8");
    expect(() => loadPromptTemplates(dir)).toThrow(`The prompt file is invalid: ${file} — unknown placeholder {{x}}`);
  });

  it("L-7 project-health.md 의 {{items}} 가 빠지거나 두 번이면 기동을 거부한다", () => {
    const file = path.join(dir, "project-health.md");
    const text = fs.readFileSync(file, "utf-8");
    fs.writeFileSync(file, text.replace("{{items}}", "the findings"), "utf-8");
    expect(() => loadPromptTemplates(dir)).toThrow(`The prompt file is invalid: ${file} — {{items}} must appear exactly once`);
    fs.writeFileSync(file, `${text} {{items}}`, "utf-8");
    expect(() => loadPromptTemplates(dir)).toThrow(`The prompt file is invalid: ${file} — {{items}} must appear exactly once`);
  });

  // T-125 (run 20261113_t125-model-copy-merge §5 C7·C8): a sentence the JSON catalog also uses is written once.
  it("C7 {{shared:x}} 가 든 프롬프트 파일은 조각이 펼쳐진 본문으로 로드되고 기존 자리표시 검사를 통과한다", () => {
    const file = path.join(dir, "guide-usage.md");
    fs.writeFileSync(file, `${fs.readFileSync(file, "utf-8").trimEnd()} {{shared:noRetry}}`, "utf-8");
    const body = loadPromptTemplates(dir).guideUsage.body;
    expect(body.endsWith(` ${MODEL_COPY_SHARED.noRetry}`)).toBe(true);
    expect(body).not.toContain("{{shared:");
  });

  it("C8 모르는 shared 키가 든 프롬프트 파일은 기동을 거부하고 키 이름을 든다", () => {
    const file = path.join(dir, "project-health.md");
    fs.writeFileSync(file, `${fs.readFileSync(file, "utf-8")} {{shared:noSuchKey}}`, "utf-8");
    expect(() => loadPromptTemplates(dir)).toThrow(`The prompt file is invalid: ${file} — unknown model-copy fragment: {{shared:noSuchKey}}`);
  });
});
