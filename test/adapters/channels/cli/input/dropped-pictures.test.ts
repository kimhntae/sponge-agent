/**
 * T-2395 §5 DP — 붙여넣은 덩어리가 통째로 이미지 파일인지의 판정과 읽기. 파일은 임시 폴더에 실제로 만든다.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDroppedPictureReader } from "../../../../../src/adapters/channels/cli/input/dropped-pictures.js";
import { jpeg, png } from "../../../../helpers/photo-bytes.js";

const LIMIT = 5 * 1024 * 1024;
let dir = "";
const file = (name: string, bytes: Buffer = png(name)): string => {
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return path;
};
const read = (pasted: string, attached = 0) => createDroppedPictureReader({ homeDir: dir })(pasted, attached);
const names = (pasted: string) => read(pasted)?.attached.map((a) => a.name);
const reasons = (pasted: string, attached = 0) => read(pasted, attached)?.rejected.map((r) => r.reason);

beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "sponge-drop-")); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

describe("dropped-pictures (T-2395)", () => {
  it.each(["a.png", "b.jpg", "c.jpeg", "D.PNG"])("DP1 절대 경로와 ~/ 경로: %s", (name) => {
    const bytes = name.toLowerCase().endsWith("png") ? png(name) : jpeg(name);
    const path = file(name, bytes);
    const mimeType = name.toLowerCase().endsWith("png") ? "image/png" : "image/jpeg";
    for (const pasted of [path, `~/${name}`]) {
      expect(read(pasted)).toEqual({ attached: [{ name, picture: { mimeType, data: bytes.toString("base64") } }], rejected: [] });
    }
  });

  it("DP2 공백·한글·괄호 이름을 맨 경로·따옴표·역슬래시로", () => {
    const path = file("화면 캡처 (1).png");
    const escaped = path.replace(/([ ()])/g, "\\$1");
    for (const pasted of [path, `'${path}'`, `"${path}"`, escaped]) expect(names(pasted)).toEqual(["화면 캡처 (1).png"]);
  });

  it("DP3 끝의 공백·줄바꿈", () => {
    const path = file("e.png");
    for (const end of [" ", "\n", "\r\n"]) expect(names(`${path}${end}`)).toEqual(["e.png"]);
  });

  it("DP4 두 파일은 적은 순서대로", () => {
    const one = file("one.png");
    const two = file("t w o.png");
    expect(names(`${two}\n${one}`)).toEqual(["t w o.png", "one.png"]);
    expect(names(`${one} '${two}'`)).toEqual(["one.png", "t w o.png"]);
  });

  it("DP5 없는 파일·폴더·상대 경로·이미지가 아닌 파일은 글", () => {
    mkdirSync(join(dir, "folder.png"));
    file("f.png");
    file("note.txt", Buffer.from("x"));
    for (const pasted of [join(dir, "none.png"), join(dir, "folder.png"), "f.png", join(dir, "note.txt")]) {
      expect(read(pasted)).toBeUndefined();
    }
  });

  it("DP6 글이나 없는 경로가 섞이면 통째로 글", () => {
    const path = file("g.png");
    expect(read(`${path} 이거 뭐야?`)).toBeUndefined();
    expect(read(`${path} ${join(dir, "none.png")}`)).toBeUndefined();
  });

  it("DP7·DP8 빈 글·닫히지 않은 따옴표·긴 글은 던지지 않고 글", () => {
    for (const pasted of ["", "   \n", `'${file("h.png")}`, "/x ".repeat(30_000), `/${"a".repeat(100_000)}.png`, "/a\u0000.png"]) {
      expect(read(pasted)).toBeUndefined();
    }
  });

  it("DP9 형식은 이름이 아니라 내용으로 판정한다", () => {
    expect(reasons(file("text.png", Buffer.from("hello")))).toEqual(["format"]);
    expect(read(file("really-jpeg.png", jpeg("j")))?.attached[0]?.picture.mimeType).toBe("image/jpeg");
  });

  it.each(["a.webp", "a.heic", "a.gif"])("DP10 %s 는 format 거절", (name) => {
    expect(reasons(file(name, Buffer.from("RIFFxxxx")))).toEqual(["format"]);
  });

  it("DP11 5MB 는 붙고 1바이트 더는 size 거절", () => {
    expect(names(file("max.png", png("m", LIMIT)))).toEqual(["max.png"]);
    expect(reasons(file("over.png", png("o", LIMIT + 1)))).toEqual(["size"]);
  });

  it("DP12 한 메시지에 10장까지", () => {
    const three = [file("n1.png"), file("n2.png"), file("n3.png")].join("\n");
    expect(read(three, 9)?.attached.map((a) => a.name)).toEqual(["n1.png"]);
    expect(reasons(three, 9)).toEqual(["count", "count"]);
    expect(reasons(file("n4.png"), 10)).toEqual(["count"]);
  });

  it.skipIf(process.getuid?.() === 0)("DP13 읽기 권한이 없으면 unreadable", () => {
    const path = file("locked.png");
    chmodSync(path, 0o000);
    expect(reasons(path)).toEqual(["unreadable"]);
  });

  it("DP14 맞는 파일은 붙고 큰 파일만 거절", () => {
    const ok = file("ok.png");
    const big = file("big.png", png("b", LIMIT + 1));
    expect(read(`${ok}\n${big}`)).toMatchObject({ attached: [{ name: basename(ok) }], rejected: [{ name: "big.png", reason: "size" }] });
  });
});
