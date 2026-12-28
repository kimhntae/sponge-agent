/**
 * `/skills new <이름> <글>` 의 글이 실제 조립을 지나 모델 요청과 대화 기록까지 그대로 닿는지 본다 (T-2321, design §5 E1·E2).
 * 층마다의 판정은 unit 이 지킨다 — 여기서는 `skill.new` RPC 와 턴 조립 사이의 배선이 목적을 흘리지 않는지만 본다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MODEL_COPY } from "../../src/contracts/model-copy/catalog.js";
import { isRecord } from "../../src/contracts/parse.js";
import { failureOf, type Frame } from "../helpers/gateway-boot.js";
import { OWNER_KEY, useScriptedGateway, type ScriptedClient } from "../helpers/scripted-gateway.js";

const LEAD = MODEL_COPY.messages.skillNew.purpose;
const { launch, requests } = useScriptedGateway();

/** `skill.new` 를 끝까지 돌리고 모델이 받은 마지막 사용자 메시지의 글을 돌려준다. */
async function draft(client: ScriptedClient, params: Frame): Promise<string> {
  const accepted = await client.request("skill.new", { sessionKey: OWNER_KEY, name: "deploy-check", ...params });
  expect(failureOf(accepted), "skill.new").toBeUndefined();
  const runId = (accepted["payload"] as Frame)["runId"];
  expect(runId).toEqual(expect.any(String));
  const waited = await client.request("agent.wait", { runId, timeoutMs: 30_000 });
  expect(failureOf(waited), "agent.wait").toBeUndefined();
  return textOf(requests().at(-1)?.messages.at(-1));
}

function textOf(message: unknown): string {
  const content = isRecord(message) ? message["content"] : undefined;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block: unknown) => (isRecord(block) && typeof block["text"] === "string" ? block["text"] : "")).join("");
}

function userLines(dir: string): string[] {
  return fs.readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) => fs.readFileSync(path.join(dir, name), "utf8").split("\n").filter(Boolean))
    .map((line): unknown => JSON.parse(line))
    .flatMap((entry) => (isRecord(entry) && entry["role"] === "user" && typeof entry["text"] === "string" ? [entry["text"]] : []));
}

describe("skill.new 의 목적 배선 (T-2321)", () => {
  it("E1 목적은 모델 요청과 대화 기록의 사용자 줄 끝에 적은 그대로 있다", async () => {
    const purpose = "배포 전에  헬스체크를 하는 스킬\n주소는 {{tool:x}} 처럼 적는다";
    const { app, client } = await launch();
    const sent = await draft(client, { purpose });
    expect(sent).toContain("skill_create");
    expect(sent.endsWith(`\n\n${LEAD}\n${purpose}`)).toBe(true);
    const lines = userLines(path.join(app.dataDir, "state", "projects", "alpha", "sessions"));
    expect(lines).toHaveLength(1);
    expect(lines[0]!.endsWith(`\n\n${LEAD}\n${purpose}`)).toBe(true);
  });

  it("E2 목적 없는 요청(옛 클라이언트)은 지시문만으로 돈다", async () => {
    const { client } = await launch();
    const sent = await draft(client, {});
    expect(sent).toContain("skill_create");
    expect(sent).not.toContain(LEAD);
  });
});
