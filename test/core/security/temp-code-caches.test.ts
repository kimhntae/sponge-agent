/**
 * 임시 구역의 코드 캐시 이름 (T-2345·T-2368, 명세 PM-23) — tsx·Node 는 격리 `TMPDIR` 에서 실제로 돌려 생긴 폴더 이름과 맞춘다.
 * 그 둘이 이름을 바꾸면 여기서 실패한다. jest·`v8-compile-cache`·jiti 는 의존성이 아니라 잰 이름을 글자로 고정한다. 이름이 어긋나면 거부 목록이 아무것도 막지 않는다.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildBwrapPlan } from "../../../src/core/security/bwrap-plan.js";
import { CODE_CACHES_OFF_ENV, isTempCodeCacheName, tempCodeCacheNames } from "../../../src/core/security/temp-code-caches.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const LOADER = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const NAMES = tempCodeCacheNames(process.geteuid?.());
/** `runBoth` 가 돌리는 두 도구의 폴더. */
const RUN_HERE = ["node-compile-cache", `tsx-${String(process.geteuid?.())}`];

describe("core/security/temp-code-caches", () => {
  let root: string;
  let tmp: string;
  beforeEach(() => {
    root = realpathSync.native(makeTempDir("sponge-cc-"));
    tmp = path.join(root, "t");
    mkdirSync(tmp);
    writeFileSync(path.join(root, "a.ts"), "const x: string = 'ok'; console.log(x);\n");
    writeFileSync(path.join(root, "m.cjs"), "console.log('ok');\n");
  });
  afterEach(() => cleanupDir(root));

  /** 두 도구를 한 번씩 돌리고 `TMPDIR` 에 생긴 폴더를 이름순으로 준다. */
  const runBoth = (extra: Readonly<Record<string, string>>): string[] => {
    const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmp };
    // 테스트 설정이 넣은 값과 이 셸의 값은 지운다 — 남으면 캐시가 생기지 않는다.
    for (const name of ["TSX_DISABLE_CACHE", "NODE_DISABLE_COMPILE_CACHE", "NODE_COMPILE_CACHE", "NODE_OPTIONS", "NODE_V8_COVERAGE"]) delete env[name];
    Object.assign(env, extra);
    for (const args of [
      ["--import", LOADER, "a.ts"],
      ["-e", "require('node:module').enableCompileCache?.(); require('./m.cjs')"],
    ]) {
      const run = spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8", timeout: 30_000 });
      expect(run.stdout.trim(), run.stderr).toBe("ok");
    }
    return readdirSync(tmp).sort();
  };
  const filesIn = (name: string): number =>
    existsSync(path.join(tmp, name))
      ? readdirSync(path.join(tmp, name), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).length
      : 0;

  it("PM-23 N-1 N-2 두 도구가 실제로 만드는 폴더가 목록의 두 이름과 정확히 같고 안에 캐시가 있다", () => {
    expect(runBoth({})).toEqual(RUN_HERE);
    for (const name of RUN_HERE) {
      expect(filesIn(name), name).toBeGreaterThan(0);
      expect(NAMES).toContain(name);
    }
  });

  it("N-2 끄는 변수를 주면 캐시 파일이 하나도 생기지 않는다", () => {
    runBoth(CODE_CACHES_OFF_ENV);
    for (const name of NAMES) expect(filesIn(name), name).toBe(0);
  });

  it("N-3 이름 판별은 옆 이름을 캐시로 보지 않는다", () => {
    for (const name of [...NAMES, "tsx-0", "tsx-1000"]) expect(isTempCodeCacheName(name), name).toBe(true);
    for (const name of ["", "tsx-", "tsx-abc", "tsx-501x", "xtsx-501", "node-compile-cache2", "node-compile-cache.bak"]) {
      expect(isTempCodeCacheName(name), name).toBe(false);
    }
  });

  it("PM-23 N-4 이름은 잰 값 그대로다", () => {
    const sorted = (uid: number | undefined): string[] => [...tempCodeCacheNames(uid)].sort();
    expect(sorted(501)).toEqual(["jest_dx", "jiti", "node-compile-cache", "tsx-501", "v8-compile-cache-501"]);
    expect(sorted(1000)).toEqual(["jest_rs", "jiti", "node-compile-cache", "tsx-1000", "v8-compile-cache-1000"]);
    expect(sorted(0)).toEqual(["jest_0", "jiti", "node-compile-cache", "tsx-0", "v8-compile-cache-0"]);
    expect(sorted(undefined)).toEqual(["jiti", "node-compile-cache"]);
  });

  it("PM-23 N-5 목록의 이름은 모두 판별이 안다", () => {
    for (const uid of [undefined, 0, 501, 1000, 4294967294]) {
      for (const name of tempCodeCacheNames(uid)) expect(isTempCodeCacheName(name), name).toBe(true);
    }
  });

  it("N-6 새 세 모양의 판별", () => {
    for (const name of ["jest_0", "jest_dx", "jest_rs", "v8-compile-cache-0", "v8-compile-cache-1000", "jiti"]) {
      expect(isTempCodeCacheName(name), name).toBe(true);
    }
    for (const name of [
      "jest_", "jest", "jest-dx", "jest_DX", "xjest_dx", "jest_dx.bak",
      "v8-compile-cache", "v8-compile-cache-", "v8-compile-cache-abc", "v8-compile-cache-501x", "xv8-compile-cache-501",
      "jiti2", "jiti.bak", "xjiti",
    ]) {
      expect(isTempCodeCacheName(name), name).toBe(false);
    }
  });

  it("N-7 끄는 변수의 값", () => {
    expect(CODE_CACHES_OFF_ENV).toEqual({
      TSX_DISABLE_CACHE: "1",
      NODE_DISABLE_COMPILE_CACHE: "1",
      DISABLE_V8_COMPILE_CACHE: "1",
      JITI_FS_CACHE: "false",
    });
  });

  it("PM-23 CC-P4 다섯 폴더가 모두 없는 리눅스 계획이 거부되지 않고 다섯을 빈 폴더로 만들어 읽기 전용으로 마운트한다", () => {
    const zone = "/tmp";
    const caches = ["jest_rs", "jiti", "node-compile-cache", "tsx-1000", "v8-compile-cache-1000"].map((name) => `${zone}/${name}`);
    const result = buildBwrapPlan(
      makeSandboxSpec({ writePaths: [zone], denyWritePaths: tempCodeCacheNames(1000).map((name) => `${zone}/${name}`) }),
      { arch: "x64", auxDir: "/tmp/sponge-bwrap-aux", pathKind: (p) => (p === zone ? "dir" : "missing"), listDir: () => [] },
    );
    if (!result.ok) throw new Error(`계획 거부: ${JSON.stringify(result.error)}`);
    const { create, args } = result.plan;
    expect([...create].sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual(caches.map((c) => ({ path: c, kind: "dir" })));
    for (const cache of caches) {
      expect(args.filter((arg, i) => arg === "--ro-bind" && args[i + 1] === cache), cache).toHaveLength(1);
    }
  });
});
