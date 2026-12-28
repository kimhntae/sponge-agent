/**
 * 번들 스킬 목록과 번들 스킬 읽기 경로의 **배선** — 실제 조립을 띄워, 한 번의 기동에서 둘이 같은 폴더를 보는지 본다(명세 PM-22).
 *
 * 스킬 목록(시스템 프롬프트)과 경로 경계(세션의 샌드박스 스펙)는 서로 다른 길로 주입된다. 둘이 다른
 * 값을 받으면 "스킬은 보이는데 읽으면 승인 창"이 되므로, **`skill_view` 결과의 폴더 줄에서 뽑은 위치만으로** 같은 세션의
 * 도구 호출을 실제로 흘린다 — 읽을 경로를 테스트가 따로 계산하지 않는다.
 *
 * "묻지 않는다"는 승인 요청 0건으로 본다: 승인을 청하면 남는 로그(`path_boundary.ask`)와 창에 가는 `confirm` 요청
 * 프레임이 없다. 부정 단언은 양성 장벽 뒤에서만 한다 — 읽기는 도구 결과에 지침 본문이 실려 돌아왔고, 거부는 판정
 * 로그(`path_boundary.denied`)에 규칙 이름이 남았다.
 *
 * 모델 대역·기동·run 도우미는 `test/helpers/scripted-gateway.ts`(가이드 배선 테스트와 함께 쓴다). 닿지 않는 것(실제
 * LLM이 바뀐 안내로 스킬을 쓰는가)은 통합 TC-SKILL-21의 몫이다. 그룹(제3자 입력) 세션의 판정은 E2 가 고정한다. 커널 쓰기 봉인은
 * `test/adapters/tools/bash/install-seal-kernel.test.ts` 가 본다.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MODEL_COPY } from "../../src/contracts/model-copy/catalog.js";
import { APPROVAL_DENY_REASON } from "../../src/contracts/security/approval.js";
import { failureOf, type Frame } from "../helpers/gateway-boot.js";
import {
  GROUP_KEY,
  OWNER_KEY,
  approvalRequests,
  locationsIn,
  logsOf,
  systemOf,
  toolResultOf,
  useScriptedGateway,
  type ScriptedClient,
} from "../helpers/scripted-gateway.js";

const REPO_ROOT = fs.realpathSync.native(fileURLToPath(new URL("../..", import.meta.url)));
const BUNDLED_SKILLS_DIR = path.join(REPO_ROOT, "skills");

const { cleanups, launch, run } = useScriptedGateway();

describe("번들 스킬 배선 (PM-22) — 실제로 흘려 승인 요청 0건으로 본다", () => {
  /**
   * 소유자 세션의 프롬프트 목록에서 번들 스킬 하나의 이름을 뽑고, `skill_view` 결과의 폴더 줄에서 그 위치를 뽑는다
   * (목록에는 위치가 없다) — 이후의 읽기·쓰기는 이 값만 쓴다.
   */
  async function bundledSkillFromCatalog(client: ScriptedClient): Promise<{ location: string; skillMd: string; body: string }> {
    expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
    const system = systemOf((await run(client, OWNER_KEY))[0]);
    expect(system).toContain("<available_skills>");
    expect(locationsIn(system, "available_skills")).toEqual([]);
    const block = system.slice(system.indexOf("<available_skills>"), system.indexOf("</available_skills>"));
    const names = [...block.matchAll(/<name>(.*?)<\/name>/g)].map((match) => match[1] ?? "");
    expect(names.length).toBeGreaterThan(0);
    const viewed = toolResultOf(await run(client, OWNER_KEY, [{ name: "skill_view", input: { name: names[0] } }]));
    const [head, tail] = MODEL_COPY.results.skillView.folder.split("{{dir}}") as [string, string];
    const start = viewed.indexOf(head);
    expect(start, "skill_view 결과의 폴더 줄").toBeGreaterThanOrEqual(0);
    const location = viewed.slice(start + head.length, viewed.indexOf(tail, start));
    // 폴더 줄의 위치는 번들 스킬 폴더 바로 아래다(이 기동의 데이터 폴더에는 사용자·프로젝트 스킬이 없다).
    expect(path.dirname(location), location).toBe(BUNDLED_SKILLS_DIR);
    const skillMd = path.join(location, "SKILL.md");
    return { location, skillMd, body: fs.readFileSync(skillMd, "utf-8") };
  }
  /** 본문에서 도구 결과에 그대로 실려 올 한 줄 — frontmatter의 `name:` 줄. */
  const nameLineOf = (body: string): string => {
    const line = body.split("\n").find((candidate) => candidate.startsWith("name:"));
    expect(line).toBeDefined();
    return JSON.stringify(line).slice(1, -1);
  };

  it("PM-22 E1 소유자 세션 — skill_view 폴더 줄에서 뽑은 번들 스킬 지침을 승인 없이 읽는다", async () => {
    const { app, client } = await launch();
    const { skillMd, body } = await bundledSkillFromCatalog(client);

    const read = await run(client, OWNER_KEY, [{ name: "read_file", input: { path: skillMd } }]);
    expect(toolResultOf(read)).toContain("tool_result");
    expect(toolResultOf(read)).toContain(nameLineOf(body));
    expect(logsOf(app, "path_boundary.denied")).toEqual([]);
    expect(approvalRequests(app, client)).toEqual([]);
  });

  it("PM-22 PM-17 E2 제3자 입력 세션 — 같은 지침을 승인 없이 읽는다", async () => {
    const { app, client } = await launch();
    const { skillMd, body } = await bundledSkillFromCatalog(client);

    const read = await run(client, GROUP_KEY, [{ name: "read_file", input: { path: skillMd } }]);
    expect(toolResultOf(read)).toContain("tool_result");
    expect(toolResultOf(read)).toContain(nameLineOf(body));
    expect(toolResultOf(read)).not.toContain(APPROVAL_DENY_REASON.thirdPartyOutside);
    expect(logsOf(app, "path_boundary.denied")).toEqual([]);
    expect(approvalRequests(app, client)).toEqual([]);
  });

  it("PM-22 PM-14 E3 소유자 세션 + bypass — 같은 지침 파일의 쓰기는 승인 없이 거부되고 파일이 그대로다", async () => {
    const { app, client } = await launch();
    const { skillMd, body } = await bundledSkillFromCatalog(client);
    // 거부가 깨졌을 때 저장소의 스킬 파일이 망가진 채 남지 않게 되돌린다.
    cleanups.push(() => {
      if (fs.readFileSync(skillMd, "utf-8") !== body) fs.writeFileSync(skillMd, body, "utf-8");
    });

    const bypass = await client.request("bypass.set", { sessionKey: OWNER_KEY, on: true });
    expect(failureOf(bypass), "bypass.set").toBeUndefined();
    expect((bypass["payload"] as Frame)["on"]).toBe(true);

    const write = await run(client, OWNER_KEY, [{ name: "write_file", input: { path: skillMd, content: "E3_OVERWRITTEN" } }]);
    expect(toolResultOf(write)).toContain(APPROVAL_DENY_REASON.hard);
    expect(fs.readFileSync(skillMd, "utf-8")).toBe(body);
    expect(logsOf(app, "path_boundary.denied").map((entry) => entry["rule"])).toEqual(["write-carved-out"]);
    expect(approvalRequests(app, client)).toEqual([]);
  });

  it("PM-22 E4 꺼진 내장 스킬 — 폴더 판정은 그대로다: 두 세션 모두 묻지 않고 읽고, 고치지 못한다", async () => {
    const { app, client } = await launch();
    expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
    const skillMd = path.join(BUNDLED_SKILLS_DIR, "weather", "SKILL.md");
    const body = fs.readFileSync(skillMd, "utf-8");
    cleanups.push(() => {
      if (fs.readFileSync(skillMd, "utf-8") !== body) fs.writeFileSync(skillMd, body, "utf-8");
    });
    const off = await client.request("skill.setEnabled", { sessionKey: OWNER_KEY, name: "weather", enabled: false });
    expect(failureOf(off), "skill.setEnabled").toBeUndefined();

    for (const session of [OWNER_KEY, GROUP_KEY]) {
      const read = await run(client, session, [{ name: "read_file", input: { path: skillMd } }]);
      expect(toolResultOf(read), session).toContain(nameLineOf(body));
    }
    const write = await run(client, OWNER_KEY, [{ name: "write_file", input: { path: skillMd, content: "E4_OVERWRITTEN" } }]);
    expect(toolResultOf(write)).toContain("tool_result");
    expect(fs.readFileSync(skillMd, "utf-8")).toBe(body);
    // 그룹(제3자 입력) 세션에는 파일을 고치는 도구가 아예 없다.
    const groupTools = ((await run(client, GROUP_KEY))[0]?.tools ?? []).map((tool) => tool.name);
    expect(groupTools).toContain("read_file");
    for (const name of ["write_file", "edit_file", "bash"]) expect(groupTools).not.toContain(name);
    const shell = await run(client, OWNER_KEY, [{ name: "bash", input: { command: `cat '${skillMd}'; echo E4_OVERWRITTEN >> '${skillMd}'` } }]);
    expect(toolResultOf(shell)).toContain(nameLineOf(body));
    expect(fs.readFileSync(skillMd, "utf-8")).toBe(body);
    expect(approvalRequests(app, client)).toEqual([]);
  });
});
