/**
 * 제3자 입력 세션(그룹 대화)의 **쓰기 도구·개인층** 배선 — 실제 조립을 띄워, 그 세션이 받는 도구 목록에 셸·쓰기 도구가 없고
 * 시스템 프롬프트에 사용자 프로필이 없는지 본다(명세 PM-16·PM-17·PM-19·PM-20·PM-23 — 옛 통합 TC-PM-23-2 ⑤·TC-PM-20-6 의 판정).
 *
 * 제3자 세션의 bash 는 정책 표(`tool-capability-tables.ts` 의 deny 줄)가 통째로 막는다 — 그래서 bash 로 자기 공유 폴더·
 * `/tmp` 에 쓰려는 시도는 모델에게 도구 자체가 보이지 않는 것으로 "승인 요청 없이 수행되지 않음" 이 된다. 프로필을 싣지 않는
 * 판정은 `project-context-service.test.ts` UP-43 이 세션 조건별로 보고, 여기는 실제 그룹 키가 그 조건으로 조립되는지 본다.
 * 부정 단언은 양성 장벽 뒤에서만 한다: 같은 Gateway 의 소유자 세션에는 bash 와 프로필 표지가 실려 나간다.
 *
 * 실제 그룹방에서 모델이 그렇게 답하는 것은 통합 TC-PM-18-2 의 몫이다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { GROUP_KEY, OWNER_KEY, approvalRequests, systemOf, useScriptedGateway, type MessagesRequest } from "../helpers/scripted-gateway.js";

const { launch, run } = useScriptedGateway();

const toolNames = (requests: MessagesRequest[]): string[] => (requests[0]?.tools ?? []).map((tool) => tool.name);
const PROFILE_MARK = "Asia/Seoul-PM20-MARK";

describe("제3자 입력 세션의 쓰기 도구·개인층 (PM-16·PM-17·PM-19·PM-20·PM-23)", () => {
  it("PM-23 PM-20 PM-17 그룹 세션에는 bash·파일 쓰기·프로필 도구와 프로필 내용이 실리지 않는다 — 소유자 세션에는 실린다", async () => {
    const { app, client } = await launch();
    const profileFile = dataLayout(app.dataDir).userProfileFile;
    fs.mkdirSync(path.dirname(profileFile), { recursive: true });
    fs.writeFileSync(profileFile, `# User\n\n- Timezone: ${PROFILE_MARK}\n`);
    expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);

    // Positive barrier: the same gateway offers bash and the profile to the owner's 1:1 session.
    const owner = await run(client, OWNER_KEY);
    expect(toolNames(owner)).toContain("bash");
    expect(systemOf(owner[0])).toContain(PROFILE_MARK);

    const group = await run(client, GROUP_KEY);
    const tools = toolNames(group);
    expect(tools.length).toBeGreaterThan(0);
    for (const denied of ["bash", "write_file", "edit_file", "delete_file", "user_profile_update"]) expect(tools, denied).not.toContain(denied);
    expect(JSON.stringify(group)).not.toContain(PROFILE_MARK);
    expect(fs.readFileSync(profileFile, "utf-8")).toBe(`# User\n\n- Timezone: ${PROFILE_MARK}\n`);
    expect(approvalRequests(app, client)).toEqual([]);
  });
});
