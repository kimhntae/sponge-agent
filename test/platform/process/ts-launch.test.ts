/**
 * sponge 가 자기 TypeScript 진입점을 띄우는 방법 (T-2283, 설계 20261225_trusted-launch-session §5 TL).
 * 실제로 띄워 보는 것은 `test/tooling/page-extractor-launch.test.ts` 에 있다.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LOADER_PIN_ENV_NAMES, tsLaunch } from "../../../src/platform/process/ts-launch.js";

const TSCONFIG = path.resolve(import.meta.dirname, "../../../tsconfig.json");
const ENTRY = "/opt/sponge/entry.ts";

describe("PM-35 tsLaunch — 인자와 고정한 환경", () => {
  it("TL-01 로더는 file: URL 이고, 받은 환경에 고정값 둘만 더한다", () => {
    const { args, env } = tsLaunch(ENTRY, { PATH: "/p" });
    expect(args).toEqual(["--import", expect.stringMatching(/^file:\/\//), ENTRY]);
    expect(existsSync(fileURLToPath(args[1]!))).toBe(true);
    expect(env).toEqual({ PATH: "/p", TSX_DISABLE_CACHE: "1", TSX_TSCONFIG_PATH: TSCONFIG });
    expect(Object.keys(env).filter((name) => name !== "PATH").sort()).toEqual([...LOADER_PIN_ENV_NAMES].sort());
  });

  it.each(["", "0"])("TL-02 받은 환경의 틀린 값(캐시 %j)을 덮고, 입력 객체는 그대로 둔다", (cache) => {
    const input = { PATH: "/p", TSX_DISABLE_CACHE: cache, TSX_TSCONFIG_PATH: "/elsewhere/tsconfig.json" };
    const before = { ...input };
    expect(tsLaunch(ENTRY, input).env).toEqual({ PATH: "/p", TSX_DISABLE_CACHE: "1", TSX_TSCONFIG_PATH: TSCONFIG });
    expect(input).toEqual(before);
  });
});
