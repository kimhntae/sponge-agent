/**
 * T-2229 — 소유자가 Telegram 으로 보낸 사진이 실제 Gateway 조립을 지나 Anthropic 요청까지 간다.
 *
 * 진짜 grammy·보관소·기록·anthropic executor 이고, Bot API 와 모델 응답만 대역이다. 사진의 바이트가 보관 폴더 밖(기록·로그·디버그
 * 기록)에 남지 않는 것과, Gateway 를 다시 띄워도 대화가 글로 이어지는 것까지 본다.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { MODEL_COPY } from "../../src/contracts/model-copy/catalog.js";
import { chatIdToSessionKey } from "../../src/adapters/channels/telegram/session-key.js";
import { jpeg, png } from "../helpers/photo-bytes.js";
import { DM, MODEL_REPLY, useTelegramFakeGateway } from "../helpers/telegram-fake-gateway.js";

const gw = useTelegramFakeGateway();

type Block = { type: string; text?: string; source?: { media_type: string; data: string } };
/** 이 요청의 마지막 사용자 메시지에서 사진 블록과, 사진 뒤의 글. */
function lastTurn(request: { messages: unknown[] }): { pictures: Block[]; types: string[]; text: string } {
  const { content } = request.messages.at(-1) as { content: string | Block[] };
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
  return {
    pictures: blocks.filter((b) => b.type === "image"),
    types: blocks.map((b) => b.type),
    text: blocks.map((b) => ("text" in b ? (b.text ?? "") : "")).join(""),
  };
}

function filesUnder(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
}

describe("Telegram 사진 (T-2229)", () => {
  it("E1·E2·X5 사진 한 장, 앨범과 뒤의 글이 순서대로 모델에 가고 바이트는 보관 폴더에만 남는다", async () => {
    const t = await gw.launchTelegram();
    const one = jpeg("e2e-첫-사진-바이트-".repeat(8));
    t.api.sendPhoto(DM, { files: [{ bytes: one }], caption: "이게 뭐야?" });
    await t.untilFinalized(1);
    const first = lastTurn(gw.requests().at(-1)!);
    expect(first.types).toEqual(["image", "text"]);
    expect(first.pictures[0]!.source!.media_type).toBe("image/jpeg");
    expect(Buffer.from(first.pictures[0]!.source!.data, "base64").equals(one)).toBe(true);
    expect(first.text).toContain("[사진 1장] 이게 뭐야?");
    expect(t.sent(DM).join("\n")).toContain(MODEL_REPLY);

    const before = gw.requests().length;
    const album = [png("앨범 하나"), png("앨범 둘")];
    for (const bytes of album) t.api.sendPhoto(DM, { files: [{ bytes }], group: "g" });
    t.api.say(DM, "바로 뒤 글");
    await t.untilFinalized(3);
    const later = gw.requests().slice(before).map(lastTurn);
    expect(later.map((turn) => turn.pictures.length)).toEqual([2, 0]);
    expect(later[0]!.pictures.map((b) => b.source!.data)).toEqual(album.map((b) => b.toString("base64")));
    expect(later[1]!.text).toContain("바로 뒤 글");
    // 다음 턴에는 앞 사진이 글로만 남는다.
    expect(JSON.stringify(gw.requests().at(-1)!.messages)).toContain("[사진 1장] 이게 뭐야?");
    expect(JSON.stringify(gw.requests().at(-1)!.messages)).not.toContain(one.toString("base64").slice(0, 60));

    const piece = one.toString("base64").slice(0, 60);
    const files = filesUnder(process.env["SPONGE_DATA_DIR"]!);
    const kept = files.filter((file) => file.includes(`${path.sep}turn-pictures${path.sep}`));
    expect(kept).toHaveLength(3);
    expect(kept.some((file) => fs.readFileSync(file).equals(one))).toBe(true);
    expect(files.filter((file) => !kept.includes(file) && fs.readFileSync(file).includes(piece))).toEqual([]);
    const transcript = files.filter((file) => file.endsWith(".jsonl") && fs.readFileSync(file, "utf8").includes("[사진 1장] 이게 뭐야?"));
    expect(transcript.length).toBeGreaterThan(0);
    expect(fs.readFileSync(transcript[0]!, "utf8")).toMatch(/"pictures":\[\{"id":"\d{4}-\d{2}-\d{2}\//);
  });

  it("E3 Gateway 를 다시 띄워도 사진 턴이 글로 이어진다", async () => {
    const saved = fs.mkdtempSync(path.join(os.tmpdir(), "telegram-photo-"));
    onTestFinished(() => fs.rmSync(saved, { recursive: true, force: true }));
    const t = await gw.launchTelegram();
    t.api.sendPhoto(DM, { files: [{ bytes: jpeg("한 장") }], caption: "기억해 줘" });
    await t.untilFinalized(1);
    // 첫 Gateway 를 완전히 멈춘 뒤 그 데이터 폴더로 다시 띄운다. 폴더를 지우는 정리보다 먼저 복사한다.
    await t.app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    fs.cpSync(t.app.dataDir, saved, { recursive: true });
    while (gw.cleanups.length > 0) await gw.cleanups.pop()!();

    const again = await gw.launchTelegram({
      createAlpha: false,
      prepare: () => fs.cpSync(saved, process.env["SPONGE_DATA_DIR"]!, { recursive: true }),
    });
    again.api.say(DM, "이어서");
    await again.untilFinalized(1);
    const { messages } = gw.requests().at(-1)!;
    expect(JSON.stringify(messages)).toContain("[사진 1장] 기억해 줘");
    expect(lastTurn({ messages }).types).not.toContain("image");
  });
});

/** 이 요청의 마지막 메시지에 실린 도구 결과의 글과 그림. */
function toolResult(request: { messages: unknown[] }): { text: string; pictures: string[] } {
  const { content } = request.messages.at(-1) as { content: Array<Block & { content?: string | Block[] }> };
  const blocks = content.flatMap((b) => (Array.isArray(b.content) ? b.content : [{ type: "text", text: b.content ?? b.text ?? "" }, b]));
  return {
    text: blocks.map((b) => b.text ?? "").join("\n"),
    pictures: blocks.flatMap((b) => (b.type === "image" && b.source ? [b.source.data] : [])),
  };
}
const ID = /\d{4}-\d{2}-\d{2}\/[0-9-]+-[0-9a-f]{8}\.(?:jpg|png)/;

describe("지난 턴의 사진 다시 보기 (T-2231)", () => {
  it("PE1·PE2·PE3 PM-16 다음 턴에 목록에서 골라 다시 열고, 재기동 뒤에도 열리며, 그룹에는 없고, 지워지면 지워졌다고 답한다", async () => {
    const saved = fs.mkdtempSync(path.join(os.tmpdir(), "telegram-photo-"));
    onTestFinished(() => fs.rmSync(saved, { recursive: true, force: true }));
    const bytes = jpeg("다시-볼-사진-".repeat(8));
    const base64 = bytes.toString("base64");
    const view = async (t: { api: { say: (user: typeof DM, text: string) => unknown }; untilFinalized: (n: number) => Promise<unknown> }, input: Record<string, unknown>, nth: number) => {
      gw.queue([{ name: "picture_view", input }]);
      t.api.say(DM, "아까 그 사진");
      await t.untilFinalized(nth);
      expect(gw.pending()).toEqual([]);
      return toolResult(gw.requests().at(-1)!);
    };

    const t = await gw.launchTelegram();
    t.api.sendPhoto(DM, { files: [{ bytes }], caption: "기억해 줘" });
    await t.untilFinalized(1);
    const list = await view(t, {}, 2);
    expect(list.pictures).toEqual([]);
    expect(list.text).toContain("기억해 줘");
    const id = ID.exec(list.text)![0];
    const opened = await view(t, { id }, 3);
    expect(opened.pictures).toEqual([base64]);
    expect(opened.text).toContain("the user sent it earlier in this conversation");
    expect(opened.text).not.toContain("outside page");
    expect(opened.text).not.toContain("someone else may have made it");

    const dataDir = process.env["SPONGE_DATA_DIR"]!;
    const files = filesUnder(dataDir);
    const kept = files.filter((file) => file.includes(`${path.sep}turn-pictures${path.sep}`));
    expect(kept).toHaveLength(1);
    expect(files.filter((file) => !kept.includes(file) && fs.readFileSync(file).includes(base64.slice(0, 60)))).toEqual([]);

    // 같은 프로젝트의 그룹 대화 — 목록에 없고, 이름으로 불러도 바이트가 나가지 않는다.
    const project = path.relative(path.join(dataDir, "state", "projects"), kept[0]!).split(path.sep)[0]!;
    const inGroup = await gw.run(t.client, chatIdToSessionKey(-100777, project), [{ name: "picture_view", input: { id }, evenIfHidden: true }]);
    expect((inGroup[0]!.tools ?? []).map((tool) => tool.name)).not.toContain("picture_view");
    expect(inGroup.length).toBe(2);
    expect(JSON.stringify(inGroup)).not.toContain(base64.slice(0, 60));

    await t.app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    fs.cpSync(t.app.dataDir, saved, { recursive: true });
    while (gw.cleanups.length > 0) await gw.cleanups.pop()!();
    const again = await gw.launchTelegram({
      createAlpha: false,
      prepare: () => fs.cpSync(saved, process.env["SPONGE_DATA_DIR"]!, { recursive: true }),
    });
    expect((await view(again, { id }, 1)).pictures).toEqual([base64]);

    const store = path.join(process.env["SPONGE_DATA_DIR"]!, "state", "projects", project, "turn-pictures", id.slice(0, 10));
    fs.rmSync(store, { recursive: true });
    const gone = await view(again, { id }, 2);
    expect(gone.pictures).toEqual([]);
    expect(gone.text).toContain("no longer kept");
    expect(again.count("agent.run.completed")).toBe(2);
  });

  it("PE4 거부로 끝난 사진 턴의 글은 목록과 다시 열기에 실리지 않는다", async () => {
    const t = await gw.launchTelegram();
    gw.refuseNext();
    t.api.sendPhoto(DM, { files: [{ bytes: png("거부된 사진") }], caption: "거부될 글" });
    await t.untilFinalized(1);
    const before = gw.requests().length;
    gw.queue([{ name: "picture_view", input: {} }]);
    t.api.say(DM, "사진 목록");
    await t.untilFinalized(2);
    const list = toolResult(gw.requests().at(-1)!);
    const id = ID.exec(list.text)![0];
    gw.queue([{ name: "picture_view", input: { id } }]);
    t.api.say(DM, "그거 열어 봐");
    await t.untilFinalized(3);
    expect(toolResult(gw.requests().at(-1)!).pictures).toHaveLength(1);
    expect(JSON.stringify(gw.requests().slice(before))).not.toContain("거부될 글");
  });

  it("PF1·PF2 T-2259 기록을 못 읽으면 사진이 없다고 답하지 않는다 — 일부만 읽혔으면 그렇다고 붙인다", async () => {
    const t = await gw.launchTelegram();
    t.api.sendPhoto(DM, { files: [{ bytes: png("못 읽을 기록의 사진") }], caption: "기억해 줘" });
    await t.untilFinalized(1);
    const record = filesUnder(process.env["SPONGE_DATA_DIR"]!).find(
      (file) => file.endsWith(".jsonl") && fs.readFileSync(file, "utf8").includes('"pictures":'),
    )!;
    let turn = 1;
    const view = async (input: Record<string, unknown>) => {
      gw.queue([{ name: "picture_view", input }]);
      t.api.say(DM, "아까 그 사진");
      await t.untilFinalized(++turn);
      return toolResult(gw.requests().at(-1)!);
    };
    fs.appendFileSync(record, '{"role":"user","te\n');
    const partial = await view({});
    const id = ID.exec(partial.text)![0];
    expect(partial.text).toContain(MODEL_COPY.results.pictureView.listPartial);
    expect((await view({ id })).pictures).toHaveLength(1);

    for (const input of [{}, { id }]) {
      fs.writeFileSync(record, '{"role":"user","te\n');
      const failed = await view(input);
      expect(failed.text).toContain(MODEL_COPY.results.pictureView.readFailed);
      expect(failed.text).not.toContain("has not sent any picture");
      expect(failed.text).not.toContain("No picture");
      expect(failed.pictures).toEqual([]);
    }
  });

  it("PE5 보낸 그 턴에서도 목록 맨 위에 있고 열린다", async () => {
    const t = await gw.launchTelegram();
    const bytes = png("이번 턴의 사진");
    t.api.sendPhoto(DM, { files: [{ bytes: png("앞 사진") }], caption: "앞" });
    await t.untilFinalized(1);
    gw.queue([{ name: "picture_view", input: {} }]);
    t.api.sendPhoto(DM, { files: [{ bytes }], caption: "이번" });
    await t.untilFinalized(2);
    const [, first = ""] = toolResult(gw.requests().at(-1)!).text.split("\n");
    expect(first).toContain("이번");
    gw.queue([{ name: "picture_view", input: { id: ID.exec(first)![0] } }]);
    t.api.say(DM, "다시");
    await t.untilFinalized(3);
    expect(toolResult(gw.requests().at(-1)!).pictures).toEqual([bytes.toString("base64")]);
  });
});
