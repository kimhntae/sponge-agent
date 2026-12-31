/**
 * 모델 문구 카탈로그의 모양 (run 20261019_model-sentence-location D1·D2·D3, §5 C-K1·C-K2·C-K5 ·
 * run 20261019_model-copy-labels D1·D3·D5, §5 C-F1~F3·C-R1·C-R2·C-S1).
 *
 * 카탈로그는 종류별 JSON 여섯 개와 그것을 묶는 `catalog.ts` 하나다. 잎 값은 모두 비어 있지 않은 문자열이고,
 * 값이 끼는 자리는 `{{name}}` 하나뿐이다 — 표시 문구·프롬프트 파일과 같은 문법(`core/text/template.ts`).
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { cronToolText } from "../../../src/adapters/tools/cron/cron-tool-text.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import { CATALOGS } from "../../../src/contracts/copy/catalogs.js";
import { fillTemplate, templatePlaceholders } from "../../../src/core/text/template.js";
import { bareToolName, renderToolNames } from "../../../src/core/tools/tool-name-placeholder.js";
import { CURRENT_TEMPLATE_VERSION, DEFAULT_BUDGETS } from "../../../src/contracts/projects/manifest.js";
import type { LintFinding } from "../../../src/contracts/projects/context.js";
import { STRUCTURE_MAX_ROWS_PER_TABLE } from "../../../src/core/projects/file-contracts.js";
import { lintProject } from "../../../src/core/projects/lint.js";
import { renderStructureMd } from "../../../src/core/projects/structure-doc.js";
import { checkManagedFile } from "../../../src/core/projects/write-guard.js";
import { WORKSPACE_RULE_DENY_REASON } from "../../../src/app/security/workspace-rules-policy.js";

/** What an API provider's model reads — tool-name placeholders filled with the bare name (T-1181). */
const asApi = (text: string): string => renderToolNames(text, bareToolName);
import { gatewayText } from "../../../src/entrypoints/gateway/gateway-text.js";


/** 객체를 잎까지 펼친다 — [경로, 값]. */
function leaves(value: unknown, at: string): [string, unknown][] {
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([key, child]) => leaves(child, at === "" ? key : `${at}.${key}`));
  }
  return [[at, value]];
}

describe("모델 문구 카탈로그", () => {
  // C-K1 (the folder holds exactly the namespace files and catalog.ts) lists the folder: test/tooling/contracts/model-copy/catalog.test.ts.

  it("C-K2 최상위 키 여섯 개, 모든 잎이 비어 있지 않은 문자열", () => {
    expect(Object.keys(MODEL_COPY).sort()).toEqual(["deny", "fields", "messages", "projectHealth", "results", "tools"]);
    const all = leaves(MODEL_COPY, "");
    expect(all.length).toBeGreaterThan(100);
    for (const [at, value] of all) {
      expect(typeof value, at).toBe("string");
      expect(String(value).trim().length, at).toBeGreaterThan(0);
    }
  });

  it("T-1951 C1 지난 그림 문장은 도구 문장과 이름·값 자리가 같다", () => {
    const { note: _note, ...past } = MODEL_COPY.messages.pastPicture;
    expect(Object.keys(past).sort()).toEqual(["imageSheets", "imagesPicked", "screens", "screenshotShown"]);
    for (const key of ["imageSheets", "imagesPicked", "screens", "screenshotShown"] as const) {
      expect(templatePlaceholders(past[key]).sort(), key).toEqual(templatePlaceholders(MODEL_COPY.results.browser[key]).sort());
    }
  });

  it("T-1951 C2 지난 그림 안내는 실측으로 고른 문장 그대로다", () => {
    expect(MODEL_COPY.messages.pastPicture.note).toBe(
      "The tool returned a picture with this result, for that turn only. This log keeps text, never pictures, so its absence here does not mean the answer below was written without it.",
    );
  });

  it("T-1951 C3 지난 그림 문장은 뒤따른다고도, 모델이 봤다고도 하지 않는다", () => {
    for (const [at, text] of leaves(MODEL_COPY.messages.pastPicture, "")) {
      expect(text, at).not.toMatch(/\bfollow/i);
      expect(text, at).not.toMatch(/\byou (saw|see|have seen|looked|viewed)\b/i);
    }
  });

  it("C-H4 STRUCTURE.md 표당 상한 문장은 숫자를 박지 않고 {{maxRows}} 로 받는다 (D6)", () => {
    const capSentences = [
      MODEL_COPY.projectHealth.structureReverted,
      MODEL_COPY.projectHealth.structureOverCapAtLoad,
      MODEL_COPY.projectHealth.structureOverCapAfterWrite,
      MODEL_COPY.deny.workspaceRules["structure-cap"],
    ];
    for (const text of capSentences) {
      expect(text).toContain("{{maxRows}}");
      expect(text).not.toMatch(/\b15\b/);
    }
  });

  // T-1510: 옮기기 전 리터럴 15 가 박혀 있던 곳들이 소스 글자가 아니라 출력으로 — 모델이 받는 문장은 카탈로그 문장을
  // 상한 상수로 채운 것 그대로다. 다른 리터럴·다른 문구로 바뀌면 여기서 깨진다.
  it("C-H4 상한 문장을 내는 세 곳의 출력은 카탈로그 문장을 STRUCTURE_MAX_ROWS_PER_TABLE 로 채운 것이다", () => {
    const filled = (sentence: string): string => fillTemplate(sentence, { maxRows: STRUCTURE_MAX_ROWS_PER_TABLE });
    const detailOf = (findings: LintFinding[], kind: LintFinding["kind"]): string | undefined =>
      findings.find((f) => f.kind === kind)?.detail;
    const overCap = renderStructureMd().replace(
      "\n## Shared folders",
      `${Array.from({ length: STRUCTURE_MAX_ROWS_PER_TABLE + 1 }, (_, i) => `| f${i}/ | | |\n`).join("")}\n## Shared folders`,
    );
    const lint = (structure: { content: string; reverted?: true }): LintFinding[] =>
      lintProject({
        manifest: { name: "daily", createdAt: "2026-07-05T00:00:00.000Z", templateVersion: CURRENT_TEMPLATE_VERSION, agent: {} },
        sizes: {},
        currentTemplateVersion: CURRENT_TEMPLATE_VERSION,
        structure: { topLevelDirs: [], topLevelFiles: [], ...structure },
      });

    expect(detailOf(lint({ content: renderStructureMd(), reverted: true }), "structure_reverted")).toBe(
      filled(MODEL_COPY.projectHealth.structureReverted),
    );
    expect(detailOf(lint({ content: overCap }), "structure_over_cap")).toBe(filled(MODEL_COPY.projectHealth.structureOverCapAtLoad));
    expect(detailOf(checkManagedFile(overCap, "STRUCTURE.md", DEFAULT_BUDGETS), "structure_over_cap")).toBe(
      filled(MODEL_COPY.projectHealth.structureOverCapAfterWrite),
    );
    expect(WORKSPACE_RULE_DENY_REASON["structure-cap"]).toBe(filled(MODEL_COPY.deny.workspaceRules["structure-cap"]));
  });

  it("C-K5 자리표시는 값 {{name}} 과 도구 이름 {{tool:x}}(T-1181) 둘뿐 — 다른 템플릿 문법이 없고 중괄호가 짝을 이룬다", () => {
    for (const [at, value] of leaves(MODEL_COPY, "")) {
      const text = String(value);
      expect(text, at).not.toMatch(/\$\{|%s|%d/);
      const stripped = text.replace(/\{\{[A-Za-z0-9_]+\}\}/g, "").replace(/\{\{tool:[a-z][a-z0-9_]*\}\}/g, "");
      expect(stripped.includes("{{") || stripped.includes("}}"), at).toBe(false);
    }
  });
});

describe("T-110 로 더한 항목 (run 20261019_model-copy-labels)", () => {
  it("C-F1 fields 는 {계약: {필드: 문자열}} 2단이고 값이 비어 있지 않다", () => {
    for (const [contract, byField] of Object.entries(MODEL_COPY.fields)) {
      expect(typeof byField, contract).toBe("object");
      for (const [field, text] of Object.entries(byField)) {
        expect(typeof text, `${contract}.${field}`).toBe("string");
        expect(text.trim().length, `${contract}.${field}`).toBeGreaterThan(0);
      }
    }
  });

  it("C-F2 최상위 키는 도구·계약 이름 — 공유 스키마는 skill_write 하나", () => {
    expect(Object.keys(MODEL_COPY.fields).sort()).toEqual(
      [
        "bash",
        "browser_click",
        "browser_open",
        "browser_read",
        "browser_responses",
        "browser_screenshot",
        "browser_scroll",
        "browser_type",
        "cron_create",
        "cron_delete",
        "cron_list",
        "cron_update",
        "delete_file",
        "edit_file",
        "glob",
        "grep",
        "move_file",
        "picture_view",
        "project_create",
        "project_delete",
        "read_file",
        "received_file",
        "send_file",
        "skill_status",
        "skill_view",
        "skill_write",
        "telegram_edit_message",
        "telegram_react",
        "tool_output",
        "user_profile_update",
        "web_fetch",
        "web_search",
        "write_file",
      ].sort(),
    );
  });

  it("C-F3 필드 설명은 82개 (T-261 cron_create.name · T-307 cron_list.id · T-308 cron_update.id · T-818 project_create.name·purpose·project_delete.name · T-1152 tool_output 4개 · T-1151 cron_update.sameAsCreate · T-1183 skill_status.name · T-046 브라우저 도구 8개 · T-1471 browser_open.window · T-1771 move_file.from·to · T-1859 browser_click.leavesTrace · T-1868 browser_screenshot.keep · T-1863 send_file.path·last_screenshot·caption · T-1979 browser_screenshot.screens · T-1987 browser_screenshot.images · T-2231 picture_view.id · T-2397 read_file.pages·text_only · T-2409 received_file.id·copy_to)", () => {
    expect(Object.values(MODEL_COPY.fields).reduce((n, byField) => n + Object.keys(byField).length, 0)).toBe(82);
  });

  it("C-R1 지시 섞인 오류·모델 쪽 안내 키가 있고, 채우면 자리표시가 남지 않는다", () => {
    const filled = [
      MODEL_COPY.results.fsErrors.deleteDirectory,
      fillTemplate(MODEL_COPY.results.fsErrors.editManyMatches, { count: 3 }),
      fillTemplate(MODEL_COPY.results.fsErrors.globTooLong, { length: 2000, limit: 1024 }),
      fillTemplate(MODEL_COPY.results.fsErrors.globTooManyBraces, { limit: 100 }),
      MODEL_COPY.results.fsErrors.needsNewerMacos,
      fillTemplate(MODEL_COPY.results.cronWatch.absolutePath, { path: "/abs" }),
      MODEL_COPY.results.cronPrecheck.checkFailed,
      MODEL_COPY.results.cronPrecheck.skipped,
      fillTemplate(MODEL_COPY.results.cronPrecheck.blocked, { tools: "bash" }),
      fillTemplate(MODEL_COPY.results.cronPrecheck.unavailable, { tools: "bash" }),
      MODEL_COPY.results.sessionModeCronNotice,
    ];
    for (const text of filled.map(asApi)) {
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toContain("{{");
    }
  });

  it("C-R2 모델 쪽 문장은 브라우저 사유 둘(browser-site T-1946 · browser-logged-in T-2161)만 빼고 영어 표시 문구와 글자가 같다 — 원본은 따로다", () => {
    const en = cronToolText("en");
    expect(MODEL_COPY.results.cronPrecheck.checkFailed).toBe(en.checkFailed);
    expect(MODEL_COPY.results.cronPrecheck.skipped).toBe(en.skipped);
    expect(fillTemplate(MODEL_COPY.results.cronPrecheck.blocked, { tools: "x" })).toBe(en.blocked("x"));
    const { "browser-site": modelSite, "browser-logged-in": modelLoggedIn, ...modelRest } = MODEL_COPY.results.cronPrecheck.blockReasons;
    const { "browser-site": _screenSite, "browser-logged-in": _screenLoggedIn, ...screenRest } = CATALOGS.en.cronTool.blockReasons;
    expect(modelRest).toEqual(screenRest);
    // 모델 행동을 재서 고른 문장이라 글자로 고정한다 (T-1946·T-2161).
    expect(modelSite).toBe(
      "a site that stays blocked until the user approves it always (opening it in this conversation does not count), or one the browser never opens",
    );
    expect(modelLoggedIn).toBe(
      "the logged-in window, which a scheduled run never opens, even for a site the user approved always — so this job cannot read a page that needs the user's login",
    );
    expect(asApi(fillTemplate(MODEL_COPY.results.cronPrecheck.unavailable, { tools: "x" }))).toBe(en.unavailable("x"));
    expect(MODEL_COPY.results.sessionModeCronNotice).toBe(gatewayText("en").sessionModeCronNotice);
  });

  it("T-1946 browser-site 화면 문구는 모델 문장과 따로 간다 — ko·en 그대로", () => {
    expect(CATALOGS.ko.cronTool.blockReasons["browser-site"]).toBe("영구 승인되지 않았거나 열 수 없는 사이트");
    expect(CATALOGS.en.cronTool.blockReasons["browser-site"]).toBe("a site not approved always, or one the browser never opens");
  });

  it("C-S1 structure-review 사실 머리말 7개", () => {
    expect(Object.keys(MODEL_COPY.messages.structureReview).sort()).toEqual(
      ["missingFolders", "moreNotListed", "none", "noStructure", "staleFiles", "strayFiles", "unlistedFolders"].sort(),
    );
  });
});

// T-308: 모델이 "바꿀 때 지우고 다시 만들기" 대신 cron_update 를 고르도록 하는 한 줄.
describe("T-308 M1 모델 안내 — cron_update", () => {
  const BASELINE = JSON.parse(
    fs.readFileSync(fileURLToPath(new URL("../../fixtures/model-copy-baseline.json", import.meta.url)), "utf-8"),
  ) as Record<string, string>;

  // T-1151: cron_update 자기 설명에서 "cron_update 를 써라"는 빠졌다 — 잘못 고를 자리는 만들기·지우기 둘이다
  // (10-30 지우기가 거부됐는데 새 예약만 생긴 사고가 만들기 쪽 줄의 이유).
  it.each(["cron_create", "cron_delete"] as const)("T-308 M1 %s 설명이 cron_update 를 쓰라고 말한다", (tool) => {
    expect(MODEL_COPY.tools[tool]).toContain("cron_update");
    expect(MODEL_COPY.tools[tool]).toMatch(/do not delete it and create it again/);
  });

  it("T-1151 같은 규칙 줄은 만들기·지우기 두 곳에만 있다", () => {
    const all = JSON.stringify(MODEL_COPY.tools);
    expect(all.match(/do not delete it and create it again/g)).toHaveLength(2);
    expect(MODEL_COPY.tools.cron_update).not.toMatch(/do not delete it and create it again/);
  });

  it("T-308 M1 cron_update 설명은 id·바뀌는 칸·같은 검사·권한 범위를 말한다", () => {
    const text = MODEL_COPY.tools.cron_update;
    for (const word of ["Does:", "Use when:", "Limits:", "cron_list", "cron_delete", "cron_create"]) expect(text).toContain(word);
    expect(MODEL_COPY.fields.cron_update.id).toBe(MODEL_COPY.fields.cron_delete.id);
  });

  it("T-308 M1 cron_list 설명은 기준 파일과 같다(건드리지 않았다)", () => {
    expect(asApi(MODEL_COPY.tools.cron_list)).toBe(BASELINE["tools.cron_list"]);
    expect(MODEL_COPY.tools.cron_list).not.toContain("cron_update");
  });

  it("T-308 M1 세 설명 모두 기준 파일에 실려 있다", () => {
    for (const tool of ["cron_create", "cron_delete", "cron_update"] as const) {
      expect(BASELINE[`tools.${tool}`]).toBe(asApi(MODEL_COPY.tools[tool]));
    }
  });
});

describe("T-1217 claudecode 도구 호출 상한 문장", () => {
  it("C1 {{max}} 를 채우면 영문 오류 문장에 숫자가 들어가고 자리표시가 남지 않는다", () => {
    const text = fillTemplate(MODEL_COPY.results.claudecode.toolCallLimit, { max: 100 });
    expect(text.length).toBeGreaterThan(0);
    expect(text).toContain("100");
    expect(text).not.toContain("{{");
    expect(text).not.toMatch(/[가-힣]/);
  });
});

describe("T-1956 이번 턴 잘림의 가운데 표시와 tool_output 설명", () => {
  it("G7 tool_output 설명은 잘림이 ref 를 '보인다'·'일부만 보인다'고 말하고, 끝에 붙는다·앞만 보인다고 말하지 않는다", () => {
    const description = MODEL_COPY.tools.tool_output;
    expect(description).toContain('a cut shows "ref <id>"');
    expect(description).toContain("only part of it is shown");
    expect(description).not.toContain("a cut ends with");
    expect(description).not.toContain("only the start of it");
  });

  it("G7b 가운데 표시 문장의 자리표시는 빠진 글자 수·전체·ref·offset·tool_output 이름뿐", () => {
    const placeholders = [...MODEL_COPY.messages.toolHistory.gap.matchAll(/\{\{([^}]+)\}\}/g)].map((m) => m[1]).sort();
    expect(placeholders).toEqual(["offset", "omitted", "ref", "tool:tool_output", "total"]);
  });
});
