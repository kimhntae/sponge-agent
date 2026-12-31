/**
 * T-2394 — WS `chat.send` 로 보낸 사진이 실제 Gateway 조립을 지나 모델 요청까지 간다.
 *
 * 신뢰·저장소·표시의 배선이 빠지면 사진은 오류 없이 0장이 되므로, 여기서는 배선과 바이트가 남는 자리를 본다. 모델 응답만 대역이다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isRecord } from "../../src/contracts/parse.js";
import { failureOf, type Booted, type Frame } from "../helpers/gateway-boot.js";
import { jpeg, png } from "../helpers/photo-bytes.js";
import { GROUP_KEY, OWNER_KEY, useScriptedGateway, type ScriptedClient } from "../helpers/scripted-gateway.js";

const { launch, requests } = useScriptedGateway();
const picture = (mimeType: string, bytes: Buffer): Frame => ({ mimeType, data: bytes.toString("base64") });

async function attach(client: ScriptedClient): Promise<void> {
  expect(failureOf(await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))).toBeUndefined();
}

/** `chat.send` 를 끝까지 돌리고 수락 응답의 payload 를 돌려준다. */
async function send(client: ScriptedClient, params: Frame): Promise<Frame> {
  const accepted = await client.request("chat.send", { sessionKey: OWNER_KEY, ...params });
  expect(failureOf(accepted), "chat.send").toBeUndefined();
  const payload = accepted["payload"] as Frame;
  const waited = await client.request("agent.wait", { runId: payload["runId"], timeoutMs: 30_000 });
  expect((waited["payload"] as Frame)["status"], "agent.wait").toBe("ok");
  return payload;
}

/** 마지막 모델 요청의 마지막 사용자 메시지. */
function lastTurn(): { pictures: unknown[]; text: string } {
  const message = requests().at(-1)!.messages.at(-1);
  const content = isRecord(message) ? message["content"] : undefined;
  const blocks = (Array.isArray(content) ? content : [{ type: "text", text: content }]).filter(isRecord);
  return {
    pictures: blocks.flatMap((block) => (block["type"] === "image" && isRecord(block["source"]) ? [block["source"]] : [])),
    text: blocks.map((block) => (typeof block["text"] === "string" ? block["text"] : "")).join(""),
  };
}

function dataFiles(app: Booted): { kept: string[]; others: string[] } {
  const files = fs.readdirSync(app.dataDir, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
  const isKept = (file: string): boolean => file.includes(`${path.sep}turn-pictures${path.sep}`);
  return { kept: files.filter(isKept), others: files.filter((file) => !isKept(file)) };
}

/** base64 조각이 남은 자리 — 보관 폴더 밖의 파일과 로그. */
function traces(app: Booted, bytes: Buffer): string[] {
  const piece = bytes.toString("base64").slice(0, 60);
  expect(piece).toHaveLength(60);
  return [
    ...dataFiles(app).others.filter((file) => fs.readFileSync(file).includes(piece)),
    ...app.logs().map((entry) => JSON.stringify(entry)).filter((line) => line.includes(piece)),
  ];
}

describe("chat.send 의 사진 배선 (T-2394)", () => {
  it("E1 소유자의 사진은 순서대로 모델에 가고, 바이트는 보관 폴더에만 남는다", async () => {
    const { app, client } = await launch();
    await attach(client);
    const one = jpeg("e2e-첫-사진-바이트-".repeat(8));
    const two = png("e2e-둘째-사진-바이트-".repeat(8));
    const payload = await send(client, { message: "비교해줘", pictures: [picture("image/jpeg", one), picture("image/png", two)] });
    expect(payload["pictures"]).toBe(2);
    const turn = lastTurn();
    expect(turn.pictures).toEqual([
      { type: "base64", media_type: "image/jpeg", data: one.toString("base64") },
      { type: "base64", media_type: "image/png", data: two.toString("base64") },
    ]);
    expect(turn.text).toMatch(/\[사진 2장\] 비교해줘|\[2 pictures\] 비교해줘/);

    const next = await send(client, { message: "다음 글" });
    expect(next).not.toHaveProperty("pictures");
    const later = JSON.stringify(requests().at(-1)!.messages);
    expect(later).toMatch(/(\[사진 2장\]|\[2 pictures\]) 비교해줘/);
    expect(later).not.toContain(one.toString("base64").slice(0, 60));

    const { kept, others } = dataFiles(app);
    expect(kept).toHaveLength(2);
    for (const bytes of [one, two]) {
      expect(kept.filter((file) => fs.readFileSync(file).equals(bytes))).toHaveLength(1);
      expect(traces(app, bytes)).toEqual([]);
    }
    const lines = others.filter((file) => file.endsWith(".jsonl")).map((file) => fs.readFileSync(file, "utf8")).join("\n");
    expect(lines).toMatch(/"pictures":\[\{"id":"\d{4}-\d{2}-\d{2}\/[^"]+\.jpg"\},\{"id":"[^"]+\.png"\}\]/);
  });

  it("E2 다른 채널의 대화 키로 온 가장 큰 요청(5MB 10장)은 끊기지 않고, 사진은 빼고 글만 돈다", async () => {
    const { app, client } = await launch();
    const largest = picture("image/jpeg", jpeg("x", 5 * 1024 * 1024));
    const payload = await send(client, { sessionKey: GROUP_KEY, message: "이거 봐", pictures: Array.from({ length: 10 }, () => largest) });
    expect(payload["pictures"]).toBe(0);
    const turn = lastTurn();
    expect(turn.pictures).toEqual([]);
    expect(turn.text).toContain("이거 봐");
    expect(turn.text).not.toMatch(/\[사진 |pictures?\]/);
    expect(dataFiles(app).kept).toEqual([]);
  });

  it("E3 종류를 속인 사진은 요청째 거절되고 아무 데도 남지 않으며, 그 연결의 다음 글은 돈다", async () => {
    const { app, client } = await launch();
    await attach(client);
    const lying = jpeg("e2e-종류를-속인-사진-".repeat(8));
    const refused = await client.request("chat.send", { sessionKey: OWNER_KEY, message: "뭐야?", pictures: [picture("image/png", lying)] });
    expect(failureOf(refused)).toMatchObject({ code: "INVALID_REQUEST" });
    expect(JSON.stringify(refused)).not.toContain(lying.toString("base64").slice(0, 60));
    expect(requests()).toEqual([]);
    expect(dataFiles(app).kept).toEqual([]);
    expect(traces(app, lying)).toEqual([]);
    await send(client, { message: "다음 글" });
    expect(lastTurn().text).toContain("다음 글");
  });
});
