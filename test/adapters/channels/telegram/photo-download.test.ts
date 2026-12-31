/** T-2229 — 사진 한 장 받기: 크기 판 고르기, 상한, 형식, 시간, 그리고 봇 토큰이 어디에도 나오지 않는 것. */
import { describe, expect, it, onTestFinished } from "vitest";
import type { PhotoSize } from "grammy/types";
import { createTelegramBot, telegramFileRoot } from "../../../../src/adapters/channels/telegram/create-bot.js";
import { PHOTO_TIMEOUT_MS, TelegramPhotoDownloader } from "../../../../src/adapters/channels/telegram/photo-download.js";
import { MAX_TURN_PICTURE_BYTES } from "../../../../src/contracts/sessions/turn-picture.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { FAKE_TOKEN, startFakeTelegramApi, TELEGRAM_ERRORS, type FakePhotoFile } from "../../../helpers/fake-telegram-api.js";
import { jpeg, png } from "../../../helpers/photo-bytes.js";

async function setup(abort = new AbortController()) {
  const api = await startFakeTelegramApi();
  onTestFinished(() => api.close());
  const logger = new InMemoryStructuredLogger();
  const bounds: number[] = [];
  const downloader = new TelegramPhotoDownloader({
    api: createTelegramBot(FAKE_TOKEN, api.root).api,
    fileRoot: telegramFileRoot(FAKE_TOKEN, api.root),
    abortAfter: (ms) => {
      bounds.push(ms);
      return abort.signal;
    },
    logger,
  });
  /** 파일을 서버에 두고 업데이트에 실렸을 크기 판을 돌려준다. */
  const sizesOf = (files: FakePhotoFile[]): PhotoSize[] => {
    const before = api.requests.length;
    const start = nextFile;
    nextFile += files.length;
    api.sendPhoto({ chatId: 1 }, { files });
    expect(api.requests.length).toBe(before);
    return files.map((file, i) => ({
      file_id: `file${start + i}`,
      file_unique_id: "u",
      width: file.width ?? 100 * (i + 1),
      height: file.width ?? 100 * (i + 1),
      ...(file.announce === null ? {} : { file_size: file.announce ?? file.bytes.length }),
    }));
  };
  let nextFile = 1;
  const download = (files: FakePhotoFile[], signal = new AbortController().signal) => downloader.download(sizesOf(files), signal);
  const reasons = () => logger.snapshot().map((r) => r["reason"]);
  return { api, logger, downloader, download, reasons, bounds, abort };
}
const bytesOf = (picture: { data: string } | undefined) => picture && Buffer.from(picture.data, "base64");

describe("Telegram 사진 받기 (T-2229)", () => {
  it("P1 5MB 이하인 가장 큰 판만 요청한다", async () => {
    const t = await setup();
    const middle = jpeg("middle", 800_000);
    const got = await t.download([{ bytes: jpeg("s", 90_000) }, { bytes: middle }, { bytes: jpeg("big"), announce: 6_000_000 }]);
    expect(bytesOf(got)?.equals(middle)).toBe(true);
    expect(t.api.fileRequests).toEqual(["file2"]);
  });

  it("P1b·P2 크기를 적지 않거나 작게 적은 판이 실제로 넘으면 끊고 다음 작은 판을 받는다", async () => {
    for (const announce of [null, 1_000_000]) {
      const t = await setup();
      const small = jpeg("small");
      const got = await t.download([{ bytes: jpeg("tiny"), announce: null }, { bytes: small, announce: null }, { bytes: jpeg("big", MAX_TURN_PICTURE_BYTES * 2), announce }]);
      expect(bytesOf(got)?.equals(small)).toBe(true);
      expect(t.api.fileRequests).toEqual(["file3", "file2"]);
    }
  });

  it("P3 정확히 5,242,880바이트는 받고 한 바이트 더 크면 다음 판으로 간다", async () => {
    const t = await setup();
    expect(MAX_TURN_PICTURE_BYTES).toBe(5_242_880);
    expect(bytesOf(await t.download([{ bytes: jpeg("x", MAX_TURN_PICTURE_BYTES), announce: null }]))?.length).toBe(MAX_TURN_PICTURE_BYTES);
    const small = jpeg("small");
    expect(bytesOf(await t.download([{ bytes: small, announce: null }, { bytes: jpeg("x", MAX_TURN_PICTURE_BYTES + 1), announce: null }]))?.equals(small)).toBe(true);
  });

  it("P4 모든 판이 넘으면 실패이고 받지 않는다", async () => {
    const t = await setup();
    expect(await t.download([{ bytes: jpeg("a"), announce: 6_000_000 }])).toBeUndefined();
    expect(t.api.fileRequests).toEqual([]);
    expect(t.reasons()).toEqual(["too_large"]);
  });

  it("P5 형식은 바이트 머리로 정하고, 사진이 아니면 실패다", async () => {
    const t = await setup();
    expect((await t.download([{ bytes: jpeg("a") }]))?.mimeType).toBe("image/jpeg");
    expect((await t.download([{ bytes: png("a") }]))?.mimeType).toBe("image/png");
    for (const text of ["<html>nope</html>", "RIFF0000WEBPVP8 ", ""]) {
      expect(await t.download([{ bytes: Buffer.from(text), contentType: "image/jpeg" }])).toBeUndefined();
    }
    expect(t.reasons()).toEqual(["not_a_picture", "not_a_picture", "not_a_picture"]);
  });

  it("P6 30초 상한 하나가 장 전체에 걸리고, 지나면 그 장은 실패다", async () => {
    const t = await setup();
    const release = t.api.holdFiles();
    onTestFinished(release);
    const pending = t.download([{ bytes: jpeg("a") }]);
    await t.api.until("파일 요청", () => t.api.fileRequests.length === 1);
    t.abort.abort();
    expect(await pending).toBeUndefined();
    expect(t.bounds).toEqual([PHOTO_TIMEOUT_MS]);
    expect(PHOTO_TIMEOUT_MS).toBe(30_000);
    expect(t.reasons()).toEqual(["timeout"]);
  });

  it("P6b 큰 판에서 작은 판으로 넘어가도 상한을 새로 재지 않는다", async () => {
    const t = await setup();
    await t.download([{ bytes: jpeg("small"), announce: null }, { bytes: jpeg("x", MAX_TURN_PICTURE_BYTES + 1), announce: null }]);
    expect(t.api.fileRequests).toHaveLength(2);
    expect(t.bounds).toEqual([PHOTO_TIMEOUT_MS]);
  });

  it("P7·P8 성공이든 실패든 로그에 토큰과 파일 주소가 없다", async () => {
    const t = await setup();
    await t.download([{ bytes: jpeg("fine") }]);
    expect(t.logger.snapshot()).toEqual([]);
    await t.download([{ bytes: jpeg("a"), status: 404 }]);
    t.api.fail("getFile", { times: 1, with: TELEGRAM_ERRORS.badRequest });
    await t.download([{ bytes: jpeg("a") }]);
    const unreachable = new TelegramPhotoDownloader({
      api: { getFile: async () => ({ file_id: "x", file_unique_id: "u", file_path: "photos/a.jpg" }) },
      fileRoot: telegramFileRoot(FAKE_TOKEN, "http://127.0.0.1:1"),
      abortAfter: () => new AbortController().signal,
      logger: t.logger,
    });
    await unreachable.download([{ file_id: "x", file_unique_id: "u", width: 1, height: 1 }], new AbortController().signal);
    expect(t.reasons()).toEqual(["http", "get_file", "network"]);
    const logged = JSON.stringify(t.logger.snapshot());
    expect(logged).not.toContain(FAKE_TOKEN);
    expect(logged).not.toContain("/file/bot");
  });

  it.each(["../../bot/getMe", "/etc/passwd", "photos/..", "http://evil.test/a", "a?b", ""])("P7 이상한 경로 %j 로는 요청하지 않는다", async (file_path) => {
    const t = await setup();
    const downloader = new TelegramPhotoDownloader({
      api: { getFile: async () => ({ file_id: "x", file_unique_id: "u", file_path }) },
      fileRoot: telegramFileRoot(FAKE_TOKEN, t.api.root),
      abortAfter: () => new AbortController().signal,
      logger: t.logger,
    });
    expect(await downloader.download([{ file_id: "x", file_unique_id: "u", width: 1, height: 1 }], new AbortController().signal)).toBeUndefined();
    expect(t.reasons()).toEqual(["file_path"]);
    expect(t.api.requests).toEqual([]);
  });

  it("취소된 메시지의 받기는 기록 없이 끝난다", async () => {
    const t = await setup();
    onTestFinished(t.api.holdFiles());
    const cancel = new AbortController();
    const pending = t.download([{ bytes: jpeg("a") }], cancel.signal);
    await t.api.until("파일 요청", () => t.api.fileRequests.length === 1);
    cancel.abort();
    expect(await pending).toBeUndefined();
    expect(t.logger.snapshot()).toEqual([]);
  });
});
