/**
 * 걷기 도구(grep·glob)와 봉인 구역 (PM-06, T-2059) — 시작 폴더가 봉인을 품어도 그 안은 읽지도 내지도 않고,
 * 봉인 안에서 다시 열린 곳은 그대로 나온다. 실제 조립으로 보는 것은 `test/app/bootstrap/walk-sealed-zones.test.ts` 다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFsTools } from "../../../../src/adapters/tools/fs/index.js";
import { walkFiles } from "../../../../src/adapters/tools/fs/shared.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import type { PathBoundary } from "../../../../src/contracts/security/path-tier.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";
import { testPathBoundary } from "../../../helpers/path-boundary.js";

const OWNER = { reach: "owner-only", trust: "live-owner" } as const;
const TOOLS = [
  ["glob", "**/*"],
  ["grep", "NEEDLE"],
] as const;

let root: string;
beforeEach(() => {
  root = fs.realpathSync.native(makeTempDir("sponge-walker-sealed-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanupDir(root);
});

const at = (rel: string): string => path.join(root, rel);
function write(...files: string[]): void {
  for (const rel of files) {
    fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
    fs.writeFileSync(at(rel), `NEEDLE ${rel}\n`, "utf-8");
  }
}
const boundary = (deny: string[], allow: string[] = []): PathBoundary =>
  testPathBoundary(at("project"), { deny: deny.map(at), allow: allow.map(at) });

async function walk(b: PathBoundary, options: { from?: string; maxEntries?: number; onSealed?: () => void } = {}) {
  const files = await walkFiles({
    root: options.from ?? root,
    maxEntries: options.maxEntries ?? 1000,
    boundary: b,
    ...(options.onSealed ? { onSealed: options.onSealed } : {}),
  });
  return files.map((file) => path.relative(root, file)).sort();
}

function registryWith(getBoundary: () => PathBoundary, logger?: InMemoryStructuredLogger) {
  return toolRegistryForTest(
    createFsTools({ workingDir: root, getBoundary, getTrust: () => OWNER, ...(logger ? { logger } : {}) }),
  );
}

describe("walkFiles 와 봉인 (T-2059)", () => {
  it("PM-06 B1 봉인 폴더와 봉인 파일을 빼고 나머지만 내며, 뺀 항목마다 한 번 알린다", async () => {
    write("a.md", "sealed/x.md", "sealed/deep/y.md", "sub/b.md", "sub/secret.txt");
    const onSealed = vi.fn();
    expect(await walk(boundary(["sealed", "sub/secret.txt"]), { onSealed })).toEqual(["a.md", "sub/b.md"]);
    expect(onSealed).toHaveBeenCalledTimes(2);
  });

  it.runIf(process.platform === "darwin")("PM-06 MA-35 위에서 내려와 데이터 볼륨 이름으로 만난 폴더도 보통 이름으로 판정한다 (T-2064)", async () => {
    write("a.md", "sealed/x.md", "sealed/open/y.md", "sub/secret.txt");
    const from = `/System/Volumes/Data${root}`;
    const files = await walkFiles({ root: from, maxEntries: 1000, boundary: boundary(["sealed", "sub/secret.txt"], ["sealed/open"]) });
    expect(files.sort()).toEqual([at("sealed/open/y.md"), path.join(from, "a.md")].sort());
  });

  it("PM-06 B2 다시 열린 폴더 안의 더 깊은 봉인은 빠진다", async () => {
    write("data/home/ok.md", "data/home/secret/x.md", "data/other.md");
    expect(await walk(boundary(["data", "data/home/secret"], ["data/home"]))).toEqual(["data/home/ok.md"]);
  });

  it("B3 봉인 여러 단계 아래의 다시 열린 폴더는 그대로 나오고 중간 폴더의 파일은 안 나온다", async () => {
    write("data/top.md", "data/projects/mid.md", "data/projects/main/a.md", "data/projects/main/sub/b.md");
    expect(await walk(boundary(["data"], ["data/projects/main"]))).toEqual([
      "data/projects/main/a.md",
      "data/projects/main/sub/b.md",
    ]);
  });

  it.each([[["data/shared", "data/shared/skills"]], [["data/shared/skills", "data/shared"]]])(
    "B4 겹쳐 열린 곳은 목록 순서와 상관없이 한 번씩만 나온다 — %j",
    async (allow) => {
      write("data/shared/r.md", "data/shared/skills/greet/SKILL.md", "data/state.json");
      expect(await walk(boundary(["data"], allow))).toEqual(["data/shared/r.md", "data/shared/skills/greet/SKILL.md"]);
    },
  );

  it("B5 가는 길에 건너뛰는 폴더 이름이 있으면 지금처럼 나오지 않는다", async () => {
    write("a.md", "data/node_modules/pkg/open/x.md");
    expect(await walk(boundary(["data"], ["data/node_modules/pkg/open"]))).toEqual(["a.md"]);
  });

  it("B6 열린 목록에 없는 폴더·뿌리 밖 폴더·파일 하나가 있어도 걷는다", async () => {
    write("in/data/open.md", "in/data/dir/f.md", "in/data/hidden.md", "outside/o.md");
    const b = boundary(["in/data"], ["in/data/missing", "outside", "in/data/open.md", "in/data/dir", "in/data/dir/f.md"]);
    expect(await walk(b, { from: at("in") })).toEqual(["in/data/dir/f.md", "in/data/open.md"]);
  });

  it("B7 봉인 항목은 방문 한도를 쓰지 않는다", async () => {
    write("a.md", "b/c.md", "b/d/e.md");
    const names = Array.from({ length: 50 }, (_, i) => i);
    const sealed = [...names.map((i) => `.s${i}`), ...names.map((i) => `.f${i}.txt`)];
    const b = boundary(sealed);
    const all = await walk(b);
    let cap = 1;
    while ((await walk(b, { maxEntries: cap })).length < all.length) cap++;
    write(...names.map((i) => `.s${i}/x.md`), ...names.map((i) => `.f${i}.txt`));
    expect(await walk(b, { maxEntries: cap })).toEqual(all);
  });

  it("PM-06 B8 봉인을 가리키는 심볼릭 링크로도 나오지 않는다", async () => {
    write("a.md", "sealed/x.md", "secret.txt");
    fs.symlinkSync(at("sealed"), at("link-folder"));
    fs.symlinkSync(at("secret.txt"), at("link-file"));
    expect(await walk(boundary(["sealed", "secret.txt"]))).toEqual(["a.md"]);
  });

  it("PM-06 B9 봉인 폴더를 뿌리로 바로 줘도 봉인 파일을 내지 않는다", async () => {
    write("sealed/x.md", "sealed/deep/y.md");
    expect(await walk(boundary(["sealed"]), { from: at("sealed") })).toEqual([]);
  });

  it("PM-06 B10 봉인 폴더와 중간 폴더는 읽지 않는다", async () => {
    write("data/top.md", "data/projects/mid.md", "data/projects/main/a.md");
    // 걷기는 링크 없는 길의 이름으로 연다(T-2423). 어느 폴더였는지는 연 순간에만 알 수 있다.
    const read: string[] = [];
    const readdir = fs.promises.readdir.bind(fs.promises) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(fs.promises, "readdir").mockImplementation((async (...args: unknown[]) => {
      const opened = String(args[0]);
      read.push(opened.startsWith("/proc/self/fd/") ? fs.readlinkSync(opened) : opened.replace(/^\/\.nofollow/, ""));
      return readdir(...args);
    }) as never);
    await walk(boundary(["data"], ["data/projects/main"]));
    expect(read).toContain(at("data/projects/main"));
    expect(read).not.toContain(at("data"));
    expect(read).not.toContain(at("data/projects"));
  });
});

describe("glob·grep 과 봉인 (T-2059)", () => {
  it.each(TOOLS)("PM-06 B11 %s 는 호출마다 지금의 경계를 읽는다", async (tool, pattern) => {
    write("a.md", "zone/x.md");
    let current = boundary([]);
    const registry = registryWith(() => current);
    const run = async () => (await registry.executeTool(tool, { pattern, path: root })) as string;
    expect(await run()).toContain(at("zone/x.md"));
    current = boundary(["zone"]);
    expect(await run()).not.toContain(at("zone/x.md"));
    current = boundary([]);
    expect(await run()).toContain(at("zone/x.md"));
  });

  it.each(TOOLS)("PM-06 B12 경계를 계산하지 못하면 %s 호출이 실패한다 — 빈 결과가 아니다", async (tool, pattern) => {
    write("a.md");
    const registry = registryWith(() => {
      throw new Error("project.json unreadable");
    });
    await expect(registry.executeTool(tool, { pattern, path: root })).rejects.toThrow("project.json unreadable");
  });

  it.each(TOOLS)("B13·B14 %s 는 뺀 개수만 로그에 남기고 결과 글로는 알리지 않는다", async (tool, pattern) => {
    write("a.md", "sub/b.md");
    const b = boundary(["sealed", "sub/secret.txt"]);
    const runWithLog = async () => {
      const logger = new InMemoryStructuredLogger();
      const text = await registryWith(() => b, logger).executeTool(tool, { pattern, path: root });
      const events = logger.snapshot().filter((event) => event.event === `tool.${tool}.completed`);
      expect(events).toHaveLength(1);
      return { text, log: JSON.stringify(events[0]) };
    };
    const without = await runWithLog();
    write("sealed/x.md", "sub/secret.txt");
    const withSeal = await runWithLog();
    expect(without.log).toContain('"sealedSkipped":0');
    expect(withSeal.log).toContain('"sealedSkipped":2');
    expect(withSeal.log).not.toContain(root);
    expect(withSeal.text).toBe(without.text);
  });
});
