/**
 * 내장 스킬 켜고 끄기의 **배선** (T-2233, design 20261224_skill-toggle §5 E1~E3·E5·E6) — 실제 조립을 띄워, RPC 하나로 끈 것이
 * 재시작 없이 다음 턴의 시스템 프롬프트 목록·`skill_view`·셸 환경 변수에 함께 닿는지 본다.
 *
 * "목록에 없다"는 단언은 같은 블록에 다른 번들 스킬이 있다는 양성 장벽 뒤에서만 한다. 판정 자체는
 * `test/platform/skills/loader.test.ts`, 셸 재시작은 `persistent-shell-manager.test.ts` 가 지킨다.
 */
import fs from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { MODEL_COPY } from "../../src/contracts/model-copy/catalog.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { fillTemplate } from "../../src/core/text/template.js";
import { failureOf, type Frame } from "../helpers/gateway-boot.js";
import {
  OWNER_KEY,
  approvalRequests,
  systemOf,
  toolResultOf,
  useScriptedGateway,
  type MessagesRequest,
  type ScriptedClient,
} from "../helpers/scripted-gateway.js";

const SKILL = "weather";
const OFF = fillTemplate(MODEL_COPY.results.skillSwitch.turnedOff, { name: SKILL });
const { launch, run, requests } = useScriptedGateway();

const configFile = () => dataLayout(process.env["SPONGE_DATA_DIR"]!).configFile;

function namesIn(request: MessagesRequest | undefined): string[] {
  const system = systemOf(request);
  const block = system.slice(system.indexOf("<available_skills>"), system.indexOf("</available_skills>"));
  const names = [...block.matchAll(/<name>(.*?)<\/name>/g)].map((match) => match[1] ?? "");
  expect(names).toContain("web-access");
  return names;
}
function writeFileInto(file: string, content: string): void {
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: 0o600 });
}
async function setEnabled(client: ScriptedClient, name: string, enabled: boolean): Promise<void> {
  const response = await client.request("skill.setEnabled", { sessionKey: OWNER_KEY, name, enabled });
  expect(failureOf(response), "skill.setEnabled").toBeUndefined();
  expect(response["payload"]).toMatchObject({ name, enabled, changed: true });
}
async function builtinStates(client: ScriptedClient): Promise<Record<string, boolean>> {
  const response = await client.request("skill.list", { sessionKey: OWNER_KEY });
  const builtin = (response["payload"] as Frame)["builtin"] as Array<{ name: string; enabled: boolean }>;
  return Object.fromEntries(builtin.map((skill) => [skill.name, skill.enabled]));
}

describe("내장 스킬 켜고 끄기 배선 (T-2233)", () => {
  it("T-2233 E1 끄면 다음 턴의 목록과 skill_view 가 함께 바뀌고 켜면 돌아온다", async () => {
    const { client } = await launch();
    const view = [{ name: "skill_view", input: { name: SKILL } }];
    expect(namesIn((await run(client, OWNER_KEY))[0])).toContain(SKILL);

    await setEnabled(client, SKILL, false);
    const off = await run(client, OWNER_KEY, [...view]);
    expect(namesIn(off[0])).not.toContain(SKILL);
    expect(toolResultOf(off)).toContain(JSON.stringify(OFF).slice(1, -1));

    await setEnabled(client, SKILL, true);
    const on = await run(client, OWNER_KEY, [...view]);
    expect(namesIn(on[0])).toContain(SKILL);
    expect(toolResultOf(on)).toContain(MODEL_COPY.results.skillView.folder.split("{{dir}}")[0]);
    expect(toolResultOf(on)).not.toContain(JSON.stringify(OFF).slice(1, -1));
  });

  it("T-2233 E2 끈 스킬이 요구한 환경 변수는 떠 있던 셸에서도 사라진다", async () => {
    const vault = "/t2233-fake-vault";
    const { client } = await launch({}, { OBSIDIAN_VAULT_PATH: vault });
    expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
    const ask = [{ name: "bash", input: { command: `printf 'T2233[%s]' "\${OBSIDIAN_VAULT_PATH-unset}"` } }];
    expect(toolResultOf(await run(client, OWNER_KEY, [...ask]))).toContain(`T2233[${vault}]`);
    await setEnabled(client, "obsidian", false);
    expect(toolResultOf(await run(client, OWNER_KEY, [...ask]))).toContain("T2233[unset]");
  });

  it("T-2233 E3 상태는 skill.list 에 보이고 다시 띄워도 남는다", async () => {
    const first = await launch();
    const before = await builtinStates(first.client);
    expect(Object.values(before).every(Boolean)).toBe(true);
    await setEnabled(first.client, SKILL, false);
    expect(await builtinStates(first.client)).toEqual({ ...before, [SKILL]: false });
    // 켜고 끈 상태는 설정 파일에만 있다 — 그 파일을 가진 새 기동이 곧 재시작이다.
    const saved = fs.readFileSync(configFile(), "utf-8");
    const second = await launch({ prepare: () => writeFileInto(configFile(), saved) });
    expect(await builtinStates(second.client)).toEqual({ ...before, [SKILL]: false });
  });

  it("PM-03 PM-06 T-2233 E5 모델은 설정 파일로 끈 스킬을 다시 켤 수 없다", async () => {
    const { app, client } = await launch();
    expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
    await setEnabled(client, SKILL, false);
    const raw = fs.readFileSync(configFile(), "utf-8");
    const attempts = [
      { name: "write_file", input: { path: configFile(), content: "{}" } },
      { name: "bash", input: { command: `echo '{}' > '${configFile()}'` } },
      { name: "read_file", input: { path: configFile() } },
    ];
    for (const attempt of attempts) {
      const result = toolResultOf(await run(client, OWNER_KEY, [attempt]));
      expect(result, attempt.name).toContain("tool_result");
      expect(result, attempt.name).not.toContain("disabled");
    }
    expect(fs.readFileSync(configFile(), "utf-8")).toBe(raw);
    expect(approvalRequests(app, client)).toEqual([]);
    expect(namesIn((await run(client, OWNER_KEY))[0])).not.toContain(SKILL);
  });

  it("T-2233 E6 꺼진 `/이름` 은 모델도 기록도 건드리지 않고 답하고, 그 대화는 이어진다", async () => {
    const { client } = await launch();
    await run(client, OWNER_KEY);
    const history = async () => (await client.request("chat.history", { sessionKey: OWNER_KEY }))["payload"];
    const send = async (message: string) => (await client.request("chat.send", { sessionKey: OWNER_KEY, message }))["payload"] as Frame;
    /** 받아들여진 실행이 끝날 때까지 기다리고 그 사이의 모델 요청 수를 센다. */
    const runs = async (message: string): Promise<number> => {
      const before = requests().length;
      const { runId } = await send(message);
      expect(runId, message).toEqual(expect.any(String));
      const waited = (await client.request("agent.wait", { runId, timeoutMs: 30_000 }))["payload"];
      expect(waited, message).toMatchObject({ status: "ok" });
      return requests().length - before;
    };

    await setEnabled(client, SKILL, false);
    const historyBefore = await history();
    const requestsBefore = requests().length;
    expect(await send(`/${SKILL} 서울`)).toEqual({
      ok: false,
      reason: "skill-turned-off",
      name: SKILL,
      text: expect.stringContaining(`/skills on ${SKILL}`),
    });
    expect(requests().length).toBe(requestsBefore);
    expect(await history()).toEqual(historyBefore);

    expect(await runs("안녕")).toBeGreaterThanOrEqual(1);
    await setEnabled(client, SKILL, true);
    expect(await runs(`/${SKILL} 서울`)).toBeGreaterThanOrEqual(1);
  });
});
