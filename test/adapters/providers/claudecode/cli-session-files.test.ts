import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import fsPromises from "node:fs/promises";
import fs, { existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  discardCliSessionFiles,
  discardCliSessionsSync,
  discardCliTempFiles,
} from "../../../../src/adapters/providers/claudecode/cli-session-files.js";
import { failFsCalls } from "../../../helpers/fs-failure.js";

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

// T-2232 — CLI 가 사용자 사진의 사본을 두는 임시 폴더 `<뿌리>/<작업 폴더>/<세션 id>/`.
describe("discardCliTempFiles (T-2232)", () => {
  let temp: string;
  beforeEach(async () => {
    temp = join(root, "claude-501");
    await mkdir(temp);
  });
  async function copy(...parts: string[]): Promise<void> {
    await mkdir(join(...parts, "images"), { recursive: true });
    await writeFile(join(...parts, "images", "1.jpg"), "jpg");
  }

  it("F1·F8 작업 폴더 바로 아래의 그 id 폴더만 통째로 지운다", async () => {
    await copy(temp, "-a", OTHER);
    await copy(temp, "-b", "deeper", ID);
    const before = await tree(root);
    await copy(temp, "-a", ID);
    await writeFile(join(temp, "-a", ID, "other.txt"), "x");
    expect(await discardCliTempFiles(temp, ID)).toEqual({ ok: true, removed: 1 });
    expect(await tree(root)).toEqual(before);
  });

  it("F2 지울 것이 없거나 뿌리 폴더가 없으면 0개로 성공이고, 두 번째 호출도 같다", async () => {
    expect(await discardCliTempFiles(temp, ID)).toEqual({ ok: true, removed: 0 });
    expect(await discardCliTempFiles(join(root, "missing"), ID)).toEqual({ ok: true, removed: 0 });
    await copy(temp, "-a", ID);
    expect(await discardCliTempFiles(temp, ID)).toEqual({ ok: true, removed: 1 });
    expect(await discardCliTempFiles(temp, ID)).toEqual({ ok: true, removed: 0 });
  });

  it("F3 UUID 모양이 아닌 id 는 아무것도 지우지 않는다", async () => {
    await copy(temp, "-a", ID);
    const before = await tree(root);
    for (const bad of ["", "..", "*", `../${ID}`, "images"]) {
      expect(await discardCliTempFiles(temp, bad)).toEqual({ ok: false, reason: "invalid-id" });
    }
    expect(await tree(root)).toEqual(before);
  });

  it("F4·F5 링크는 따라가지 않는다 — 가리키는 곳의 파일은 남는다", async () => {
    const outside = join(root, "outside");
    await copy(outside, ID);
    await symlink(outside, join(temp, "-link"));
    await mkdir(join(temp, "-a"));
    await symlink(join(outside, ID), join(temp, "-a", ID));
    expect(await discardCliTempFiles(temp, ID)).toEqual({ ok: true, removed: 1 });
    expect(existsSync(join(outside, ID, "images", "1.jpg"))).toBe(true);
  });

  it("F6 뿌리의 부모가 링크여도(macOS 의 /tmp) 지운다", async () => {
    await copy(temp, "-a", ID);
    await symlink(root, join(root, "tmp-link"));
    expect(await discardCliTempFiles(join(root, "tmp-link", "claude-501"), ID)).toEqual({ ok: true, removed: 1 });
    expect(existsSync(join(temp, "-a", ID))).toBe(false);
  });

  it("F7 지우지 못하면 던지지 않고 remove-failed 와 오류 코드만 준다", async () => {
    await copy(temp, "-a", ID);
    const removal = failFsCalls(fsPromises, "rm", (p) => p.startsWith(temp));
    const out = await discardCliTempFiles(temp, ID).finally(() => removal.restore());
    expect(out).toEqual({ ok: false, reason: "remove-failed", error: expect.stringMatching(/^E[A-Z]+/) });
    if (!out.ok) expect(out.error).not.toContain(root);
  });
});

// T-2276 — Gateway 가 멈출 때는 여러 세션을 한 번에, 돌아오기 전에 지운다.
describe("discardCliSessionsSync (T-2276)", () => {
  const dirs = () => ({ projectsDir: projects, tempDir: join(root, "tmp") });
  const temp = async (folder: string, id: string) => {
    await mkdir(join(root, "tmp", folder, id, "images"), { recursive: true });
    await writeFile(join(root, "tmp", folder, id, "images", "1.png"), "png");
  };

  it("S1 여러 폴더에 나뉜 기록과 임시 파일을 돌아오기 전에 모두 지우고 id 마다 결과를 준다", async () => {
    await session("-a", ID);
    await session("-b", OTHER);
    await temp("-a", ID);
    const out = discardCliSessionsSync(dirs(), [ID, OTHER]);
    expect(await tree(root)).toEqual(["projects", "projects/-a", "projects/-b", "tmp", "tmp/-a"]);
    expect(out).toEqual([
      { cliSessionId: ID, record: { ok: true, removed: 2 }, temp: { ok: true, removed: 1 } },
      { cliSessionId: OTHER, record: { ok: true, removed: 2 }, temp: { ok: true, removed: 0 } },
    ]);
  });

  it("S2 넘기지 않은 id·비슷한 이름·다른 깊이는 남기고, id 모양이 아닌 값은 아무것도 지우지 않는다", async () => {
    await session("-a", OTHER);
    await mkdir(join(projects, "-a", "memory", "deep"), { recursive: true });
    for (const p of [`-a/${ID}.jsonl.bak`, `-a/x${ID}.jsonl`, `${ID}.jsonl`, `-a/memory/${ID}.jsonl`]) {
      await writeFile(join(projects, p), "{}\n");
    }
    const before = await tree(root);
    const out = discardCliSessionsSync(dirs(), [ID, "..", "*", ""]);
    expect(await tree(root)).toEqual(before);
    expect(out.map((o) => o.record?.ok === false && o.record.reason)).toEqual(["not-found", "invalid-id", "invalid-id", "invalid-id"]);
  });

  it("S3 링크 폴더 너머는 건드리지 않고, id 이름의 링크는 링크만 지운다", async () => {
    const outside = join(root, "outside");
    await mkdir(join(outside, ID), { recursive: true });
    await writeFile(join(outside, `${ID}.jsonl`), "{}\n");
    await mkdir(join(projects, "-a"));
    await mkdir(join(root, "tmp"));
    await symlink(outside, join(projects, "linked"));
    await symlink(outside, join(root, "tmp", "linked"));
    await symlink(join(outside, ID), join(projects, "-a", ID));
    expect(discardCliSessionsSync(dirs(), [ID])[0]?.record).toEqual({ ok: true, removed: 1 });
    expect(existsSync(join(outside, ID))).toBe(true);
    expect(existsSync(join(outside, `${ID}.jsonl`))).toBe(true);
    expect(await readdir(join(projects, "-a"))).toEqual([]);
  });

  it("S4 폴더 목록은 id 수와 상관없이 한 번씩만 읽는다", async () => {
    for (const f of ["-a", "-b", "-c"]) await mkdir(join(projects, f));
    const ids = [1, 2, 3, 4].map((n) => `${String(n).repeat(8)}-2222-4333-8444-555555555555`);
    const spy = vi.spyOn(fs, "readdirSync");
    syncBuiltinESMExports();
    try {
      discardCliSessionsSync({ projectsDir: projects, tempDir: undefined }, ids);
      const read = spy.mock.calls.map((c) => String(c[0])).sort();
      expect(read).toEqual([projects, join(projects, "-a"), join(projects, "-b"), join(projects, "-c")]);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("S5 하나를 못 지워도 던지지 않고 다른 id 는 지운다 — 실패에는 오류 코드만", async () => {
    await session("-a", ID, false);
    await session("-a", OTHER, false);
    const removal = failFsCalls(fs, "rmSync", (p) => p.includes(ID));
    try {
      const out = discardCliSessionsSync(dirs(), [ID, OTHER]);
      expect(out.map((o) => o.record)).toEqual([
        { ok: false, reason: "remove-failed", error: "EACCES" },
        { ok: true, removed: 1 },
      ]);
    } finally {
      removal.restore();
    }
    expect(await readdir(join(projects, "-a"))).toEqual([`${ID}.jsonl`]);
  });

  it("S6 지우기가 오류 없이 아무것도 안 했으면 다시 확인해 실패로 답한다", async () => {
    await session("-a", ID, false);
    const spy = vi.spyOn(fs, "rmSync").mockImplementation(() => undefined);
    syncBuiltinESMExports();
    try {
      expect(discardCliSessionsSync(dirs(), [ID])[0]?.record).toMatchObject({ ok: false, reason: "remove-failed" });
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("S7 뿌리를 못 읽으면 remove-failed, 뿌리가 없으면 not-found", async () => {
    await session("-a", ID);
    const denied = failFsCalls(fs, "readdirSync", (p) => p === projects);
    try {
      expect(discardCliSessionsSync(dirs(), [ID])[0]?.record).toEqual({ ok: false, reason: "remove-failed", error: "EACCES" });
    } finally {
      denied.restore();
    }
    const missing = { projectsDir: join(root, "missing"), tempDir: undefined };
    expect(discardCliSessionsSync(missing, [ID])).toEqual([
      { cliSessionId: ID, record: { ok: false, reason: "not-found" }, temp: undefined },
    ]);
  });

  it("S8 projects 폴더를 몰라도 임시 파일은 지운다 — 기록의 결과는 undefined, 남의 폴더는 남는다 (T-2278)", async () => {
    const third = "99999999-2222-4333-8444-555555555555";
    await temp("-a", ID);
    await temp("-b", OTHER);
    await temp("-b", third);
    const out = discardCliSessionsSync({ projectsDir: undefined, tempDir: join(root, "tmp") }, [ID, OTHER]);
    expect(out).toEqual([
      { cliSessionId: ID, record: undefined, temp: { ok: true, removed: 1 } },
      { cliSessionId: OTHER, record: undefined, temp: { ok: true, removed: 1 } },
    ]);
    expect(await readdir(join(root, "tmp", "-a"))).toEqual([]);
    expect(await readdir(join(root, "tmp", "-b"))).toEqual([third]);
  });
});
