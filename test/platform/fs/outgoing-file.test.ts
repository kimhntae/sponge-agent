/**
 * T-2437 — 보낼 파일을 읽는 한 곳(`outgoing-file.ts`). 실제 파일로 본다. 바꿔치기는 읽기 전에 한 번, 순서로 맞춘다.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_FILE_BYTES } from "../../../src/contracts/channels/file-send.js";
import { readOutgoingFile, type OutgoingFileRead } from "../../../src/platform/fs/outgoing-file.js";
import { resolveBin } from "../../helpers/git-env.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const LEAKS = /\.nofollow|\/proc\/self\/fd|\/\.vol\//;
const SECRET = "SECRET-MARK";
const isRoot = process.getuid?.() === 0;

let made: string;
let inside: string;
let outside: string;
let file: string;

beforeEach(() => {
  made = fs.realpathSync.native(makeTempDir("sponge-outgoing-"));
  inside = path.join(made, "inside");
  outside = path.join(made, "outside");
  file = path.join(inside, "a/b/f.txt");
  for (const [target, words] of [[file, "mine"], [path.join(outside, "b/f.txt"), SECRET], [path.join(outside, "f.txt"), SECRET]] as const) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, words);
  }
});
afterEach(() => cleanupDir(made));

/** 진짜를 치우고 그 이름을 링크로 만든다. */
function replace(name: string, to: string): void {
  fs.renameSync(name, `${name}-aside`);
  fs.symlinkSync(to, name);
}

function sized(size: number): string {
  const target = path.join(inside, "big.bin");
  fs.writeFileSync(target, "");
  fs.truncateSync(target, size);
  return target;
}

/** 실패 값은 코드만 담는다: 경로도 여는 이름도 없다 (OF-7). */
function expectFailure(read: OutgoingFileRead, code: string): void {
  expect(read).toEqual({ ok: false, code });
  expect(JSON.stringify(read)).not.toContain(made);
  expect(JSON.stringify(read)).not.toMatch(LEAKS);
}

const LINKS: Readonly<Record<string, () => void>> = {
  "첫 단 폴더": () => replace(path.join(inside, "a"), outside),
  "바로 위 폴더": () => replace(path.join(inside, "a/b"), outside),
  "마지막 이름": () => replace(file, path.join(outside, "f.txt")),
  "대상이 없는 링크": () => replace(file, path.join(outside, "none.txt")),
};

describe("readOutgoingFile", () => {
  it("OF-1 바이트를 그대로 준다", async () => {
    const bytes = Buffer.from([0x00, 0xff, 0x0a, 0x0d, 0x80, 0x00]);
    const target = path.join(inside, "주간 보고서.bin");
    fs.writeFileSync(target, bytes);
    const read = await readOutgoingFile({ path: target });
    expect(read.ok && Buffer.compare(read.bytes, bytes)).toBe(0);
  });

  it.each(Object.keys(LINKS))("PM-06 OF-2 %s 자리에 링크가 생겼으면 ELOOP", async (name) => {
    LINKS[name]!();
    expectFailure(await readOutgoingFile({ path: file }), "ELOOP");
  });

  it("OF-3 파일 자리에 FIFO 가 있으면 쓰는 쪽을 기다리지 않고 거절한다", { timeout: 5_000 }, async () => {
    const fifo = path.join(inside, "pipe");
    execFileSync(resolveBin("mkfifo"), [fifo]);
    expectFailure(await readOutgoingFile({ path: fifo }), "not-a-file");
  });

  it("OF-4 폴더는 파일이 아니다", async () => {
    expectFailure(await readOutgoingFile({ path: path.dirname(file) }), "not-a-file");
  });

  it("OF-5 상한까지는 읽고 한 바이트라도 넘으면 거절한다", async () => {
    const read = await readOutgoingFile({ path: sized(MAX_FILE_BYTES) });
    expect(read.ok && read.bytes.length).toBe(MAX_FILE_BYTES);
    expectFailure(await readOutgoingFile({ path: sized(MAX_FILE_BYTES + 1) }), "too-large");
  });

  it("OF-6 없는 파일", async () => {
    expectFailure(await readOutgoingFile({ path: path.join(inside, "none.txt") }), "ENOENT");
  });

  it.skipIf(isRoot)("OF-6 읽기 권한이 없는 파일", async () => {
    fs.chmodSync(file, 0o000);
    expectFailure(await readOutgoingFile({ path: file }), "EACCES");
  });

  it("OF-8 성공해도 실패해도 연 핸들이 남지 않는다", async () => {
    const big = sized(MAX_FILE_BYTES + 1);
    const link = path.join(inside, "link");
    fs.symlinkSync(outside, link);
    const open = (): number => fs.readdirSync(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd").length;
    const before = open();
    for (let i = 0; i < 50; i++) {
      for (const target of [file, path.join(link, "f.txt"), path.join(inside, "none.txt"), path.dirname(file), big]) {
        await readOutgoingFile({ path: target });
      }
    }
    expect(open()).toBe(before);
  });
});
