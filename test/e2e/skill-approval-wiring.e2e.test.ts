/**
 * 승인 안 된 프로젝트 스킬의 **배선** — 실제 조립을 띄워, 로더의 승인 관문(승인 기록에 이름 없는 폴더는 싣지 않는다,
 * T-1179)이 소유자 run 과 예약 run 의 시스템 프롬프트 `<available_skills>` 까지 닿는지 본다(명세 PM-02·PM-03, 옛 통합
 * TC-SKILL-26 을 옮긴 것).
 *
 * 스킬은 초안 관문(`skill_create` → 승인)을 거치지 않고 프로젝트 `skills/<이름>/SKILL.md` 에 손으로 놓는다 — 소유자 대화가
 * 파일 도구·셸로 바로 쓴 것과 같은 모양이다(실제 모델은 이 쓰기를 거절해 옛 TC 도 손으로 놓았다). 예약 run 은 지난 `at`
 * 예약을 저장 파일에 심어 기동 때 발화시킨다(`cron-personal-read-wiring.e2e.test.ts` 와 같은 입구).
 *
 * 판정은 run 이 모델에 보낸 system 의 `<available_skills>` 블록 안 `<name>` 목록으로 한다. "없다" 는 부정 단언은 같은 블록에
 * 번들 스킬 이름이 있다는 양성 장벽 뒤에서만 한다 — 블록이 통째로 빠져도 "없다" 는 참이 되기 때문이다. 목록·피커가 읽는
 * 상태는 `skill.list` 응답(`needsReapproval`·`catalog`)으로 본다.
 *
 * 로더 판정 자체는 `test/platform/skills/loader.test.ts`(SC-20~28), 승인·삭제는 `test/app/skills/skill-draft-service.test.ts`
 * (SC-30~36)가 지킨다. 승인 뒤의 예약 run 은 보지 않는다 — 지금 발화시키는 RPC 가 없고, 소유자 run 이 같은 프로젝트 컨텍스트
 * 조립을 지난다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildCronSessionKey } from "../../src/app/cron/session-key.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { CLI_MAIN_SESSION_REST, storeSessionKey } from "../../src/core/routing/session-key.js";
import { ProjectStore } from "../../src/platform/projects/store.js";
import { failureOf, type Frame } from "../helpers/gateway-boot.js";
import {
  logsOf,
  systemOf,
  useScriptedGateway,
  type MessagesRequest,
  type ScriptedClient,
} from "../helpers/scripted-gateway.js";

const PROJECT = "gate";
const JOB_ID = "cron:gate-ping";
const OWNER = storeSessionKey({ projectId: PROJECT, rest: CLI_MAIN_SESSION_REST });
const SKILL = "t26-echo";
const SKILL_MD = `---\nname: ${SKILL}\ndescription: 사용자가 '핑' 이라 하면 '퐁-T26' 이라고만 답한다\n---\n\n'핑' 에는 '퐁-T26' 이라고만 답한다.\n`;

const scripted = useScriptedGateway();

async function waitFor<T>(what: string, probe: () => T | undefined, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`시간 초과: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** 프로젝트를 만들고 지난 1회성 예약을 심는다. `withSkill` 이면 승인 기록 없이 스킬 폴더를 손으로 놓는다. */
function seed(withSkill: boolean): string {
  const dataDir = process.env["SPONGE_DATA_DIR"]!;
  const store = new ProjectStore({ dataDir });
  expect(store.createProject({ name: PROJECT, tone: "concise and natural." }).ok).toBe(true);
  const skillsDir = store.projectSkillsDir(PROJECT);
  if (withSkill) placeSkill(skillsDir);

  const cronFile = dataLayout(dataDir).projectState(PROJECT).cronFile;
  fs.mkdirSync(path.dirname(cronFile), { recursive: true });
  const job = {
    id: JOB_ID,
    name: "핑 예약",
    schedule: { kind: "at", at: new Date(Date.now() - 60_000).toISOString() },
    message: "핑 이라고 말하고 그 답을 그대로 알려 줘",
    sessionKey: OWNER,
    origin: { channelType: "cli", sessionKey: OWNER },
  };
  fs.writeFileSync(cronFile, `${JSON.stringify({ version: 2, jobs: [job] }, null, 2)}\n`);
  return skillsDir;
}

function placeSkill(skillsDir: string): void {
  fs.mkdirSync(path.join(skillsDir, SKILL), { recursive: true });
  fs.writeFileSync(path.join(skillsDir, SKILL, "SKILL.md"), SKILL_MD);
}

/**
 * 요청 system 의 `<available_skills>` 안 스킬 이름들. 양성 장벽 — 블록이 있고 이름이 하나 이상(번들 스킬)이다.
 * 이 장벽을 지난 뒤에만 "그 이름이 없다" 가 뜻을 가진다.
 */
function skillNamesOf(request: MessagesRequest | undefined): string[] {
  const system = systemOf(request);
  expect(system, "system 에 스킬 목록 블록").toContain("<available_skills>");
  const block = system.slice(system.indexOf("<available_skills>"), system.indexOf("</available_skills>"));
  const names = [...block.matchAll(/<name>(.*?)<\/name>/g)].map((match) => match[1] ?? "");
  expect(names.filter((name) => name !== SKILL).length, "블록에 번들 스킬 이름이 있다").toBeGreaterThan(0);
  return names;
}

async function skillList(client: ScriptedClient): Promise<{ needsReapproval: string[]; catalog: string[] }> {
  const reply = await client.request("skill.list", { sessionKey: OWNER });
  expect(failureOf(reply), "skill.list").toBeUndefined();
  const payload = reply["payload"] as { needsReapproval: string[]; catalog: Frame[] };
  return { needsReapproval: payload.needsReapproval, catalog: payload.catalog.map((item) => String(item["name"])) };
}

async function ownerSkillNames(client: ScriptedClient): Promise<string[]> {
  return skillNamesOf((await scripted.run(client, OWNER))[0]);
}

const excludedLogs = (app: Parameters<typeof logsOf>[0]): Array<Record<string, unknown>> =>
  logsOf(app, "skills.unapproved_excluded").filter((entry) => entry["name"] === SKILL);

/** 승인 기록이 집 안 `skills/.approved.json` 에만 있는 설치(T-1559 이전 모양)로 기동한다 — 그 자리는 더 이상 읽지 않는다(T-1731). */
function seedHomeRecordOnly(): string {
  const dataDir = process.env["SPONGE_DATA_DIR"]!;
  const store = new ProjectStore({ dataDir });
  expect(store.createProject({ name: PROJECT, tone: "concise and natural." }).ok).toBe(true);
  const skillsDir = store.projectSkillsDir(PROJECT);
  placeSkill(skillsDir);
  const legacy = { [SKILL]: { approvedAt: "2026-11-09T00:00:00.000Z" } };
  fs.writeFileSync(path.join(skillsDir, ".approved.json"), JSON.stringify(legacy, null, 2));
  return skillsDir;
}

describe("집 안의 옛 승인 기록 (T-1731 — 명세 PM-03·WM-02)", () => {
  it("PM-03 home-legacy-approved-json-ignored 집 안 .approved.json 만 있으면 승인이 아니다 — 목록에 없고 승인 필요로 보이며 그 파일은 옮겨지지도 지워지지도 않는다", async () => {
    let skillsDir = "";
    const { client } = await scripted.launch({ prepare: () => void (skillsDir = seedHomeRecordOnly()) });
    const dataDir = process.env["SPONGE_DATA_DIR"]!;
    expect((await client.request("session.init", { sessionKey: OWNER, cwd: "/tmp" }))["ok"]).toBe(true);
    expect(await ownerSkillNames(client)).not.toContain(SKILL);
    const list = await skillList(client);
    expect(list.needsReapproval).toEqual([SKILL]);
    expect(list.catalog).not.toContain(SKILL);
    expect(fs.existsSync(path.join(skillsDir, ".approved.json"))).toBe(true);
    expect(fs.existsSync(dataLayout(dataDir).projectState(PROJECT).skillApprovalsFile)).toBe(false);
  }, 60_000);
});

describe("더 새 sponge 가 쓴 승인 기록 (T-1616)", () => {
  it("C3 skill.list 가 approvalRecordNewer 를 싣고, 스킬은 꺼져 있으며, 승인은 '더 새' 문장으로 거절되고 기록은 바이트 그대로", async () => {
    let recordFile = "";
    let before = "";
    const { client, app } = await scripted.launch({
      prepare: () => {
        const skillsDir = seed(false);
        placeSkill(skillsDir);
        recordFile = dataLayout(process.env["SPONGE_DATA_DIR"]!).projectState(PROJECT).skillApprovalsFile;
        const entry = { approvedAt: "2026-11-27T00:00:00.000Z", futureField: 1 };
        before = JSON.stringify({ [SKILL]: entry }, null, 2);
        fs.mkdirSync(path.dirname(recordFile), { recursive: true });
        fs.writeFileSync(recordFile, before);
      },
    });
    expect((await client.request("session.init", { sessionKey: OWNER, cwd: "/tmp" }))["ok"]).toBe(true);
    const reply = await client.request("skill.list", { sessionKey: OWNER });
    expect(failureOf(reply), "skill.list").toBeUndefined();
    const payload = reply["payload"] as { needsReapproval: string[]; approvalRecordNewer: unknown; catalog: Frame[] };
    expect(payload.approvalRecordNewer).toBe(true);
    expect(payload.needsReapproval).toEqual([SKILL]);
    expect(payload.catalog.map((item) => String(item["name"]))).not.toContain(SKILL);
    const approved = await client.request("skill.approve", { sessionKey: OWNER, name: SKILL });
    expect(JSON.stringify(failureOf(approved))).toContain("더 새 sponge");
    expect(JSON.stringify(failureOf(approved))).not.toContain("corrupted");
    expect(logsOf(app, "skills.approval_record.newer").length).toBeGreaterThan(0);
    expect(excludedLogs(app)).toEqual([]);
    expect(fs.readFileSync(recordFile, "utf-8")).toBe(before);
  }, 60_000);
});

describe("승인 안 된 프로젝트 스킬의 배선 (PM-02·PM-03)", () => {
  it("PM-02 PM-03 손으로 놓은 SKILL.md — 예약 run·소유자 run 의 목록에 없고 승인 필요로 보이며, 승인 뒤에만 실리고, 삭제 뒤 다시 놓으면 다시 빠진다", async () => {
    let skillsDir = "";
    const { app, client } = await scripted.launch({ prepare: () => void (skillsDir = seed(true)) });

    // 기동 때 발화한 예약 run — 같은 프로젝트의 프롬프트 목록에 그 스킬이 없다.
    expect(logsOf(app, "cron.at.missed_recovery").map((entry) => entry["jobId"])).toEqual([JOB_ID]);
    await waitFor("cron.job.completed", () =>
      logsOf(app, "cron.job.completed").find((entry) => entry["jobId"] === JOB_ID),
    );
    const cronKey = buildCronSessionKey(PROJECT, JOB_ID);
    const cronRequests = [...scripted.requests()];
    expect(cronRequests.length, "예약 run 이 모델을 불렀다").toBeGreaterThan(0);
    for (const request of cronRequests) expect(skillNamesOf(request), cronKey).not.toContain(SKILL);

    // 소유자 run — 같은 목록에 없고, 로더가 그 폴더를 승인 기록 없음으로 건너뛰었다는 로그가 남았다. 폴더가 바뀌지 않은
    // 두 run 은 목록 스캔 캐시(T-1222)를 함께 써서 스캔이 한 번이다 — 그래서 한 건.
    expect((await client.request("session.init", { sessionKey: OWNER, cwd: "/tmp" }))["ok"]).toBe(true);
    expect(await ownerSkillNames(client)).not.toContain(SKILL);
    expect(excludedLogs(app).map((entry) => entry["dir"])).toEqual([skillsDir]);

    // 목록·피커가 읽는 응답 — 승인 필요로 알리고, 모델이 보는 목록(catalog)에는 없다.
    const before = await skillList(client);
    expect(before.needsReapproval).toEqual([SKILL]);
    expect(before.catalog).not.toContain(SKILL);
    expect(before.catalog.length).toBeGreaterThan(0);

    // 승인 — 승인 필요에서 빠지고, 다음 소유자 run 의 목록에 실린다.
    const approved = await client.request("skill.approve", { sessionKey: OWNER, name: SKILL });
    expect(failureOf(approved), "skill.approve").toBeUndefined();
    expect((approved["payload"] as Frame)["skillName"]).toBe(SKILL);
    const after = await skillList(client);
    expect(after.needsReapproval).toEqual([]);
    expect(after.catalog).toContain(SKILL);
    expect(await ownerSkillNames(client)).toContain(SKILL);
    // WM-02 SA-15 — the approval record is in the state folder, and nothing in the home is one (T-1559).
    const dataDir = process.env["SPONGE_DATA_DIR"]!;
    const homeFiles = (fs.readdirSync(path.dirname(skillsDir), { recursive: true }) as string[]).map((entry) => path.basename(entry));
    expect(homeFiles).not.toContain(".approved.json");
    expect(homeFiles).not.toContain("skill-approvals.json");
    const record = JSON.parse(fs.readFileSync(dataLayout(dataDir).projectState(PROJECT).skillApprovalsFile, "utf-8")) as Record<string, object>;
    expect(Object.keys(record)).toContain(SKILL);
    // record-no-sha256 — an approval writes its time only (T-1731).
    expect(Object.keys(record[SKILL]!)).toEqual(["approvedAt"]);

    // 삭제 뒤 같은 이름 폴더를 다시 놓으면 승인은 이어지지 않는다 — 같은 기동(목록 캐시를 지나는 길)에서 다시 빠진다.
    const deleted = await client.request("skill.delete", { sessionKey: OWNER, name: SKILL });
    expect(failureOf(deleted), "skill.delete").toBeUndefined();
    placeSkill(skillsDir);
    const excludedBeforeRecreate = excludedLogs(app).length;
    expect(await ownerSkillNames(client)).not.toContain(SKILL);
    expect(excludedLogs(app).length).toBeGreaterThan(excludedBeforeRecreate);
    const recreated = await skillList(client);
    expect(recreated.needsReapproval).toEqual([SKILL]);
    expect(recreated.catalog).not.toContain(SKILL);
  }, 60_000);

  it("PM-02 거울 대조 — 스킬 폴더를 놓지 않은 같은 기동은 그 이름의 제외 로그도 승인 필요 줄도 없다", async () => {
    const { app, client } = await scripted.launch({ prepare: () => void seed(false) });
    await waitFor("cron.job.completed", () =>
      logsOf(app, "cron.job.completed").find((entry) => entry["jobId"] === JOB_ID),
    );
    for (const request of scripted.requests()) expect(skillNamesOf(request)).not.toContain(SKILL);
    expect((await client.request("session.init", { sessionKey: OWNER, cwd: "/tmp" }))["ok"]).toBe(true);
    expect(await ownerSkillNames(client)).not.toContain(SKILL);
    expect(excludedLogs(app)).toEqual([]);
    expect((await skillList(client)).needsReapproval).toEqual([]);
  }, 60_000);
});
