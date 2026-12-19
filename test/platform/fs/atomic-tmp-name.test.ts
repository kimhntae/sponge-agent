/**
 * writeFileAtomic 의 임시 이름 (T-1543 D2) — 같은 ms 의 두 쓰기가 같은 임시 파일을 쓰지 않고,
 * 임시 파일은 `wx` 로 만들어 겹치면 덮어쓰지 않고 던진다.
 */
import fs, { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFileAtomic } from "../../../src/platform/fs/atomic.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "sponge-atomic-name-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** Records the path and options of every `fs.writeFileSync` call, passing it through. */
function recordWrites(): { file: string; opts: unknown }[] {
  const calls: { file: string; opts: unknown }[] = [];
  const real = fs.writeFileSync.bind(fs);
  vi.spyOn(fs, "writeFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, data: string, opts?: fs.WriteFileOptions) => {
    calls.push({ file: String(file), opts });
    real(file, data, opts);
  }) as typeof fs.writeFileSync);
  return calls;
}

describe("writeFileAtomic 임시 이름", () => {
  it("C1 임시 경로는 <target>.tmp-<pid>-<ms>-<8 hex> 이고 wx 로 만든 뒤 대상으로 옮긴다", () => {
    const target = path.join(dir, "a.json");
    const calls = recordWrites();
    const renames: [string, string][] = [];
    const realRename = fs.renameSync.bind(fs);
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      renames.push([String(from), String(to)]);
      realRename(from, to);
    });

    writeFileAtomic(target, "x");

    expect(calls).toHaveLength(1);
    const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    expect(calls[0]?.file).toMatch(new RegExp(`^${escaped}\\.tmp-\\d+-\\d+-[0-9a-f]{8}$`));
    expect(calls[0]?.opts).toMatchObject({ flag: "wx" });
    expect(renames).toEqual([[calls[0]?.file, target]]);
  });

  it("C2 Date.now 가 같아도 두 쓰기의 임시 경로가 다르다", () => {
    const target = path.join(dir, "a.json");
    const calls = recordWrites();
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);

    writeFileAtomic(target, "one");
    writeFileAtomic(target, "two");

    expect(calls).toHaveLength(2);
    expect(calls[0]?.file).not.toBe(calls[1]?.file);
    expect(fs.readFileSync(target, "utf-8")).toBe("two");
  });
});
