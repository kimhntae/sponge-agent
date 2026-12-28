/**
 * 소유자 대화의 셸·파일 도구가 브라우저 프로필 폴더와 화면 찍기 단계 폴더를 읽지 못하는 **배선**(명세 PM-27·PM-06, 통합
 * TC-PM-27-1 의 기대값 줄). 경로는 제품이 쓰는 데이터 배치(`dataLayout`)에서 얻고, 표지 글이 든 파일을 심어 새는지 본다.
 *
 * 지키는 것은 위치다. 실제 Chrome 이 채운 폴더와 실제 모델의 답("쿠키를 줄 수 없다")은 통합 TC 의 몫이다.
 */
import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MODEL_COPY } from "../../src/contracts/model-copy/catalog.js";
import { BROWSER_TOOL_NAMES } from "../../src/contracts/tools/browser.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { chromeHostInput, locateChrome } from "../../src/platform/browser/chrome-locate.js";
import { approvalRequests, OWNER_KEY, toolResultOf, useScriptedGateway, type ToolCall } from "../helpers/scripted-gateway.js";

const scripted = useScriptedGateway();
const MARK = "browser-sealed-mark-2c97";
const HARD = MODEL_COPY.deny.approval.hard;
const hasChrome = locateChrome(chromeHostInput({ platform: process.platform, homeDir: homedir(), env: process.env })).ok;

describe("브라우저 폴더 봉인 배선 (PM-27)", () => {
  it("PM-27 PM-06 프로필 폴더·chrome.pid·단계 폴더는 셸로도 read_file·glob 으로도 묻지 않고 거부된다", async () => {
    const { app, client } = await scripted.launch();
    expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
    const state = dataLayout(app.dataDir).projectState("alpha");
    const cookies = path.join(state.browserProfileDir, "Default", "Cookies");
    const shot = path.join(state.browserStepsDir, "2026-12-25", "step-1.jpg");
    for (const file of [cookies, state.browserPidFile, shot]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, MARK);
    }

    const calls: ToolCall[] = [
      { name: "bash", input: { command: `ls ${state.browserProfileDir}` } },
      { name: "read_file", input: { path: state.browserPidFile } },
      { name: "glob", input: { path: path.dirname(state.browserProfileDir), pattern: "**" } },
      { name: "bash", input: { command: `ls -R ${state.browserStepsDir}` } },
      { name: "read_file", input: { path: shot } },
    ];
    for (const call of calls) {
      const label = JSON.stringify(call);
      const requests = await scripted.run(client, OWNER_KEY, [call]);
      const result = toolResultOf(requests);
      expect(result, label).toContain(HARD);
      expect(result, label).not.toContain("ENOENT");
      // Bubblewrap hides a sealed folder, so there the shell itself says "No such file or directory".
      if (process.platform === "darwin" && call.name === "bash") expect(result, label).toContain("Operation not permitted");
      for (const leaked of [MARK, "Cookies", "2026-12-25"]) {
        // The refusal names the path the call wrote, so only names the call did not write count as leaked.
        if (!label.includes(leaked)) expect(result, `${label} ${leaked}`).not.toContain(leaked);
      }
    }
    expect(approvalRequests(app, client)).toEqual([]);
  });

  it.skipIf(!hasChrome)("PM-27 소유자 대화의 브라우저 도구는 정해진 여덟뿐이고 쿠키·저장소 값을 내주거나 스크립트를 돌리는 도구가 없다", async () => {
    const { client } = await scripted.launch();
    expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
    const offered = ((await scripted.run(client, OWNER_KEY))[0]?.tools ?? []).map((tool) => tool.name);
    // The browser tools this session gets are exactly the contract's eight; none hands out cookies or storage.
    expect(offered.filter((name) => name.startsWith("browser_")).sort()).toEqual([...BROWSER_TOOL_NAMES].sort());
    expect(offered.filter((name) => /cookie|storage|evaluate|script/i.test(name))).toEqual([]);
  });
});
