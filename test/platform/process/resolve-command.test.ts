/**
 * 명령 찾기(T-1965) — 이름으로 띄울 때 OS 가 고를 바이너리를 먼저 찾아 절대 경로로 준다. 같다고 약속할 수 없으면 이름 그대로다.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { processSearchPath } from "../../../src/platform/config/search-path.js";
import { resolveCommand } from "../../../src/platform/process/resolve-command.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import { resolveCases } from "./resolve-command-cases.js";

const root = makeTempDir("resolve-command-");
afterAll(() => cleanupDir(root));
afterEach(() => {
  vi.unstubAllEnvs(); // 워커 프로세스를 다른 파일과 함께 쓴다
});
const cases = resolveCases(root);

describe("resolveCommand (T-1965)", () => {
  it.each(cases)("$name", ({ command, searchPath, expected }) => {
    expect(resolveCommand(command, searchPath)).toBe(expected);
  });

  it("R-6 PATH 가 없으면 process.env 를 보지 않고 이름 그대로 준다", () => {
    expect(resolveCommand("sh", undefined)).toBe("sh");
  });

  it.each(cases.filter((c) => c.expected.startsWith(root)))("R-10 OS 가 이름으로 고르는 것과 같다 — $name", ({ command, searchPath, expected }) => {
    const picked = execFileSync(command, [], { encoding: "utf8", env: { PATH: searchPath } }).trim();
    expect(picked).toBe(expected);
  });

  it("R-5 못 찾은 이름을 그대로 띄우면 전과 같은 ENOENT 다", () => {
    const missing = cases.find((c) => c.name.startsWith("R-5"))!;
    const command = resolveCommand(missing.command, missing.searchPath);
    expect(() => execFileSync(command, [], { env: { PATH: missing.searchPath }, stdio: "ignore" })).toThrow(
      expect.objectContaining({ code: "ENOENT" }) as Error,
    );
  });

  it("R-11 답을 기억하지 않는다 — 지우면 다음 호출은 다음 폴더를 준다", () => {
    const [first, second] = [path.join(root, "first"), path.join(root, "second")];
    for (const d of [first, second]) {
      fs.mkdirSync(d);
      fs.writeFileSync(path.join(d, "moved"), "", { mode: 0o755 });
    }
    const searchPath = `${first}:${second}`;
    expect(resolveCommand("moved", searchPath)).toBe(path.join(first, "moved"));
    fs.rmSync(path.join(first, "moved"));
    expect(resolveCommand("moved", searchPath)).toBe(path.join(second, "moved"));
  });

  it("R-12 processSearchPath 는 부를 때의 PATH 를 준다", () => {
    vi.stubEnv("PATH", "/x:/y");
    expect(processSearchPath()).toBe("/x:/y");
    vi.stubEnv("PATH", undefined);
    expect(processSearchPath()).toBeUndefined();
  });
});
