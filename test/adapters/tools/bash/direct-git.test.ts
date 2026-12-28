/**
 * `git` 폴더를 `PATH` 에 넣는 규칙 (T-2331). 값에서 계산하는 쪽과 셸 안에서 도는 쪽을 같은 표로 본다 — 둘이 갈라지면
 * 이어지는 셸과 한 번짜리 셸의 `git` 이 달라진다.
 */
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { directGitScript, withDirectGit } from "../../../../src/adapters/tools/bash/direct-git.js";

const G = "/dev tools/it's/git-core";
const rows: readonly (readonly [string, string, string])[] = [
  ["DG-1 /usr/bin 바로 앞에 넣는다", "/a:/usr/bin:/bin", `/a:${G}:/usr/bin:/bin`],
  ["DG-1 /usr/bin 이 맨 앞이어도", "/usr/bin:/bin", `${G}:/usr/bin:/bin`],
  ["DG-1 /usr/bin 하나뿐이어도", "/usr/bin", `${G}:/usr/bin`],
  ["DG-2 사용자가 앞에 둔 폴더가 이긴다", "/opt/homebrew/bin:/usr/bin", `/opt/homebrew/bin:${G}:/usr/bin`],
  ["DG-3 빈 항목(맨 앞·중간·맨 뒤)과 상대 항목은 그대로", ":/a::rel:/usr/bin:/b:", `:/a::rel:${G}:/usr/bin:/b:`],
  ["DG-3 끝의 빈 항목이 /usr/bin 바로 뒤여도", "/usr/bin:", `${G}:/usr/bin:`],
  ["DG-3 /usr/bin 이 두 번이면 첫 번째 앞에만", "/usr/bin:/a:/usr/bin", `${G}:/usr/bin:/a:/usr/bin`],
  ["DG-4 /usr/bin 이 없으면 그대로", "/a:/usr/bin/x:/bin", "/a:/usr/bin/x:/bin"],
  ["DG-4 이미 앞에 있으면 그대로", `${G}:/a:/usr/bin`, `${G}:/a:/usr/bin`],
  ["DG-4 뒤에 있으면 앞에 넣는다", `/usr/bin:${G}`, `${G}:/usr/bin:${G}`],
];

describe("direct-git", () => {
  for (const [name, before, after] of rows) {
    it(name, () => {
      expect(withDirectGit(before, G)).toBe(after);
      const script = `PATH='${before.replaceAll("'", `'\\''`)}'\n${directGitScript(G)}\nprintf '%s|%s' "$PATH" "\${!__sponge_*}"`;
      expect(execFileSync("/bin/bash", ["-c", script], { encoding: "utf8" })).toBe(`${after}|`);
    });
  }
});
