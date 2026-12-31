/**
 * T-2398 — 소유자가 Telegram 으로 보낸 파일이 실제 Gateway 조립을 지나 상태 폴더에 남고, 모델에는 안내만 간다. PDF 는 원본도 간다(T-2410).
 * 진짜 grammy·저장소·기록·anthropic executor 이고, Bot API 와 모델 응답만 대역이다.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { receivedFileId } from "../../src/platform/received-files/received-file-id.js";
import { telegramText } from "../../src/adapters/channels/telegram/telegram-text.js";
import { FAKE_TOKEN } from "../helpers/fake-telegram-api.js";
import { png } from "../helpers/photo-bytes.js";
import { DM, useTelegramFakeGateway } from "../helpers/telegram-fake-gateway.js";

const gw = useTelegramFakeGateway();
const filesUnder = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).sort();
const within = (files: string[], folder: string) => files.filter((file) => file.includes(`${path.sep}${folder}${path.sep}`));

describe("Telegram 파일 (T-2398)", () => {
  it("E1~E4 WM-02 파일은 상태 폴더에만 남고, 모델은 그 턴에만 안내를 받으며, 로그에 주소와 이름이 없다", async () => {
    const t = await gw.launchTelegram();
    const dataDir = process.env["SPONGE_DATA_DIR"]!;
    const homes = path.join(dataDir, "projects");
    t.api.say(DM, "안녕");
    await t.untilFinalized(1);
    const homeBefore = filesUnder(homes);

    const body = Buffer.from("%PDF-1.7 e2e-파일-본문-".repeat(8));
    t.api.sendDocument(DM, { file: { bytes: body }, caption: "요약해줘" });
    await t.untilFinalized(2);
    const first = JSON.stringify(gw.requests().at(-1)!.messages);
    expect(first).toContain("[파일 1개] 요약해줘");
    expect(first).toContain("report.pdf");
    expect(first).toContain("pages are attached");
    const pdf = { type: "document", source: { type: "base64", media_type: "application/pdf", data: body.toString("base64") } };
    expect(first).toContain(JSON.stringify(pdf));
    const kept = within(filesUnder(dataDir), "received-files");
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatch(/state\/projects\/[^/]+\/received-files\/\d{4}-\d{2}-\d{2}\/report\.pdf$/);
    expect(fs.readFileSync(kept[0]!).equals(body)).toBe(true);
    expect(filesUnder(homes)).toEqual(homeBefore);

    t.api.say(DM, "이어서");
    await t.untilFinalized(3);
    const second = JSON.stringify(gw.requests().at(-1)!.messages);
    expect(second).toContain("[파일 1개] 요약해줘");
    expect(second).not.toContain("report.pdf");
    expect(second).not.toContain('"document"');

    const shot = png("e2e 그림");
    t.api.sendDocument(DM, { file: { bytes: shot }, name: "shot.png", type: "image/png" });
    await t.untilFinalized(4);
    const pictured = JSON.stringify(gw.requests().at(-1)!.messages.at(-1));
    expect(pictured).toContain(shot.toString("base64"));
    expect(pictured).toContain("[사진 1장] [파일 1개]");
    const files = filesUnder(dataDir);
    expect(within(files, "received-files").map((file) => path.basename(file))).toEqual(["report.pdf", "shot.png"]);
    expect(within(files, "turn-pictures")).toHaveLength(1);

    const before = gw.requests().length;
    await t.api.handled(t.api.sendFromUser(DM, { voice: { file_id: "v", file_unique_id: "v", duration: 1 } }).updateId);
    expect(t.sent(DM).filter((text) => text === telegramText("ko").unsupportedKind)).toHaveLength(1);
    expect(gw.requests()).toHaveLength(before);

    // 로그와 데이터 폴더의 나머지(대화 기록·디버그 기록)에 토큰·주소·이름이 없다.
    const written = files.filter((file) => !within([file], "received-files").length && !within([file], "turn-pictures").length);
    const text = [...written.map((file) => fs.readFileSync(file, "utf8")), JSON.stringify(t.app.logs())].join("\n");
    for (const secret of [FAKE_TOKEN, "/file/bot", "report.pdf", body.toString("base64").slice(0, 60)]) expect(text).not.toContain(secret);
  });
});

/** 이 요청의 마지막 메시지에 실린 도구 결과의 글. */
const toolText = (request: { messages: unknown[] }): string => JSON.stringify(request.messages.at(-1));
const ID = /\d{4}-\d{2}-\d{2}-[0-9a-f]{16}/;

describe("받은 파일을 다시 열기 (T-2409)", () => {
  it("E1 안내의 id 로 같은 턴에 읽는다 — 도구를 쓰기 전의 기록과 로그에는 이름이 없다", async () => {
    const t = await gw.launchTelegram();
    const dataDir = process.env["SPONGE_DATA_DIR"]!;
    t.api.sendDocument(DM, { file: { bytes: Buffer.from("e2e 본문 한 줄") }, name: "secret-name.txt", type: "text/plain", caption: "봐줘" });
    await t.untilFinalized(1);
    const id = ID.exec(JSON.stringify(gw.requests().at(-1)!.messages))![0];
    const outside = () => filesUnder(dataDir).filter((file) => !within([file], "received-files").length).map((file) => fs.readFileSync(file, "utf8")).join("\n");
    expect(outside()).toContain(id);
    expect(outside()).not.toContain("secret-name");

    // 대본은 보내기 전에 정해지므로 id 는 이름과 날짜로 안다 — 같은 이름의 둘째 파일은 "-2" 로 남는다.
    const day = id.slice(0, 10);
    const second = receivedFileId({ day, name: "secret-name-2.txt" });
    gw.queue([{ name: "received_file", input: { id: second } }]);
    t.api.sendDocument(DM, { file: { bytes: Buffer.from("둘째 본문") }, name: "secret-name.txt", type: "text/plain", caption: "읽어줘" });
    await t.untilFinalized(2);
    expect(gw.pending()).toEqual([]);
    expect(toolText(gw.requests().at(-1)!)).toContain("둘째 본문");
    expect(JSON.stringify(gw.requests().at(-1)!.messages)).toContain(`with id ${second}`);
    expect(JSON.stringify(t.app.logs())).not.toContain("secret-name");
  });

  it("E2·E3 PM-02 다음 턴에 목록에서 골라 묻지 않고 작업 폴더로 꺼내고, 다시 띄운 뒤에도 열린다", async () => {
    const saved = fs.mkdtempSync(path.join(os.tmpdir(), "telegram-file-"));
    onTestFinished(() => fs.rmSync(saved, { recursive: true, force: true }));
    const zip = Buffer.from("PK\x03\x04\0e2e", "latin1");
    const t = await gw.launchTelegram();
    t.api.sendDocument(DM, { file: { bytes: zip }, name: "a.zip", type: "application/zip" });
    await t.untilFinalized(1);
    gw.queue([{ name: "received_file", input: {} }]);
    t.api.say(DM, "아까 그 파일");
    await t.untilFinalized(2);
    const list = toolText(gw.requests().at(-1)!);
    expect(list).toContain("a.zip");
    const id = ID.exec(list)![0];

    const kept = within(filesUnder(process.env["SPONGE_DATA_DIR"]!), "received-files");
    const project = kept[0]!.split(`${path.sep}received-files${path.sep}`)[0]!.split(path.sep).at(-1)!;
    const target = path.join(process.env["SPONGE_DATA_DIR"]!, "projects", project, "work", "out.zip");
    gw.queue([{ name: "received_file", input: { id, copy_to: target } }]);
    t.api.say(DM, "꺼내줘");
    await t.untilFinalized(3);
    expect(toolText(gw.requests().at(-1)!)).toContain("Copied the whole file");
    expect(fs.readFileSync(target).equals(zip)).toBe(true);
    expect(fs.readFileSync(kept[0]!).equals(zip)).toBe(true);

    await t.app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    fs.cpSync(t.app.dataDir, saved, { recursive: true });
    while (gw.cleanups.length > 0) await gw.cleanups.pop()!();
    const again = await gw.launchTelegram({ createAlpha: false, prepare: () => fs.cpSync(saved, process.env["SPONGE_DATA_DIR"]!, { recursive: true }) });
    gw.queue([{ name: "received_file", input: { id } }]);
    again.api.say(DM, "이어서");
    await again.untilFinalized(1);
    expect(toolText(gw.requests().at(-1)!)).toContain(`${String(zip.length)} bytes`);
  });
});
