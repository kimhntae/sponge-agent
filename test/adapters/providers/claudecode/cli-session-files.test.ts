import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { discardCliSessionFiles } from "../../../../src/adapters/providers/claudecode/cli-session-files.js";

// T-1869 — 그림이 간 CLI 세션은 run 끝에 그 세션 id 의 jsonl·폴더만 지운다. 다른 세션·사용자 기록은 그대로.

const ID = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-8888-4777-8666-555555555555";

let root: string;
let projects: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "t1869-"));
  projects = join(root, "projects");
  await mkdir(projects);
});

afterEach(async () => {
  await chmod(root, 0o700).catch(() => undefined);
  for (const dir of await listDirs(root)) await chmod(dir, 0o700).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
});

async function listDirs(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.isDirectory()) out.push(join(dir, e.name), ...(await listDirs(join(dir, e.name))));
  }
  return out;
}

async function tree(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    out.push(relative(root, p));
    if (e.isDirectory()) out.push(...(await tree(p)));
  }
  return out.sort();
}

async function session(folder: string, id: string, withFolder = true): Promise<void> {
  const f = join(projects, folder);
  await mkdir(f, { recursive: true });
  await writeFile(join(f, `${id}.jsonl`), "{}\n");
  if (withFolder) {
    await mkdir(join(f, id, "tool-results"), { recursive: true });
    await writeFile(join(f, id, "tool-results", "mcp-sponge-blob-1-abcdef.png"), "png");
  }
}

describe("discardCliSessionFiles (T-1869)", () => {
  it("T2 같은 id 의 jsonl·폴더만 지우고 다른 id·다른 파일은 그대로 둔다", async () => {
    await session("-a", ID);
    await session("-a", OTHER);
    await session("-b", ID, false);
    await writeFile(join(projects, "-a", "notes.txt"), "keep");
    const out = await discardCliSessionFiles(projects, ID);
    expect(out).toEqual({ ok: true, removed: 3 });
    expect(await tree(root)).toEqual(
      [
        "projects",
        "projects/-a",
        "projects/-a/notes.txt",
        `projects/-a/${OTHER}`,
        `projects/-a/${OTHER}.jsonl`,
        `projects/-a/${OTHER}/tool-results`,
        `projects/-a/${OTHER}/tool-results/mcp-sponge-blob-1-abcdef.png`,
        "projects/-b",
      ].sort(),
    );
  });

  it("T2 폴더만 있어도 지우고 성공", async () => {
    await mkdir(join(projects, "-a", ID), { recursive: true });
    expect(await discardCliSessionFiles(projects, ID)).toEqual({ ok: true, removed: 1 });
    expect(existsSync(join(projects, "-a", ID))).toBe(false);
  });

  it("T3 UUID 모양이 아닌 id 는 아무것도 지우지 않고 invalid-id", async () => {
    await session("-a", ID);
    const before = await tree(root);
    for (const bad of ["", "..", "../x", "a/b", "*", `${ID}/..`, ` ${ID}`]) {
      expect(await discardCliSessionFiles(projects, bad)).toEqual({ ok: false, reason: "invalid-id" });
    }
    expect(await tree(root)).toEqual(before);
  });

  it("T3 대문자 UUID 도 같은 모양으로 받는다", async () => {
    await session("-a", ID.toUpperCase());
    expect(await discardCliSessionFiles(projects, ID.toUpperCase())).toEqual({ ok: true, removed: 2 });
  });

  it("T4 projects 아래 링크 폴더는 따라가지 않는다 — 밖의 같은 id 파일은 남는다", async () => {
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, `${ID}.jsonl`), "user");
    await symlink(outside, join(projects, "-link"));
    expect(await discardCliSessionFiles(projects, ID)).toEqual({ ok: false, reason: "not-found" });
    expect(existsSync(join(outside, `${ID}.jsonl`))).toBe(true);
  });

  it("T4 id 이름의 링크는 링크만 지우고 가리키는 대상은 남는다", async () => {
    const outside = join(root, "outside");
    await mkdir(join(outside, "keep"), { recursive: true });
    await writeFile(join(outside, "keep", "file"), "user");
    await mkdir(join(projects, "-a"));
    await symlink(join(outside, "keep"), join(projects, "-a", ID));
    expect(await discardCliSessionFiles(projects, ID)).toEqual({ ok: true, removed: 1 });
    expect(existsSync(join(outside, "keep", "file"))).toBe(true);
  });

  it("T5 찾지 못하면 not-found — projects 폴더가 없어도 던지지 않는다, 두 번째 호출도 not-found", async () => {
    expect(await discardCliSessionFiles(projects, ID)).toEqual({ ok: false, reason: "not-found" });
    expect(await discardCliSessionFiles(join(root, "missing"), ID)).toEqual({ ok: false, reason: "not-found" });
    await session("-a", ID);
    expect((await discardCliSessionFiles(projects, ID)).ok).toBe(true);
    expect(await discardCliSessionFiles(projects, ID)).toEqual({ ok: false, reason: "not-found" });
  });

  it.skipIf(process.getuid?.() === 0)("T6 지우지 못하면 remove-failed 와 오류 코드 — 경로는 싣지 않는다", async () => {
    await session("-a", ID, false);
    await chmod(join(projects, "-a"), 0o500);
    const out = await discardCliSessionFiles(projects, ID);
    expect(out).toEqual({ ok: false, reason: "remove-failed", error: expect.stringMatching(/^E[A-Z]+/) });
    if (!out.ok) expect(out.error).not.toContain(root);
    await chmod(join(projects, "-a"), 0o700);
    expect(existsSync(join(projects, "-a", `${ID}.jsonl`))).toBe(true);
  });
});
