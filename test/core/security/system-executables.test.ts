/** 시스템·Homebrew 실행 파일 폴더와 이름 일치 (T-2037 · 명령줄 도구의 파이썬 T-2046). */
import { describe, expect, it } from "vitest";
import {
  isSystemExecutablePath,
  runsUnderOwnName,
  SYSTEM_EXECUTABLE_ROOTS,
} from "../../../src/core/security/system-executables.js";

/** 명령줄 도구의 파이썬 본체가 있는 폴더 — venv 의 링크가 여기서 끝난다. */
const FW = "/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework";

describe("isSystemExecutablePath", () => {
  it("폴더 목록 — 한 줄이 늘면 묻지 않고 부르는 범위가 넓어진다", () => {
    expect(SYSTEM_EXECUTABLE_ROOTS).toEqual([
      "/bin",
      "/sbin",
      "/usr/bin",
      "/usr/sbin",
      "/usr/local/bin",
      "/usr/local/sbin",
      "/usr/local/opt",
      "/usr/local/Cellar",
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
      "/opt/homebrew/opt",
      "/opt/homebrew/Cellar",
      "/Library/Developer/CommandLineTools/usr/bin",
      FW,
    ]);
    for (const root of SYSTEM_EXECUTABLE_ROOTS) expect(isSystemExecutablePath(`${root}/x/1/bin/x`), root).toBe(true);
  });

  it.each([
    "/usr/binx/a",
    "/usr/local/Cellarx/a",
    "/usr/local/share/a",
    "/opt/homebrewx/bin/a",
    "/Library/Developer/a",
    "/Users/u/usr/bin/a",
    "/Users/u/.pyenv/versions/3/bin/python",
    "/usr/bin/../../Users/u/a",
    "/usr/bin",
    "/usr/bin/",
    "usr/bin/a",
    "",
    // 명령줄 도구 파이썬 폴더의 이웃과, 같은 이름을 흉내 낸 홈·임시 구역의 폴더 (T-2046)
    FW,
    `${FW}x/a`,
    "/Library/Developer/CommandLineTools/Library/a",
    "/Library/Developer/CommandLineTools/Library/Frameworks/Other.framework/a",
    "/Library/Frameworks/Python.framework/Versions/3.13/bin/python3.13",
    "/Applications/Xcode.app/Contents/Developer/Library/Frameworks/Python3.framework/Versions/3.9/bin/python3.9",
    `/Users/u${FW}/Versions/3.9/bin/python3.9`,
    `/private/tmp${FW}/Versions/3.9/bin/python3.9`,
    `${FW}/../../../../../../Users/u/a`,
  ])("%j 는 아니다", (target) => {
    expect(isSystemExecutablePath(target)).toBe(false);
  });

  it.each(["3.9", "3.13"])("명령줄 도구의 파이썬 %s 본체는 시스템 프로그램이다 (T-2046)", (version) => {
    expect(isSystemExecutablePath(`${FW}/Versions/${version}/bin/python${version}`)).toBe(true);
  });
});

describe("runsUnderOwnName", () => {
  it.each([
    ["python", "python3"],
    ["python", "python3.14"],
    ["python3", "python3.14"],
    ["sh", "sh"],
    ["env", "env"],
  ])("%s → %s 는 제 이름이다", (written, program) => {
    expect(runsUnderOwnName(written, program)).toBe(true);
  });

  it.each([
    ["python", "python3-config"],
    ["python", "python3.14t"],
    ["python", "pythonw"],
    ["python", "rm"],
    ["py", "python3"],
    ["x", "sudo"],
    ["𝜋thon", "python3.14"],
    ["python3.9", "python3"],
    ["sudo1", "sudo"],
    ["", "3"],
  ])("%s → %s 는 다른 이름이다", (written, program) => {
    expect(runsUnderOwnName(written, program)).toBe(false);
  });
});
