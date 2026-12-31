/** 보여 줄 수 없는 파일의 종류를 첫 바이트로 말한다 (T-2396, run 20261228_read-file-pictures §5 K1~K4). */
import { describe, expect, it } from "vitest";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import { binaryKindOf, type BinaryKind } from "../../../src/core/tools/binary-kind.js";

const bytes = (latin1: string): Uint8Array => Buffer.from(latin1, "latin1");
const box = (brand: string): string => `\0\0\0\x18ftyp${brand}\0\0\0\0mif1`;

const SAMPLES: [BinaryKind, string][] = [
  ["gif", "GIF87a\x01\0\x01\0"],
  ["gif", "GIF89a\x01\0\x01\0"],
  ["webp", "RIFF\x0a\x01\0\0WEBPVP8 "],
  ["heif", box("heic")],
  ["heif", box("mif1")],
  ["avif", box("avif")],
  ["bmp", "BM\x36\x0a\0\0\0\0\0\0\x36\0\0\0"],
  ["tiff", "II*\0\x08\0\0\0"],
  ["tiff", "MM\0*\0\0\0\x08"],
  ["pdf", "%PDF-1.7\n\0"],
  ["zip", "PK\x03\x04\x14\0"],
  ["gzip", "\x1f\x8b\x08\0"],
  ["mp4", box("isom")],
  ["mp4", box("mp42")],
  ["mp4", box("qt  ")],
];

describe("binaryKindOf", () => {
  it.each(SAMPLES)("K1 %s — %j", (kind, sample) => {
    expect(binaryKindOf(bytes(sample))).toBe(kind);
  });

  it.each(SAMPLES)("K2 %s 를 어디서 잘라도 던지지 않고 다른 종류라 하지 않는다 — %j", (kind, sample) => {
    for (let length = 0; length <= sample.length; length++) {
      expect([kind, undefined], `${String(length)} bytes`).toContain(binaryKindOf(bytes(sample.slice(0, length))));
    }
  });

  it.each([
    ["RIFF 안의 WAVE", "RIFF\x0a\x01\0\0WAVEfmt "],
    ["ELF", "\x7fELF\x02\x01\x01\0\0\0\0\0\0\0\0\0"],
    ["0 만", "\0".repeat(16)],
    ["ftyp 가 다른 자리", "\0\0ftypisom\0\0\0\0\0\0"],
  ])("K3 모르는 바이트 — %s", (_name, sample) => {
    expect(binaryKindOf(bytes(sample))).toBeUndefined();
  });

  it("K4 이름표가 있는 종류와 알아보는 종류가 같다", () => {
    const kinds = MODEL_COPY.results.readFile.kinds;
    expect(Object.keys(kinds).sort()).toEqual([...new Set(SAMPLES.map(([kind]) => kind))].sort());
    for (const name of Object.values(kinds)) expect(name.trim()).not.toBe("");
  });
});
