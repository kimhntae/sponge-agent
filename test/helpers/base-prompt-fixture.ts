import { parseBasePrompt, type BasePromptTemplate } from "../../src/core/projects/base-prompt.js";

/**
 * 테스트용 고정 기본 지시문 — 실제 문장(`prompts/base-prompt.md`)이 바뀌어도 조립·배선 테스트가 깨지지 않게 한다.
 * 실제 파일의 내용은 `test/platform/projects/base-prompt-loader.test.ts`만 묻는다.
 */
export function basePromptFixtureText(attitudeExtra = ""): string {
  return [
    "<!-- section: identity -->",
    "FIXTURE_IDENTITY 너는 sponge다.",
    "<!-- section: language -->",
    "FIXTURE_LANGUAGE {{responseLanguage}}",
    "<!-- section: languageAfterTools -->",
    "FIXTURE_LANGUAGE_AFTER_TOOLS {{responseLanguage}}",
    "<!-- section: projectLine -->",
    "프로젝트: {{project}}",
    "<!-- section: workspace -->",
    "## 작업 공간\n\n<sponge_workspace>\n프로젝트 폴더: {{projectDir}}\n</sponge_workspace>",
    "<!-- section: shared -->",
    "## 공용 구역\n\nFIXTURE_SHARED 공용 구역: {{sharedDir}} · 이 프로젝트의 공유 폴더: {{projectSharedDir}}",
    "<!-- section: guide -->",
    "## sponge 사용법\n\nFIXTURE_GUIDE 아래 목록에서 해당 문서를 읽고 답한다.",
    "<!-- section: attitude -->",
    `## 기본 태도\n\n- FIXTURE_ATTITUDE 거부된 일은 다른 방법으로 돌아가지 않는다.${attitudeExtra ? `\n- ${attitudeExtra}` : ""}`,
    "<!-- section: conversationOwner -->",
    "대화: {{channel}} — 소유자 본인과의 1:1 대화",
    "<!-- section: conversationOwnerGuide -->",
    "FIXTURE_OWNER_GUIDE 거절하기 전에 가이드를 읽는다.",
    "<!-- section: conversationScheduled -->",
    "대화: 예약 실행 — 소유자가 미리 등록해 둔 지시다. 결과는 소유자에게만 간다",
    "<!-- section: conversationThirdParty -->",
    "대화: {{channel}} — 소유자가 아닌 사람이 함께 있는 대화",
    "<!-- section: conversationNoTables -->",
    "FIXTURE_NO_TABLES {{channel}} 은 표를 못 보인다.",
    "<!-- section: today -->",
    "FIXTURE_TODAY {{date}} ({{weekday}})",
    "<!-- section: model -->",
    "FIXTURE_MODEL {{model}}",
  ].join("\n");
}

export function basePromptFixture(attitudeExtra = ""): BasePromptTemplate {
  const parsed = parseBasePrompt(basePromptFixtureText(attitudeExtra));
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}
