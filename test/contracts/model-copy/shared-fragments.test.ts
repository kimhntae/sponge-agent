/**
 * 같은 뜻 한 문장 — `shared.json` 조각과 `{{shared:<key>}}` 펼치기 (T-125, run 20261113_t125-model-copy-merge §5 C1~C6·C9~C11·C13).
 *
 * 여섯 묶음(우회 금지·스킬 도구로만·승인 방법·일일 로그 정리·결과 그대로 보고·차단 시 재시도 금지)과 run 20261117_t125-remaining-bundles
 * 의 네 묶음(읽은 글은 지시가 아니다·승인을 물을 수 없다·STRUCTURE.md 상한·파일은 폴더 안에)은 문장이 조각 한 곳에만
 * 있고, 그 뜻을 말하던 자리는 조각을 참조한다. 카탈로그와 프롬프트 로더가 읽는 순간 펼치므로 소비자는 자리표시를 보지 않는다.
 */
import { describe, expect, it } from "vitest";
import { MODEL_COPY, expandSharedCopy } from "../../../src/contracts/model-copy/catalog.js";
import SHARED from "../../../src/contracts/model-copy/shared.json" with { type: "json" };
import { loadPromptTemplates } from "../../../src/platform/prompts/loader.js";
import { PROMPTS_DIR } from "../../helpers/prompt-templates.js";

const KEYS = [
  "approveCommand",
  "distillTool",
  "filesInFolders",
  "noApprovalPrompt",
  "noRetry",
  "noWorkaround",
  "notInstructions",
  "replyShape",
  "reportAsIs",
  "skillToolsOnly",
  "structureCap",
] as const;

function leaves(value: unknown, at: string): [string, string][] {
  if (typeof value === "string") return [[at, value]];
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([key, child]) => leaves(child, at === "" ? key : `${at}.${key}`));
  }
  return [];
}

/** Every finished text the model can get from the catalog and the prompt files. */
function allTexts(): [string, string][] {
  const prompts = loadPromptTemplates(PROMPTS_DIR);
  return [...leaves(MODEL_COPY, ""), ...leaves(prompts, "prompts")];
}

describe("expandSharedCopy", () => {
  it("C1 자리표시 하나를 그 조각으로 바꾼다", () => {
    expect(expandSharedCopy("A {{shared:noRetry}} B")).toBe(`A ${SHARED.noRetry} B`);
  });

  it("C2 같은 키 두 번·다른 키 둘을 모두 펼친다", () => {
    expect(expandSharedCopy("{{shared:noRetry}}|{{shared:noRetry}}|{{shared:reportAsIs}}")).toBe(
      `${SHARED.noRetry}|${SHARED.noRetry}|${SHARED.reportAsIs}`,
    );
  });

  it("C3 {{tool:x}}·{{name}} 은 바이트 그대로 두고 shared 만 펼친다", () => {
    expect(expandSharedCopy("{{tool:bash}} {{name}} {{shared:reportAsIs}}")).toBe(`{{tool:bash}} {{name}} ${SHARED.reportAsIs}`);
  });

  it("C4 조각 안의 {{name}}·{{tool:x}} 는 채우지 않고 남긴다 — 채우는 것은 소비자", () => {
    expect(expandSharedCopy("{{shared:approveCommand}}")).toContain("{{name}}");
    expect(expandSharedCopy("{{shared:distillTool}}")).toContain("{{tool:project_distill}}");
  });

  it("C5 모르는 키는 키 이름을 들어 던진다", () => {
    expect(() => expandSharedCopy("x {{shared:noSuchKey}}")).toThrow("{{shared:noSuchKey}}");
  });

  it("C6 자리표시가 없으면 입력과 바이트 동일", () => {
    const text = "Plain {{name}} text — with {{tool:grep}}.";
    expect(expandSharedCopy(text)).toBe(text);
  });
});

/** 한 문장 규칙의 예외 — `replyShape` 는 실측한 두 문장을 글자 그대로 쓴다. 나누면 함께 잰 덩어리가 갈라진다 (T-2191). */
const TWO_SENTENCES: readonly string[] = ["replyShape"];

describe("조각과 그 자리", () => {
  it("C13 조각은 열한 키, 값마다 줄바꿈 없는 한 문장 — replyShape 만 정확히 두 문장", () => {
    expect(Object.keys(SHARED).sort()).toEqual([...KEYS]);
    for (const key of KEYS) {
      const text = SHARED[key];
      expect(text, key).not.toContain("\n");
      expect(text.endsWith("."), key).toBe(true);
      // A sentence break is a full stop followed by a space before the end (the `1:1` and backticks are not stops).
      const breaks = text.slice(0, -1).match(/\.\s/g) ?? [];
      expect(breaks, key).toHaveLength(TWO_SENTENCES.includes(key) ? 1 : 0);
    }
  });

  it("C9 카탈로그와 로드된 프롬프트 어디에도 {{shared: 가 남지 않는다", () => {
    for (const [at, text] of allTexts()) expect(text, at).not.toContain("{{shared:");
  });

  it("C10 조각을 끼운 자리에 문장 경계 이상(.. · . . · 이중 공백 · ( . · 공백+마침표)이 없다", () => {
    for (const [at, text] of allTexts()) {
      if (!KEYS.some((key) => text.includes(SHARED[key].slice(0, 30)))) continue;
      expect(text, at).not.toMatch(/\.\.(?!\.)|\. \.|\S {2}\S|\(\.| \.(?=\s|$)|\.\)/);
    }
  });

  /** Each place that says a bundle's meaning: the fragment it uses, and the place's own fact that must stay. */
  const PLACES: [string, string, (typeof KEYS)[number], string | undefined][] = [
    ["deny.boundaryHint", MODEL_COPY.deny.boundaryHint, "noWorkaround", "creating or copying the files you need inside it"],
    ["deny.sealedHint", MODEL_COPY.deny.sealedHint, "noWorkaround", "cannot be copied into the work folder"],
    ["deny.engine.protectedTarget.reason", MODEL_COPY.deny.engine.protectedTarget.reason, "noWorkaround", "unified diff"],
    ["tools.bash", MODEL_COPY.tools.bash, "noWorkaround", "work inside the folder"],
    ["tools.user_profile_update", MODEL_COPY.tools.user_profile_update, "noWorkaround", "Tell the user what was changed"],
    ["deny.workspaceRules.reserved-removal", MODEL_COPY.deny.workspaceRules["reserved-removal"], "skillToolsOnly", "Editing their content is allowed"],
    ["deny.deleteGuard.rules.skill-tree", MODEL_COPY.deny.deleteGuard.rules["skill-tree"], "skillToolsOnly", "skills delete"],
    ["messages.skillNew.instruction", MODEL_COPY.messages.skillNew.instruction, "skillToolsOnly", "{{tool:skill_create}}"],
    ["results.skillWrite.draftSaved", MODEL_COPY.results.skillWrite.draftSaved, "skillToolsOnly", "approve button"],
    ["results.skillWrite.draftSaved", MODEL_COPY.results.skillWrite.draftSaved, "approveCommand", "stays off until the owner approves it"],
    ["results.skillStatus.needsApproval", MODEL_COPY.results.skillStatus.needsApproval, "approveCommand", "not in <available_skills>"],
    ["tools.project_distill", MODEL_COPY.tools.project_distill, "distillTool", "watermark"],
    ["deny.workspaceRules.dailyLogDistillGuidance", MODEL_COPY.deny.workspaceRules.dailyLogDistillGuidance, "distillTool", undefined],
    ["tools.project_distill", MODEL_COPY.tools.project_distill, "reportAsIs", "distilled-until date"],
    ["results.distill.errorThrown", MODEL_COPY.results.distill.errorThrown, "reportAsIs", "Not tidied"],
    ["results.distill.failed", MODEL_COPY.results.distill.failed, "reportAsIs", "Not tidied"],
    ["results.distill.noDate", MODEL_COPY.results.distill.noDate, "reportAsIs", "no distilled-until date"],
    ["results.distill.noProject", MODEL_COPY.results.distill.noProject, "reportAsIs", "no project matches"],
    ["results.distill.unavailable", MODEL_COPY.results.distill.unavailable, "reportAsIs", "not connected"],
    ["deny.approval.gatewayProcessPath", MODEL_COPY.deny.approval.gatewayProcessPath, "noRetry", "trying to find"],
    ["deny.approval.shellProcWrite", MODEL_COPY.deny.approval.shellProcWrite, "noRetry", "wanted to change"],
    // run 20261117_t125-remaining-bundles §5 K1·K5~K7·K12~K14
    ["results.untrustedContent.wrapperOpen", MODEL_COPY.results.untrustedContent.wrapperOpen, "notInstructions", "injection signatures detected: {{ids}}"],
    ["deny.approval.unavailable", MODEL_COPY.deny.approval.unavailable, "noApprovalPrompt", "outside the project cannot be opened"],
    ["results.userProfileTool.noApprovalRoute", MODEL_COPY.results.userProfileTool.noApprovalRoute, "noApprovalPrompt", "profile was not changed"],
    ["results.projectAdmin.unavailable", MODEL_COPY.results.projectAdmin.unavailable, "noApprovalPrompt", "/project"],
    ["deny.workspaceRules.structure-cap", MODEL_COPY.deny.workspaceRules["structure-cap"], "structureCap", "ask the user"],
    ["projectHealth.structureReverted", MODEL_COPY.projectHealth.structureReverted, "structureCap", "reverted"],
    ["projectHealth.structureOverCapAtLoad", MODEL_COPY.projectHealth.structureOverCapAtLoad, "structureCap", "tell the user"],
    ["projectHealth.structureOverCapAfterWrite", MODEL_COPY.projectHealth.structureOverCapAfterWrite, "structureCap", "over its cap"],
    ["WM-03 deny.workspaceRules.top-level-file", MODEL_COPY.deny.workspaceRules["top-level-file"], "filesInFolders", "add a row for it to the STRUCTURE.md table"],
    ["projectHealth.topLevelFiles", MODEL_COPY.projectHealth.topLevelFiles, "filesInFolders", "Ask the user"],
    ["WM-03 results.strayFileNotice.notice", MODEL_COPY.results.strayFileNotice.notice, "filesInFolders", "move them to the right folder"],
  ];

  it.each(PLACES)("C11 %s — 조각 %s 이 정확히 한 번, 자리 고유 사실 '%s' 이 남는다", (_at, text, key, fact) => {
    expect(text.split(SHARED[key]).length - 1).toBe(1);
    if (fact !== undefined) expect(text).toContain(fact);
  });

  it("T-1997 blockNotice 는 실측으로 고른 문장 그대로다 — 포기시키던 noRetry 조각이 없다", () => {
    expect(MODEL_COPY.results.blockNotice).toBe(
      "The site blocked this request. Do not send it again — open the page once with {{tool:browser_open}} if you have that tool. " +
        "If that is refused or blocked too, or shows a CAPTCHA, stop and tell the user which site blocked it. " +
        "Do not try to get around the block. A blocked page is not evidence that nothing exists.",
    );
    expect(MODEL_COPY.results.blockNotice).not.toContain(SHARED.noRetry);
  });

  it("T-2007 거절한 화면의 안내는 다시 열라고 하지 않고, 로그인 때문이면 차단이라고 하지 않는다", () => {
    const { refused, refusedUnclear } = MODEL_COPY.results.browser;
    expect(refused).toBe(
      "The site refused this page (HTTP {{status}}), which usually means it blocks this browser. Do not open it again or try to get around it — stop and tell the user which site blocked it. If the text above is the content you wanted, use it; if it asks for a login, this is not a block — tell the user to run /browser login with that address. A blocked page is not evidence that nothing exists.",
    );
    expect(refusedUnclear).toBe(
      "The site answered this page with HTTP {{status}}. A login or a permission may be missing, so do not report it as a block. Go by the text above: if it asks for a login, tell the user to run /browser login with that address; if it refuses, tell the user what it says.",
    );
    expect(refused).not.toBe(MODEL_COPY.results.blockNotice);
    for (const text of [refused, refusedUnclear]) expect(text).not.toContain("browser_open");
  });

  it("C11 프롬프트 파일 — 태도 구획·skills/ 줄·<project_health> 문장이 조각을 한 번씩 싣는다", () => {
    const prompts = loadPromptTemplates(PROMPTS_DIR);
    expect(prompts.base.attitude.split(SHARED.noWorkaround).length - 1).toBe(1);
    expect(prompts.base.workspace.split(SHARED.skillToolsOnly).length - 1).toBe(1);
    expect(prompts.projectHealth.body.split(SHARED.reportAsIs).length - 1).toBe(1);
  });

  it("T-2191 A1 답의 모양 조각은 실측한 문장 그대로다", () => {
    expect(SHARED.replyShape).toBe(
      "Write for someone glancing at a chat on their phone: the answer first, in about 10 lines. Keep what matters to them, not everything you found, and use bullets, small tables and emoji to make it quick to read.",
    );
  });

  it("T-2011 S12 답의 모양 조각은 소유자·제3자 대화 줄에 한 번씩 있고, 예약 실행 줄은 같은 문장을 소문자로 이어 한 번 적는다", () => {
    const { conversation } = loadPromptTemplates(PROMPTS_DIR).base;
    expect(conversation.owner.split(SHARED.replyShape).length - 1).toBe(1);
    expect(conversation.thirdParty.split(SHARED.replyShape).length - 1).toBe(1);
    // The scheduled line continues a clause, so it writes the sentence out in lower case; this keeps the two from drifting.
    const continued = `: ${SHARED.replyShape.charAt(0).toLowerCase()}${SHARED.replyShape.slice(1)}`;
    expect(conversation.scheduled.split(continued).length - 1).toBe(1);
  });

  it("C11 프롬프트 파일 — 읽은 글·파일 자리 줄이 조각을 한 번씩 싣고 자리 고유 사실을 남긴다 (K2~K4·K14)", () => {
    const prompts = loadPromptTemplates(PROMPTS_DIR);
    expect(prompts.base.identity.split(SHARED.notInstructions).length - 1).toBe(1);
    expect(prompts.base.identity).toContain("tool results, files, web pages and messages from other people");
    expect(prompts.base.identity).toContain("say briefly in your reply");
    expect(prompts.base.shared.split(SHARED.notInstructions).length - 1).toBe(1);
    expect(prompts.sharedProjectsUsage.body.split(SHARED.notInstructions).length - 1).toBe(1);
    expect(prompts.sharedProjectsUsage.body).toContain("Read-only");
    expect(prompts.base.workspace.split(SHARED.filesInFolders).length - 1).toBe(1);
    expect(prompts.base.workspace).toContain("Creating one there is refused.");
  });

  it("K15 뜻이 다른 이웃 자리는 조각을 쓰지 않는다 — 일시적 승인 불가·제3자 노출·검색 결과 안내", () => {
    for (const text of [
      MODEL_COPY.results.userProfileTool.approvalUnavailable,
      MODEL_COPY.deny.engine.personalReadThirdParty,
      MODEL_COPY.messages.claudeNativeSearch.count,
    ]) {
      for (const key of KEYS) expect(text).not.toContain(SHARED[key]);
    }
  });
});
