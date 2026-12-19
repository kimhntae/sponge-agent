import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_FILE_BYTES, MAX_PICTURE_BYTES } from "../../../src/contracts/channels/file-send.js";
import type { HeldFile } from "../../../src/contracts/projects/missed-inbox-file.js";
import { checkHeldFile } from "../../../src/platform/fs/held-file.js";

let root: string;

beforeEach(() => {
  // Real from the start: the inbox keeps real paths, and the temp folder itself sits under a link on macOS.
  root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "sponge-held-file-")));
});

afterEach(() => {
  chmodSync(root, 0o700);
  rmSync(root, { recursive: true, force: true });
});

const held = (p: string, kind: HeldFile["kind"] = "document"): HeldFile => ({ path: p, name: path.basename(p), kind });

describe("checkHeldFile — 보관한 파일을 다시 보낼 수 있는가 (T-1914)", () => {
  it("T1914 F1 기억한 실경로의 일반 파일이면 보낸다 — 경로 그대로", () => {
    const p = path.join(root, "report.pdf");
    writeFileSync(p, "x");
    const checked = checkHeldFile(held(p));
    expect(checked).toEqual({ ok: true, file: held(p) });
  });

  it("T1914 F2 파일이 없으면 gone", () => {
    expect(checkHeldFile(held(path.join(root, "nope.pdf")))).toEqual({ ok: false, reason: "gone" });
  });

  it("T1914 F3 경로가 폴더면 gone", () => {
    const p = path.join(root, "dir");
    mkdirSync(p);
    expect(checkHeldFile(held(p))).toEqual({ ok: false, reason: "gone" });
  });

  it("T1914 F4 상위 폴더가 다른 폴더를 가리키는 링크로 바뀌면 moved — 밖의 파일을 보내지 않는다", () => {
    const project = path.join(root, "project");
    const outside = path.join(root, "outside");
    mkdirSync(project);
    mkdirSync(outside);
    const kept = path.join(project, "id_rsa");
    writeFileSync(kept, "project");
    writeFileSync(path.join(outside, "id_rsa"), "secret");
    renameSync(project, path.join(root, "project-old"));
    symlinkSync(outside, project);
    expect(checkHeldFile(held(kept))).toEqual({ ok: false, reason: "moved" });
  });

  it("T1914 F5 파일 자체가 다른 파일을 가리키는 링크로 바뀌면 moved", () => {
    const kept = path.join(root, "a.txt");
    const other = path.join(root, "b.txt");
    writeFileSync(other, "b");
    symlinkSync(other, kept);
    expect(checkHeldFile(held(kept))).toEqual({ ok: false, reason: "moved" });
  });

  it("T1914 F6 보낼 수 있는 크기를 넘으면 too-large", () => {
    const p = path.join(root, "big.bin");
    writeFileSync(p, "");
    truncateSync(p, MAX_FILE_BYTES + 1);
    expect(checkHeldFile(held(p))).toEqual({ ok: false, reason: "too-large" });
  });

  it("T1914 F7 사진이 사진 상한을 넘었으면 문서로 보낸다", () => {
    const p = path.join(root, "shot.png");
    writeFileSync(p, "");
    truncateSync(p, MAX_PICTURE_BYTES + 1);
    expect(checkHeldFile(held(p, "photo"))).toEqual({ ok: true, file: { ...held(p), kind: "document" } });
  });

  it("T1914 F8 사진 상한 이하의 사진은 사진 그대로", () => {
    const p = path.join(root, "shot.png");
    writeFileSync(p, "png");
    expect(checkHeldFile(held(p, "photo"))).toEqual({ ok: true, file: held(p, "photo") });
  });

  it.skipIf(process.getuid?.() === 0)("T1914 F9 상위 폴더를 읽을 수 없어 실경로를 못 풀면 던지지 않고 gone", () => {
    const dir = path.join(root, "locked");
    mkdirSync(dir);
    const p = path.join(dir, "a.txt");
    writeFileSync(p, "x");
    chmodSync(dir, 0o000);
    try {
      expect(checkHeldFile(held(p))).toEqual({ ok: false, reason: "gone" });
    } finally {
      chmodSync(dir, 0o700);
    }
  });
});
