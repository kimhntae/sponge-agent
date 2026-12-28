/** 글자 크기만 다른 이름을 같은 파일로 보는 비교 (T-2344). F-3 말고는 가짜 경로다. */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { approvedPathKey, foldedPath, foldPathName, withListedSpelling } from "../../../src/core/security/folded-path.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const SAME: readonly (readonly string[])[] = [
  ["MEMORY.md", "memory.md"],
  ["\u017F", "s"],
  ["\u212A", "k"],
  ["\uFB01", "fi"],
  ["\u03A3", "\u03C3", "\u03C2"],
  ["\u00E9", "e\u0301"],
];
const SHARP_S = ["\u1E9E", "\u00DF", "SS", "ss"];
const listed = (...paths: string[]) => paths.map(foldedPath);

describe("foldPathName (T-2344)", () => {
  it("F-1 글자 크기·호환 글자·유니코드 정규화만 다른 이름은 접은 이름이 같다", () => {
    for (const group of SAME) expect(new Set(group.map(foldPathName)).size, group.join(" ")).toBe(1);
  });

  it("F-2 대문자 에스체트까지 ss 와 접은 이름이 같다", () => {
    expect(new Set(SHARP_S.map(foldPathName)).size).toBe(1);
  });

  it.runIf(process.platform === "darwin")("F-3 파일 시스템이 같은 파일로 여는 짝은 접은 이름도 같다", () => {
    const dir = makeTempDir("sponge-folded-path-");
    try {
      let same = 0;
      for (const group of [...SAME, SHARP_S]) {
        for (const made of group) {
          const file = path.join(dir, `n-${made}`);
          fs.writeFileSync(file, "");
          const own = fs.lstatSync(file);
          for (const other of group.filter((name) => name !== made)) {
            const found = fs.lstatSync(path.join(dir, `n-${other}`), { throwIfNoEntry: false });
            if (found?.dev !== own.dev || found.ino !== own.ino) continue;
            same++;
            expect(foldPathName(other), `${made} ${other}`).toBe(foldPathName(made));
          }
          fs.rmSync(file);
        }
      }
      expect(same).toBeGreaterThan(0);
    } finally {
      cleanupDir(dir);
    }
  });
});

describe("withListedSpelling (T-2344)", () => {
  it("F-4 이름이 이어지는 옆 파일은 그대로다", () => {
    const list = listed("/z/memory.md", "/z/marker_db");
    for (const target of ["/z/MEMORY.md2", "/z/MARKER_DB-1", "/z/MARKER_DB.txt"]) expect(withListedSpelling(target, list)).toBe(target);
  });

  it("F-5 목록이 비었거나 닿지 않으면 그대로다", () => {
    expect(withListedSpelling("/q/File.TXT", [])).toBe("/q/File.TXT");
    expect(withListedSpelling("/q/File.TXT", listed("/z/memory.md"))).toBe("/q/File.TXT");
  });

  it("F-6 같은 이름·그 아래·품은 폴더를 목록 철자로 고치고, 목록 아래의 철자는 남긴다", () => {
    const list = listed("/z/app/docs");
    expect(withListedSpelling("/Z/App/DOCS", list)).toBe("/z/app/docs");
    expect(withListedSpelling("/z/APP/Docs/New/File.md", list)).toBe("/z/app/docs/New/File.md");
    expect(withListedSpelling("/z/APP", list)).toBe("/z/app");
  });

  it("F-7 접으면 길이가 바뀌는 이름도 마디 단위로 고친다", () => {
    expect(withListedSpelling("/z/STRA\u00DFE/File", listed("/z/strasse"))).toBe("/z/strasse/File");
  });

  it("F-8 겹친 목록에서는 순서와 무관하게 가장 깊은 것을 따른다", () => {
    for (const list of [listed("/z/a", "/z/a/b/c"), listed("/z/a/b/c", "/z/a")]) {
      expect(withListedSpelling("/Z/A/B/C/x", list)).toBe("/z/a/b/c/x");
    }
  });
});

describe("approvedPathKey (T-2347)", () => {
  it("PM-09 F-9 넓은 접기만 묶는 이름은 승인 키가 다르다", () => {
    for (const [a, b] of [["f\u0131le", "file"], ["f\u0131le", "FILE"], ["\u00DF", "ss"], ["\uFB01", "fi"]] as const) {
      expect(foldPathName(a), `${a} ${b}`).toBe(foldPathName(b));
      expect(approvedPathKey(a), `${a} ${b}`).not.toBe(approvedPathKey(b));
    }
  });

  it("PM-07 F-10 글자 크기와 유니코드 정규화만 다른 이름은 키가 같고 마디는 그대로다", () => {
    for (const [a, b] of [["/Z/App/.ZSHRC", "/z/app/.zshrc"], ["/z/\u00C9", "/z/e\u0301"]] as const) {
      expect(approvedPathKey(a)).toBe(approvedPathKey(b));
      expect(approvedPathKey(a).split("/")).toHaveLength(a.split("/").length);
    }
  });

  it.runIf(process.platform === "darwin")("PM-09 F-11 키가 같은 이름은 파일 시스템도 모두 같은 파일로 연다", () => {
    const dir = makeTempDir("sponge-approved-key-");
    try {
      const names = ["x\u03A3\u03A3", "x\u03C3\u03C2", "x\u03C3\u03C3", "I\u0307x", "\u0130x", "i\u0307x"];
      for (let code = 0x21; code < 0x1ffff; code++) {
        if ((code >= 0xd800 && code <= 0xdfff) || code === 0x2f) continue;
        names.push(`x${String.fromCodePoint(code)}y`);
      }
      const groups = new Map<string, string[]>();
      for (const name of names) {
        const key = approvedPathKey(name);
        const group = groups.get(key);
        if (group) group.push(name);
        else groups.set(key, [name]);
      }
      let compared = 0;
      const differing: string[] = [];
      for (const [made, ...others] of groups.values()) {
        if (made === undefined || others.length === 0) continue;
        const file = path.join(dir, made);
        try {
          fs.writeFileSync(file, "");
        } catch (error: unknown) {
          // 파일 시스템의 유니코드 판에 없는 글자 — 파일이 될 수 없는 이름이라 비교할 것이 없다.
          if ((error as NodeJS.ErrnoException).code === "EILSEQ") continue;
          throw error;
        }
        const own = fs.lstatSync(file);
        for (const other of others) {
          compared++;
          const found = fs.lstatSync(path.join(dir, other), { throwIfNoEntry: false });
          if (found?.dev !== own.dev || found.ino !== own.ino) differing.push(`${made} ${other}`);
        }
        fs.rmSync(file);
      }
      expect(differing).toEqual([]);
      expect(compared).toBeGreaterThan(1000);
    } finally {
      cleanupDir(dir);
    }
  }, 30_000);
});
