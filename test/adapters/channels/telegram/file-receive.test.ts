/** T-2398 — 파일 하나 받기: 한도, 시간, 형식, 저장 실패, 그리고 토큰·주소·이름이 로그에 나오지 않는 것. */
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import { createTelegramBot, telegramFileRoot } from "../../../../src/adapters/channels/telegram/create-bot.js";
import {
  FILE_TIMEOUT_MS,
  MAX_RECEIVED_FILE_BYTES,
  TelegramFileReceiver,
  type TelegramDocument,
} from "../../../../src/adapters/channels/telegram/file-receive.js";
import { TelegramPhotoDownloader } from "../../../../src/adapters/channels/telegram/photo-download.js";
import { MAX_TURN_PICTURE_BYTES } from "../../../../src/contracts/sessions/turn-picture.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { FAKE_TOKEN, startFakeTelegramApi, TELEGRAM_ERRORS, type FakePhotoFile } from "../../../helpers/fake-telegram-api.js";
import { jpeg, png } from "../../../helpers/photo-bytes.js";

const KEY = normalizeStoreSessionKey("project:main:receive");
const NAME = "비밀-이름.pdf";
const never = () => new AbortController().signal;

type Setup = {
  /** 파일 주소의 뿌리와 `getFile` 의 답을 바꾼다. */
  readonly root?: string;
  readonly filePath?: string;
  readonly abortAfter?: (ms: number) => AbortSignal;
  readonly fileError?: Error;
  readonly pictureError?: Error;
};

async function setup(options: Setup = {}) {
  const api = await startFakeTelegramApi();
  onTestFinished(() => api.close());
  const logger = new InMemoryStructuredLogger();
  const files: { name: string; bytes: Buffer }[] = [];
  const pictures: string[] = [];
  const source = {
    api: options.filePath === undefined ? createTelegramBot(FAKE_TOKEN, api.root).api : { getFile: async () => ({ file_id: "x", file_unique_id: "u", file_path: options.filePath! }) },
    fileRoot: telegramFileRoot(FAKE_TOKEN, options.root ?? api.root),
    abortAfter: options.abortAfter ?? never,
    logger,
  };
  const receiver = new TelegramFileReceiver({
    ...source,
    files: {
      save: async (_key, file) => {
        if (options.fileError) throw options.fileError;
        files.push({ name: file.name, bytes: Buffer.from(file.bytes) });
        return { day: "2026-12-28", name: file.name };
      },
    },
    pictures: {
      save: async (_key, picture) => {
        if (options.pictureError) throw options.pictureError;
        pictures.push(picture.mimeType);
        return { id: "p1" };
      },
    },
  });
  let next = 1;
  const receive = (file: FakePhotoFile, document: Partial<TelegramDocument> = {}, signal = never()) => {
    api.sendDocument({ chatId: 1 }, { file });
    const size = file.announce === undefined ? file.bytes.length : file.announce;
    return receiver.receive(KEY, { file_id: `file${next++}`, file_name: NAME, mime_type: "application/pdf", ...(size === null ? {} : { file_size: size }), ...document }, signal);
  };
  const failures = () => logger.snapshot().map((r) => [r.event, r["reason"]]);
  /** 로그 어디에도 토큰·주소·이름이 없다. */
  const cleanLog = () => {
    const logged = JSON.stringify(logger.snapshot());
    for (const secret of [FAKE_TOKEN, "/file/bot", "documents/", "127.0.0.1", "비밀", "http:"]) expect(logged).not.toContain(secret);
  };
  return { api, receiver, receive, files, pictures, logger, failures, cleanLog, source };
}

async function server(listener: RequestListener): Promise<string> {
  const http = createServer(listener);
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    http.closeAllConnections();
    http.close();
  });
  return `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
}

const TOO_LARGE = { kind: "missed", why: "too_large", name: NAME };
const FAILED = { kind: "missed", why: "failed", name: NAME };

describe("Telegram 파일 받기 (T-2398)", () => {
  it("D1 정확히 20MB 는 받고 한 바이트 더 크면 받지 않는다", async () => {
    expect(MAX_RECEIVED_FILE_BYTES).toBe(20_971_520);
    const t = await setup();
    const limit = Buffer.alloc(MAX_RECEIVED_FILE_BYTES, 1);
    expect(await t.receive({ bytes: limit })).toMatchObject({ kind: "received", file: { size: MAX_RECEIVED_FILE_BYTES } });
    expect(t.files[0]!.bytes.equals(limit)).toBe(true);
    expect(await t.receive({ bytes: Buffer.alloc(MAX_RECEIVED_FILE_BYTES + 1), announce: null })).toEqual(TOO_LARGE);
    expect(t.files).toHaveLength(1);
  });

  it("D2·D7 작게 알린 파일이 끝없이 오면 넘는 순간 끊고, 크기를 안 적은 파일은 세며 받는다", async () => {
    let sent = 0;
    let cut = false;
    const chunk = Buffer.alloc(1024 * 1024);
    const root = await server((_req, res) => {
      res.on("close", () => {
        cut = true;
      });
      const more = (): void => {
        if (res.destroyed) return;
        sent += chunk.length;
        res.write(chunk) ? setImmediate(more) : res.once("drain", more);
      };
      more();
    });
    const endless = await setup({ root, filePath: "documents/a.bin" });
    expect(await endless.receive({ bytes: Buffer.from("x"), announce: 10 })).toEqual(TOO_LARGE);
    await endless.api.until("보내던 쪽이 끊김", () => cut);
    expect(sent).toBeLessThan(MAX_RECEIVED_FILE_BYTES * 3);
    expect(endless.failures()).toEqual([["telegram.file.download_failed", "too_large"]]);
    endless.cleanLog();

    const t = await setup();
    expect(await t.receive({ bytes: Buffer.from("본문"), announce: null })).toEqual({
      kind: "received",
      file: { id: expect.stringMatching(/^2026-12-28-[0-9a-f]{16}$/), name: NAME, type: "application/pdf", size: 6, shownAsPicture: false },
    });
  });

  it("D3·D7 알린 크기가 넘으면 묻지도 않고, 서버가 너무 크다고 해도 같은 이유다", async () => {
    const t = await setup();
    expect(await t.receive({ bytes: Buffer.from("x"), announce: MAX_RECEIVED_FILE_BYTES + 1 })).toEqual(TOO_LARGE);
    expect(t.api.calls("getFile")).toHaveLength(0);
    t.api.fail("getFile", { times: 1, with: TELEGRAM_ERRORS.fileTooBig });
    expect(await t.receive({ bytes: Buffer.from("x"), announce: null })).toEqual(TOO_LARGE);
    expect(t.failures()).toEqual([["telegram.file.download_failed", "too_large"], ["telegram.file.download_failed", "too_large"]]);
    t.cleanLog();
  });

  it("D4·D7 120초가 되면 실패다", async () => {
    let now = 0;
    const waits: { at: number; controller: AbortController }[] = [];
    const advance = (ms: number) => {
      now += ms;
      for (const wait of waits) if (wait.at <= now) wait.controller.abort();
    };
    const t = await setup({
      abortAfter: (ms) => {
        const controller = new AbortController();
        waits.push({ at: now + ms, controller });
        return controller.signal;
      },
    });
    onTestFinished(t.api.holdFiles());
    let done = false;
    const pending = t.receive({ bytes: Buffer.from("x") }).finally(() => {
      done = true;
    });
    await t.api.until("파일 요청", () => t.api.fileRequests.length === 1);
    advance(119_999);
    await new Promise((resolve) => setImmediate(resolve));
    expect(done).toBe(false);
    advance(1);
    expect(await pending).toEqual(FAILED);
    expect([FILE_TIMEOUT_MS, waits.length]).toEqual([120_000, 1]);
    expect(t.failures()).toEqual([["telegram.file.download_failed", "timeout"]]);
    t.cleanLog();
  });

  it("D5·D7 다른 주소로 넘기면 따라가지 않는다", async () => {
    const asked: string[] = [];
    const root = await server((req, res) => {
      asked.push(req.url ?? "");
      if (asked.length === 1) res.writeHead(302, { location: "/second" }).end();
      else res.end("x");
    });
    const t = await setup({ root, filePath: "documents/a.bin" });
    expect(await t.receive({ bytes: Buffer.from("x") })).toEqual(FAILED);
    expect(asked).toHaveLength(1);
    expect(t.failures()).toEqual([["telegram.file.download_failed", "network"]]);
    t.cleanLog();
  });

  it.each(["../../bot/getMe", "/etc/passwd", "photos/..", "http://evil.test/a", "a?b", ""])("D6·D7 이상한 경로 %j 로는 요청하지 않는다", async (filePath) => {
    const t = await setup({ filePath });
    expect(await t.receive({ bytes: Buffer.from("x") })).toEqual(FAILED);
    expect(t.api.requests).toEqual([]);
    expect(t.api.fileRequests).toEqual([]);
    expect(t.failures()).toEqual([["telegram.file.download_failed", "file_path"]]);
    t.cleanLog();
  });

  it("D8 저장에 실패하면 코드만 적는다", async () => {
    const fileError = Object.assign(new Error(`EACCES: open '/srv/비밀/${NAME}'`), { code: "EACCES" });
    const t = await setup({ fileError });
    expect(await t.receive({ bytes: Buffer.from("x") })).toEqual(FAILED);
    const logged = t.logger.snapshot();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ event: "telegram.file.save_failed", sessionKey: KEY, errorCode: "EACCES" });
    t.cleanLog();
  });

  it("D9 사진도 너무 크다는 답을 같은 이유로 적는다", async () => {
    const t = await setup();
    t.api.fail("getFile", { times: 1, with: TELEGRAM_ERRORS.fileTooBig });
    const photos = new TelegramPhotoDownloader(t.source);
    expect(await photos.download([{ file_id: "x", file_unique_id: "u", width: 1, height: 1 }], never())).toBeUndefined();
    expect(t.failures()).toEqual([["telegram.photo.download_failed", "too_large"]]);
  });

  it("D10 종류는 그림이면 바이트로, 아니면 모양이 맞는 MIME 으로 정한다", async () => {
    const t = await setup();
    const typeOf = async (bytes: Buffer, mime_type: string | undefined) => {
      const { file_name, ...rest } = { file_name: NAME, ...(mime_type === undefined ? {} : { mime_type }) };
      const got = await t.receiver.receive(KEY, { file_id: t.api.sendDocument({ chatId: 1 }, { file: { bytes } }) && `file${++sent}`, file_name, ...rest }, never());
      return got.kind === "received" ? got.file.type : got.kind;
    };
    let sent = 0;
    expect(await typeOf(png("a"), "application/pdf")).toBe("image/png");
    expect(await typeOf(Buffer.from("%PDF-1.7"), "application/pdf")).toBe("application/pdf");
    expect(await typeOf(Buffer.from("x"), "text/plain\n지시")).toBe("application/octet-stream");
    expect(await typeOf(Buffer.from("x"), undefined)).toBe("application/octet-stream");
  });

  it("D11 5MB 이하의 PNG·JPEG 만 사진으로도 남는다", async () => {
    const t = await setup();
    for (const make of [png, jpeg]) {
      expect(await t.receive({ bytes: make("x", MAX_TURN_PICTURE_BYTES) })).toMatchObject({ kind: "received", file: { shownAsPicture: true }, picture: { id: "p1" } });
    }
    expect(t.pictures).toEqual(["image/png", "image/jpeg"]);
    for (const bytes of [png("x", MAX_TURN_PICTURE_BYTES + 1), Buffer.from("그림이 아닌 글")]) {
      const got = await t.receive({ bytes }, { file_name: "a.png" });
      expect(got).toMatchObject({ kind: "received", file: { name: "a.png", shownAsPicture: false } });
      expect(got).not.toHaveProperty("picture");
    }
    expect(t.pictures).toHaveLength(2);
    expect(t.files).toHaveLength(4);
  });

  it("D12 사진 저장만 실패하면 파일은 받은 것이다", async () => {
    const t = await setup({ pictureError: new Error("ENOSPC") });
    const got = await t.receive({ bytes: png("x") });
    expect(got).toMatchObject({ kind: "received", file: { shownAsPicture: false } });
    expect(got).not.toHaveProperty("picture");
    expect(t.files).toHaveLength(1);
    expect(t.failures()).toEqual([["telegram.photo.save_failed", undefined]]);
  });

  it("Q3 거둔 메시지의 받기는 기록 없이 끝난다", async () => {
    const t = await setup();
    onTestFinished(t.api.holdFiles());
    const cancel = new AbortController();
    const pending = t.receive({ bytes: Buffer.from("x") }, {}, cancel.signal);
    await t.api.until("파일 요청", () => t.api.fileRequests.length === 1);
    cancel.abort();
    expect(await pending).toEqual({ kind: "cancelled" });
    expect(t.logger.snapshot()).toEqual([]);
    expect(t.files).toEqual([]);
  });

  it("T-2410 F1 첫 바이트가 PDF 면 이름과 종류가 무엇이든 PDF 로 넘긴다", async () => {
    const t = await setup();
    const pdf = await t.receive({ bytes: Buffer.from("%PDF-1.7 x") }, { mime_type: "application/octet-stream", file_name: "a.bin" });
    expect(pdf).toMatchObject({ file: { name: "a.bin", type: "application/pdf", shownAsPicture: false, pdf: { day: "2026-12-28", name: "a.bin" } } });
    expect(t.pictures).toEqual([]);
  });

  it.each([
    ["글", Buffer.from("그냥 글")],
    ["zip", Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0])],
    ["중간에만 %PDF-", Buffer.from("x %PDF-1.7")],
    ["F3 PNG", png("a")],
  ])("T-2410 F2 이름과 종류만 PDF 인 %s 은 PDF 가 아니다", async (kind, bytes) => {
    const t = await setup();
    const received = await t.receive({ bytes });
    expect(received).toMatchObject({ file: { name: NAME, shownAsPicture: kind === "F3 PNG", type: kind === "F3 PNG" ? "image/png" : "application/pdf" } });
    expect(JSON.stringify(received)).not.toContain('"pdf":');
  });
});
