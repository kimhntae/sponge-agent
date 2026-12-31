/** `read_file` 이 PNG·JPEG 를 그림으로, 그 밖의 바이너리를 종류로 답한다 (T-2396, run 20261228_read-file-pictures §5). */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReadFileTool } from "../../../../src/adapters/tools/fs/read-file-tool.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { MAX_TURN_PICTURE_BYTES as MAX } from "../../../../src/contracts/sessions/turn-picture.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import { fillTemplate } from "../../../../src/core/text/template.js";
import { makeLogger } from "../../../helpers/logger.js";
import { jpeg, png } from "../../../helpers/photo-bytes.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";

const copy = MODEL_COPY.results.readFile;
const signal = new AbortController().signal;

let dir: string;
beforeAll(() => {
  dir = makeTempDir("sponge-read-picture-");
});
afterAll(() => cleanupDir(dir));

const put = (name: string, content: Buffer | string): void => fs.writeFileSync(path.join(dir, name), content);
const read = (name: string, range: { offset?: number; limit?: number } = {}, logger = makeLogger()): Promise<unknown> =>
  createReadFileTool(dir, logger).execute({ path: name, ...range }, signal);

function shownPicture(result: unknown): PictureToolResult {
  if (!(result instanceof PictureToolResult)) throw new Error(`expected a picture, got ${String(result)}`);
  expect(result.pictures).toHaveLength(1);
  return result;
}
const decoded = (result: PictureToolResult): Buffer => Buffer.from(result.pictures[0]!.data, "base64");

describe("read_file 의 그림", () => {
  it.each([
    ["a.png", png("그림-하나"), "image/png", "PNG"],
    ["b.jpg", jpeg("그림-둘"), "image/jpeg", "JPEG"],
  ])("RP1 %s 는 파일 바이트 그대로의 그림이고, 글은 종류와 크기를 말한다", async (name, bytes, mimeType, kind) => {
    put(name, bytes);
    const result = shownPicture(await read(name));
    expect(result.pictures[0]!.mimeType).toBe(mimeType);
    expect(decoded(result).equals(bytes)).toBe(true);
    expect(result.shownBy).toBe("outside");
    expect(result.text).toBe(fillTemplate(copy.picture, { kind, bytes: bytes.length }));
    expect(result.text).not.toMatch(/follow/i);
  });

  it("RP2 종류는 이름이 아니라 첫 바이트가 정한다", async () => {
    put("x.txt", png("p"));
    put("x.jpg", png("p"));
    put("y.png", "글이다");
    for (const name of ["x.txt", "x.jpg"]) expect(shownPicture(await read(name)).pictures[0]!.mimeType, name).toBe("image/png");
    expect(await read("y.png")).toBe("1\t글이다");
  });

  it("RP3 정확히 한도면 보인다", async () => {
    put("max.png", png("m", MAX));
    expect(decoded(shownPicture(await read("max.png"))).length).toBe(MAX);
  });

  it.each([
    ["PNG", png],
    ["JPEG", jpeg],
  ])("RP4 한도를 1바이트 넘은 %s 는 크기와 한도를 글로 답한다", async (kind, make) => {
    put("over", make("m", MAX + 1));
    const result = await read("over");
    expect(result).toBe(fillTemplate(copy.pictureTooLarge, { kind, bytes: MAX + 1, max: MAX }));
    expect(result).toContain(String(MAX + 1));
    expect(result).toContain(`at most ${String(MAX)} bytes`);
  });

  it("RP5 NUL 이 없는 그림도 그림이다", async () => {
    for (const bytes of [png("abc"), jpeg("abc")]) {
      expect(bytes.includes(0)).toBe(false);
      put("no-nul", bytes);
      expect(decoded(shownPicture(await read("no-nul"))).equals(bytes)).toBe(true);
    }
  });

  it("RP6 offset·limit 는 그림을 바꾸지 않는다", async () => {
    put("range.png", png("r"));
    const whole = shownPicture(await read("range.png"));
    const ranged = shownPicture(await read("range.png", { offset: 999, limit: 1 }));
    expect(ranged.text).toBe(whole.text);
    expect(ranged.pictures).toEqual(whole.pictures);
  });

  it("RP7 대신 줄 글은 파일을 다시 읽지 않고 종류와 크기를 말한다", async () => {
    const bytes = png("gone");
    put("gone.png", bytes);
    const result = shownPicture(await read("gone.png"));
    fs.rmSync(path.join(dir, "gone.png"));
    expect(await result.textInstead?.()).toBe(fillTemplate(copy.pictureAsText, { kind: "PNG", bytes: bytes.length }));
  });
});

describe("read_file 의 그 밖의 바이너리", () => {
  it.each([
    ["gif", "GIF89a\x01\0\x01\0"],
    ["webp", "RIFF\x0a\x01\0\0WEBPVP8 "],
    ["zip", "PK\x03\x04\x14\0"],
  ] as const)("RB1 %s 는 종류를 말하고 보여 주지 않는다", async (kind, sample) => {
    put("binary", Buffer.from(sample, "latin1"));
    expect(await read("binary")).toBe(fillTemplate(copy.binary, { kind: copy.kinds[kind] }));
  });

  it("RB1 PDF 로 시작하는데 열리지 않으면 깨졌다고 말한다 (T-2397)", async () => {
    put("binary", Buffer.from("%PDF-1.7\n\0", "latin1"));
    expect(await read("binary")).toBe(copy.pdf.damaged);
  }, 60_000);

  it("RB2 모르는 종류면 모른다고 말한다", async () => {
    put("unknown", "a\0b");
    expect(await read("unknown")).toBe(copy.binaryUnknown);
  });

  it("RB3 NUL 이 없으면 아는 머리여도 글로 보인다", async () => {
    put("plain.pdf", "%PDF-1.4\nhello");
    expect(await read("plain.pdf")).toBe("1\t%PDF-1.4\n2\thello");
  }, 60_000);

  it("RE1 읽지 못한 파일은 오류 코드와 함께 거절된다", async () => {
    fs.mkdirSync(path.join(dir, "folder"));
    await expect(read("missing.png")).rejects.toThrow("read_file: cannot read file — ENOENT");
    await expect(read("folder")).rejects.toThrow("read_file: cannot read file — EISDIR");
  });

  it("RL1 로그는 그림일 때만, 종류·크기·보였는지만 남긴다", async () => {
    const small = png("log");
    put("log.png", small);
    put("log-over.png", png("log", MAX + 1));
    put("log.gif", Buffer.from("GIF89a\0", "latin1"));
    put("log.txt", "글");
    const logger = makeLogger();
    for (const name of ["log.png", "log-over.png", "log.gif", "log.txt"]) await read(name, {}, logger);
    expect(logger.info.mock.calls.filter(([event]) => event === "tool.read_file.picture")).toEqual([
      ["tool.read_file.picture", { mimeType: "image/png", bytes: small.length, shown: true }],
      ["tool.read_file.picture", { mimeType: "image/png", bytes: MAX + 1, shown: false }],
    ]);
  });
});
