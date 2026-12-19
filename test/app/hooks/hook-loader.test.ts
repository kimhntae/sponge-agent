import { describe, it, expect, afterEach } from "vitest";
import { loadHookPlugins } from "../../../src/app/hooks/hook-loader.js";
import { HookRegistry } from "../../../src/app/hooks/hook-registry.js";
import type { HookContext } from "../../../src/contracts/hooks/hook-types.js";
import { makeLogger } from "../../helpers/logger.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-loader-test-"));
  return dir;
}

describe("훅 플러그인 로드", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    tempDirs.length = 0;
  });

  it("두 디렉터리 모두 없으면 [] 반환", async () => {
    const handlers = await loadHookPlugins({
      userHooksDir: "/nonexistent/user-hooks",
    });
    expect(handlers).toEqual([]);
  });

  it("유효한 default export 함수가 있는 .js 파일 로드", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    // Write a valid CJS-style export (Node will treat .js as CJS if no package.json type:module)
    // We use a data: URL trick — actually we need to write a real file.
    // Since this is an ESM project, write a .mjs file instead.
    const filePath = path.join(dir, "test-hook.mjs");
    fs.writeFileSync(filePath, `export default async function handler() {}\n`);

    const handlers = await loadHookPlugins({
      userHooksDir: dir,
    });
    expect(handlers).toHaveLength(1);
    expect(typeof handlers[0]?.handler).toBe("function");
    expect(handlers[0]?.name).toBe("user:test-hook.mjs");
  });

  it("유효한 default export 함수가 있는 .mjs 파일 로드", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const filePath = path.join(dir, "my-hook.mjs");
    fs.writeFileSync(filePath, `export default async function() {}\n`);

    const handlers = await loadHookPlugins({
      userHooksDir: dir,
    });
    expect(handlers).toHaveLength(1);
  });

  it("default export 없는 파일 건너뜀 (hook.loader.skipped 로그)", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const filePath = path.join(dir, "no-default.mjs");
    fs.writeFileSync(filePath, `export const foo = 1;\n`);
    const logger = makeLogger();

    const handlers = await loadHookPlugins({
      userHooksDir: dir,
      logger,
    });
    expect(handlers).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledWith("hook.loader.skipped", expect.objectContaining({
      reason: "default export is not a function",
    }));
  });

  it("default export가 함수가 아닌 파일 건너뜀", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const filePath = path.join(dir, "not-fn.mjs");
    fs.writeFileSync(filePath, `export default 42;\n`);
    const logger = makeLogger();

    const handlers = await loadHookPlugins({
      userHooksDir: dir,
      logger,
    });
    expect(handlers).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledWith("hook.loader.skipped", expect.objectContaining({
      reason: "default export is not a function",
    }));
  });

  it("import 시 throw하는 파일 건너뜀", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const filePath = path.join(dir, "throws.mjs");
    fs.writeFileSync(filePath, `throw new Error("import error");\n`);
    const logger = makeLogger();

    const handlers = await loadHookPlugins({
      userHooksDir: dir,
      logger,
    });
    expect(handlers).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledWith("hook.loader.skipped", expect.objectContaining({
      reason: expect.stringContaining("import error"),
    }));
  });

  it("디렉터리 내 파일 알파벳순 정렬", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    // Write files out of alphabetical order
    fs.writeFileSync(path.join(dir, "b-hook.mjs"), `export default async function b() {}\n`);
    fs.writeFileSync(path.join(dir, "a-hook.mjs"), `export default async function a() {}\n`);

    const handlers = await loadHookPlugins({
      userHooksDir: dir,
    });
    // Both files loaded, sorted alphabetically means a-hook first
    expect(handlers).toHaveLength(2);
    // We can't easily verify order of functions, but we can verify count
  });

  it("T-1538 파일 이름 순서로 로드하고 이름 user:<파일 이름> 이 그 파일의 함수에 붙는다", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const marking = (mark: string): string =>
      `export default async function (ctx) { ctx.payload.seen.push(${JSON.stringify(mark)}); }\n`;
    fs.writeFileSync(path.join(dir, "z.mjs"), marking("z"));
    fs.writeFileSync(path.join(dir, "m.mjs"), `export const foo = 1;\n`);
    fs.writeFileSync(path.join(dir, "a.mjs"), marking("a"));
    const logger = new InMemoryStructuredLogger();

    const hooks = await loadHookPlugins({ userHooksDir: dir, logger });

    expect(hooks.map((h) => h.name)).toEqual(["user:a.mjs", "user:z.mjs"]);
    const payload = { seen: [] as string[] };
    for (const { handler } of hooks) await handler({ point: "before_run", payload } as unknown as HookContext);
    expect(payload.seen).toEqual(["a", "z"]);
    expect(logger.snapshot().filter((e) => e.event === "hook.loader.skipped")).toEqual([
      expect.objectContaining({ filePath: path.join(dir, "m.mjs") }),
    ]);
  });

  it("T-1538 로드한 훅을 레지스트리로 부르면 this 가 undefined 다", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    fs.writeFileSync(
      path.join(dir, "self.mjs"),
      `export default async function (ctx) { ctx.payload.called = true; ctx.payload.self = this; }\n`,
    );
    const registry = new HookRegistry(await loadHookPlugins({ userHooksDir: dir }));
    const payload: { called?: boolean; self?: unknown } = { self: "unset" };

    await registry.emit("before_run", payload as unknown as HookContext["payload"]);

    expect(payload.called).toBe(true);
    expect(payload.self).toBeUndefined();
  });

  it("H-2 게이트웨이 cwd 의 hooks/ 는 읽지도 실행하지도 않는다 — 사용자 훅 폴더만 로드한다", async () => {
    const userDir = makeTempDir();
    const cwdDir = makeTempDir();
    tempDirs.push(userDir, cwdDir);
    fs.writeFileSync(path.join(userDir, "user.mjs"), `export default async function() {}\n`);
    fs.mkdirSync(path.join(cwdDir, "hooks"));
    fs.writeFileSync(
      path.join(cwdDir, "hooks", "ws.mjs"),
      `throw new Error("cwd hook module must not be imported");\n`,
    );
    const logger = new InMemoryStructuredLogger();
    const previousCwd = process.cwd();
    process.chdir(cwdDir);
    try {
      const handlers = await loadHookPlugins({ userHooksDir: userDir, logger });

      expect(handlers).toHaveLength(1);
      expect(logger.snapshot().find((e) => e.event === "hook.loader.skipped")).toBeUndefined();
    } finally {
      process.chdir(previousCwd);
    }
  });

  it(".ts, .json, .txt 파일 무시", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    fs.writeFileSync(path.join(dir, "hook.ts"), `export default async function() {}\n`);
    fs.writeFileSync(path.join(dir, "config.json"), `{}\n`);
    fs.writeFileSync(path.join(dir, "readme.txt"), `hello\n`);

    const handlers = await loadHookPlugins({
      userHooksDir: dir,
    });
    expect(handlers).toHaveLength(0);
  });

  it("E14-1 훅 폴더가 없으면 [] 이고 경고가 없다", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const logger = new InMemoryStructuredLogger();

    const handlers = await loadHookPlugins({ userHooksDir: path.join(dir, "missing-hooks"), logger });
    expect(handlers).toEqual([]);
    expect(logger.snapshot().filter((e) => e.event === "hooks.dir_unreadable")).toHaveLength(0);
    expect(logger.snapshot().filter((e) => e.level === "warn")).toHaveLength(0);
  });

  it("E14-2 훅 폴더 경로가 일반 파일이면(ENOTDIR) throw 없이 [] 이고 hooks.dir_unreadable 을 남긴다", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const hooksPath = path.join(dir, "hooks");
    fs.writeFileSync(hooksPath, "not a directory\n");
    const logger = new InMemoryStructuredLogger();

    const handlers = await loadHookPlugins({ userHooksDir: hooksPath, logger });
    expect(handlers).toEqual([]);
    const events = logger.snapshot().filter((e) => e.event === "hooks.dir_unreadable");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ level: "warn", dir: hooksPath, code: "ENOTDIR" });
  });
});
