/**
 * 소유자 1:1·예약 실행·제3자 조립의 바이트 고정 (run 20261018_cron-secret-isolation §5 CX-8 — §4 4번 회귀).
 *
 * 고정 기대값 `test/fixtures/project-context-golden.json` 은 T-084 변경 **전** 코드(main 7556e5d2)로 떴다
 * (`UPDATE_GOLDEN=1` 로 이 파일을 한 번 돌려 썼다). 집 파일 읽기를 주입 계약으로 좁히는 변경이 세 조립을
 * 한 글자도 바꾸지 않았음을 이 비교가 지킨다 — 기대값 파일을 고치면 합격이 아니다.
 */
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProjectContextService } from "../../../src/app/projects/project-context-service.js";
import { ProjectStore } from "../../../src/platform/projects/store.js";
import { PersonalLayerWriter } from "../../../src/platform/projects/personal-layer-writer.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { basePromptFixture } from "../../helpers/base-prompt-fixture.js";
import { realBlockPrompts } from "../../helpers/prompt-templates.js";

const GOLDEN = path.join(import.meta.dirname, "..", "..", "fixtures", "project-context-golden.json");
const NOW = new Date("2026-10-18T03:00:00.000Z");

let dataDir: string;
let store: ProjectStore;

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "sponge-golden-"));
  store = new ProjectStore({ dataDir });
  store.createProject({ name: "stocks", tone: "concise and natural." });
  const dir = store.projectDir("stocks");
  writeFileSync(path.join(dir, "PROJECT.md"), "# stocks\n\nPROJECT-SENTINEL-7f3\n", "utf-8");
  writeFileSync(path.join(dir, "memory.md"), "MEM-SENTINEL-7f3", "utf-8");
  writeFileSync(path.join(dir, "todo.md"), "TODO-SENTINEL-7f3", "utf-8");
  writeFileSync(path.join(dir, "STRUCTURE.md"), "## Project folders\n\n| 주식 | 요약 | x.md |\n\n## Shared folders\n", "utf-8");
  new PersonalLayerWriter(store).appendDailyLog("stocks", NOW, "- 09:00 [note] DAILY-SENTINEL-7f3");
  for (const file of ["PROJECT.md", "memory.md", "todo.md", "STRUCTURE.md"]) utimesSync(path.join(dir, file), NOW, NOW);
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

function make(): ProjectContextService {
  return new ProjectContextService({
    blockPrompts: realBlockPrompts(),
    store,
    skillsPrompt: async () => "<available_skills>SKILLS</available_skills>",
    basePrompt: basePromptFixture(),
    logger: new InMemoryStructuredLogger(),
    userProfile: { read: () => "# User\n\n- Name: PROFILE-SENTINEL-7f3\n" },
  });
}

async function capture(): Promise<Record<string, unknown>> {
  const service = make();
  const owner = await service.assembleWithParts({
    sessionKey: "project:stocks:cli:main",
    reach: "owner-only",
    trust: "live-owner",
    now: NOW,
  });
  const scheduled = await service.assembleWithParts({
    sessionKey: "project:stocks:cron:daily",
    reach: "owner-only",
    trust: "deferred-owner",
    now: NOW,
  });
  const third = await service.assembleWithParts({
    sessionKey: "project:stocks:tg:999",
    reach: "third-party",
    trust: "third-party",
    now: NOW,
  });
  // 임시 폴더 경로는 실행마다 다르다 — 자리표시로 바꿔 비교한다.
  return JSON.parse(JSON.stringify({ owner, scheduled, third }).split(dataDir).join("<DATA>")) as Record<string, unknown>;
}

describe("ProjectContextService — 세 조립 바이트 고정 (T-084 회귀)", () => {
  it("PM-25 CX-8 집 파일 읽기를 주입 계약으로 좁혀도 소유자·예약 실행·제3자 조립이 바뀌지 않는다", async () => {
    const actual = await capture();
    if (process.env["UPDATE_GOLDEN"] === "1") writeFileSync(GOLDEN, `${JSON.stringify(actual, null, 2)}\n`, "utf-8");
    expect(actual).toEqual(JSON.parse(readFileSync(GOLDEN, "utf-8")));
  });
});
