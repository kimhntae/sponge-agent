/**
 * 명령 찾기(T-1965) — 이름으로 띄울 때 OS 가 고를 바이너리를 먼저 찾아 절대 경로로 준다. 같다고 약속할 수 없으면 이름 그대로다.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { processSearchPath } from "../../../src/platform/config/search-path.js";
import { resolveCommand, resolveTrustedCommand, trustedSearchPath, untrustedPathEntries } from "../../../src/platform/process/resolve-command.js";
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

describe("resolveTrustedCommand (T-2316)", () => {
  const [here, abs, none] = ["trusted-here", "trusted-abs", "trusted-none"].map((name) => path.join(root, name)) as [string, string, string];
  const put = (dir: string, name = "tool"): string => {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    fs.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
    return file;
  };
  const tool = put(abs);
  fs.mkdirSync(none);
  put(here);
  /** `here`, written from this process's folder: the file is really there for whoever would follow the entry. */
  const relative = path.relative(process.cwd(), here);
  const missing = "/nonexistent/tool";

  it("T-1 상대 항목이 앞에 있고 거기 파일이 있어도 절대 항목의 것", () => {
    expect(fs.existsSync(path.join(relative, "tool"))).toBe(true);
    expect(resolveTrustedCommand("tool", `${relative}:${abs}`)).toBe(tool);
  });

  it.each([`:${abs}`, `${none}::${abs}`, `${abs}:`])("T-2 빈 항목은 건너뛴다 — %#", (searchPath) => {
    expect(resolveTrustedCommand("tool", searchPath)).toBe(tool);
  });

  it.each(["rel", ".", "./rel", "~/bin", ":"])("T-3 상대·빈 항목뿐이면 없는 자리 — %s", (searchPath) => {
    expect(resolveTrustedCommand("tool", searchPath)).toBe(missing);
  });

  it("T-4 상대 항목에만 파일이 있으면 없는 자리", () => {
    expect(resolveTrustedCommand("tool", `${relative}:${none}`)).toBe(missing);
  });

  it.each(cases.filter((c) => c.expected.startsWith(root) && c.searchPath?.split(":").every((dir) => path.isAbsolute(dir))))(
    "T-5 절대 항목뿐이면 resolveCommand 와 같다 — $name",
    ({ command, searchPath, expected }) => {
      expect(resolveTrustedCommand(command, searchPath)).toBe(expected);
    },
  );

  it.each([none, "", undefined])("T-6 없으면 띄울 때 ENOENT 인 절대 경로다 — %#", (searchPath) => {
    vi.stubEnv("PATH", abs);
    const command = resolveTrustedCommand("tool", searchPath);
    expect(command).toBe(missing);
    expect(() => execFileSync(command, [], { stdio: "ignore" })).toThrow(expect.objectContaining({ code: "ENOENT" }) as Error);
  });

  it("T-7 답을 기억하지 않는다 — 지우면 다음 호출은 다음 폴더를 준다", () => {
    const [first, second] = [put(path.join(root, "t7-first")), put(path.join(root, "t7-second"))];
    const searchPath = `${path.dirname(first)}:${path.dirname(second)}`;
    expect(resolveTrustedCommand("tool", searchPath)).toBe(first);
    fs.rmSync(first);
    expect(resolveTrustedCommand("tool", searchPath)).toBe(second);
  });
});

describe("trustedSearchPath · untrustedPathEntries (T-2349)", () => {
  const mixed = "rel:/b::.:./c:~/bin:/a/:/b";

  it("PM-35 P-1 절대 경로 항목만 순서대로 남긴다", () => {
    expect(trustedSearchPath(mixed)).toBe("/b:/a/:/b");
  });

  it("P-2 빠진 항목을 순서대로 준다", () => {
    expect(untrustedPathEntries(mixed)).toEqual(["rel", "", ".", "./c", "~/bin"]);
  });

  it.each([undefined, "", ":", "rel:."])("PM-35 P-3 남는 것이 없으면 없는 폴더 하나다 — %j", (searchPath) => {
    expect(trustedSearchPath(searchPath)).toBe("/nonexistent");
  });

  it.each([
    [undefined, []],
    ["", []],
    [":", ["", ""]],
    ["/a:/b", []],
  ])("P-4 빠진 항목의 경계 — %j", (searchPath, expected) => {
    expect(untrustedPathEntries(searchPath)).toEqual(expected);
  });
});
