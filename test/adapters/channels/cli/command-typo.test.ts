import { describe, expect, it } from "vitest";
import { BUILTIN_COMMANDS } from "../../../../src/adapters/channels/cli/builtin-commands.js";
import { nearestBuiltin } from "../../../../src/adapters/channels/cli/command-typo.js";

const NAMES: readonly string[] = BUILTIN_COMMANDS.map((command) => command.name);

/** Every string one letter away from `name`: a letter dropped, added or changed, or two neighbours swapped. */
function slips(name: string): string[] {
  const letters = [..."abcdefghijklmnopqrstuvwxyz"];
  const out: string[] = [];
  for (let i = 0; i <= name.length; i++) {
    for (const letter of letters) {
      out.push(name.slice(0, i) + letter + name.slice(i));
      if (i < name.length) out.push(name.slice(0, i) + letter + name.slice(i + 1));
    }
    if (i < name.length) out.push(name.slice(0, i) + name.slice(i + 1));
    if (i < name.length - 1) out.push(name.slice(0, i) + name[i + 1] + name[i] + name.slice(i + 2));
  }
  return out;
}

describe("nearestBuiltin — 내장 명령의 한 글자 오타 (T-2104)", () => {
  it.each([
    ["proejct", "project"], // 이웃 바뀜
    ["projct", "project"], // 빠짐
    ["projectt", "project"], // 더함
    ["projecr", "project"], // 바뀜
    ["roject", "project"], // 첫 글자 빠짐
    ["hlep", "help"],
    ["skill", "skills"],
  ])("T1 %s → %s", (typed, expected) => {
    expect(nearestBuiltin(typed)).toBe(expected);
  });

  it.each(["hel", "exi", "hlp", ""])("T2 네 글자 미만 '%s' 은 판정하지 않는다", (typed) => {
    expect(nearestBuiltin(typed)).toBeUndefined();
  });

  it.each(["project/", "skill/s", "tmp/foo"])("T3 경로 '%s' 는 판정하지 않는다", (typed) => {
    expect(nearestBuiltin(typed)).toBeUndefined();
  });

  it.each([...NAMES, "prjct", "porjetc", "crojept", "unknown", "deploy", "status", "github"])(
    "T4 내장 이름 자체이거나 한 글자보다 먼 '%s' 는 오타가 아니다",
    (typed) => {
      expect(nearestBuiltin(typed)).toBeUndefined();
    },
  );

  it("T5 이름은 대소문자까지 본다", () => {
    expect(nearestBuiltin("Project")).toBe("project");
    expect(nearestBuiltin("PROJECT")).toBeUndefined();
  });

  it("T6 모든 내장 이름의 한 글자 차이를 전부 찾고, 여럿이면 목록의 첫째다", () => {
    const first = new Map<string, string>();
    for (const name of NAMES) for (const slip of slips(name)) if (!first.has(slip)) first.set(slip, name);
    let checked = 0;
    for (const [slip, name] of first) {
      if (slip.length < 4 || NAMES.includes(slip)) continue;
      expect(nearestBuiltin(slip), slip).toBe(name);
      checked += 1;
    }
    expect(checked).toBeGreaterThan(1000);
  });
});
