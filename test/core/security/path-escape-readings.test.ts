/**
 * path-escape 읽기 비교 표 (T-631) — 셸 쪼개기를 공유 렉서 읽기(`readShellArguments`)로 옮기기 전후를 고정한다.
 *
 * - `literal`·`removal`: 옮기기 전(공백·정규식 쪼개기) `listLiteralPaths`·`listRemovalTargets` 출력. 홈 `/h`.
 * - `after`: 옮긴 뒤 값이 바뀐 칸만. 생략하면 그대로다.
 * - `fakeWords`: 옛 쪼개기가 셸 기호를 붙인 채 읽은 가짜 낱말(`/o/a;rm`, `` /tmp` ``, `/h/'a`) — 셸이 열지 않는 문자열이다.
 *   이 낱말이 빠진 칸에는 같은 폴더의 실제 경로가 들어온다. 그 밖의 옛 값은 모두 새 값에 남는다(덜 막는 칸 0).
 *
 * - `programTextOff`: T-1109 뒤 `literal` 값 — 다시 읽은 따옴표 인자·heredoc 본문(프로그램 글자)의 낱말은 더 읽지 않는다
 *   (사용자 결정 11-08, 명세 PM-12). 넓어지기만 한다는 아래 불변식은 T-631 의 `after` 까지만 본다.
 *
 * 삭제 목록이 넓어지면 게이트가 그 피연산자의 링크 대상을 판정하지 않는다(삭제는 링크 항목에 작용). 그래서 링크를 따라
 * 쓰는 `shred` 는 `entryOnly` 목록에서 빠진다 — 사용자 결정 11-05(T-631 덜 막는 칸 보고, 안 A).
 */
import { describe, expect, it } from "vitest";
import * as literalPath from "../../../src/core/security/literal-path.js";
import * as pathEscape from "../../../src/core/security/path-escape.js";
import { listLiteralPaths, listRemovalTargets } from "../../../src/core/security/path-escape.js";

type Row = {
  readonly input: string;
  readonly literal: readonly string[];
  readonly removal: readonly string[];
  readonly after?: { readonly literal?: readonly string[]; readonly removal?: readonly string[] };
  readonly fakeWords?: readonly string[];
  /**
   * T-1109 (user decision 2026-11-08): the `literal` list once program text stopped being read — words of a
   * quoted argument read again or a heredoc body. Set only where it differs. The removal list is not affected.
   */
  readonly programTextOff?: readonly string[];
  /**
   * T-1584: the `removal` list once the command word came from the shared command reading (`readCommandPosition`) —
   * a removal behind a wrapper, keyword or value option (`then rm`, `xargs rm`, `sudo -u root rm`) is listed. The
   * accepted limit this table recorded for those closes; set only where it differs, and it only widens.
   */
  readonly sharedReading?: { readonly removal: readonly string[] };
  /**
   * T-1724 (user decision 2026-11-28): the `literal` list once brace expansions were added on top of the written
   * reading — set only where it differs, and it only appends.
   */
  readonly braceExpanded?: readonly string[];
};

const H = { homeDir: "/h" };

const ROWS: readonly Row[] = [
  { input: "cp /o/a /o2/b", literal: ["/o/a", "/o2/b"], removal: [] },
  { input: "cat ~/x $HOME/y \"${HOME}/z\" ../news/w", literal: ["/h/x", "/h/y", "/h/z"], removal: [] },
  { input: "cat ../a ../../b sub/../c", literal: [], removal: [] },
  { input: "cd /abs/dir && cd .. && cat x", literal: ["/abs/dir"], removal: [] },
  { input: "cat /a/../b ~/c/../d", literal: ["/a/../b", "/h/c/../d"], removal: [] }, // T-707: `..` is not folded
  { input: "echo hi > /dev/null", literal: [], removal: [] },
  { input: "/usr/bin/env python3 /o/s.py", literal: ["/o/s.py"], removal: [] },
  { input: "\"/usr/bin/env\" /o/s.py", literal: ["/o/s.py"], removal: [] },
  { input: "(/bin/cat /o/x)", literal: ["/o/x"], removal: [] },
  { input: "{ /bin/cat /o/x; }", literal: ["/bin/cat", "/o/x"], removal: [] },
  { input: "FOO=1 /bin/cat /o/x", literal: ["/bin/cat", "/o/x"], removal: [] },
  { input: "tar --file=/o/a.tar -c .", literal: ["/o/a.tar"], removal: [] },
  { input: "FOO=/o/x cmd", literal: ["/o/x"], removal: [] },
  { input: "cmd =/o/x", literal: ["/o/x"], removal: [] },
  { input: "python3 -c \"open('/'+'tmp/x','w')\"", literal: [], removal: [] },
  { input: "diff /dev/fd/63 /etc/hosts", literal: ["/etc/hosts"], removal: [] },
  { input: "cat '/o/a b' /o/c", literal: ["/o/a", "/o/c"], removal: [], after: {literal: ["/o/a b", "/o/c", "/o/a"]}, programTextOff: ["/o/a b", "/o/c"] },
  { input: "cat \"/o/a b\"", literal: ["/o/a"], removal: [], after: {literal: ["/o/a b", "/o/a"]}, programTextOff: ["/o/a b"] },
  { input: "cat /o/a\\ b", literal: ["/o/a\\"], removal: [], after: {literal: ["/o/a b", "/o/a"]}, fakeWords: ["/o/a\\"], programTextOff: ["/o/a b"] },
  { input: "echo \"a /etc/passwd\"", literal: ["/etc/passwd"], removal: [], programTextOff: [] },
  { input: "bash -c \"cat /etc/shadow\"", literal: ["/etc/shadow"], removal: [], programTextOff: [] },
  { input: "bash -c 'cat</etc/shadow'", literal: [], removal: [] },
  { input: "cat < /etc/shadow", literal: ["/etc/shadow"], removal: [] },
  { input: "cat</etc/shadow", literal: [], removal: [], after: {literal: ["/etc/shadow"]} },
  { input: "cat x>/o/y", literal: [], removal: [], after: {literal: ["/o/y"]} },
  { input: "echo 1 >/o/a 2>/o/b &>/o/c >>/o/d", literal: ["/o/a", "/o/c", "/o/d"], removal: [], after: {literal: ["/o/a", "/o/b", "/o/c", "/o/d"]} },
  { input: "echo x | tee /o/t", literal: ["/o/t"], removal: [] },
  { input: "ls # /o/comment", literal: ["/o/comment"], removal: [] },
  { input: "cat <<EOF\n/o/heredoc\nEOF", literal: ["/o/heredoc"], removal: [], programTextOff: [] },
  { input: "echo $(cat /o/sub)", literal: ["/o/sub"], removal: [] },
  { input: "echo `cat /o/tick`", literal: ["/o/tick`"], removal: [], after: {literal: ["/o/tick"]}, fakeWords: ["/o/tick`"] },
  { input: "echo \"$(cat /o/qsub)\"", literal: ["/o/qsub"], removal: [] },
  { input: "a; b && c /o/1 || d /o/2 | e /o/3 & f /o/4\ng /o/5", literal: ["/o/1", "/o/2", "/o/3", "/o/4", "/o/5"], removal: [] },
  { input: "ls /tmp; cat /o/x", literal: ["/tmp", "/o/x"], removal: [] },
  { input: "rm -rf /tmp", literal: ["/tmp"], removal: ["/tmp"] },
  { input: "sudo rm -rf /tmp/a /o/b", literal: ["/tmp/a", "/o/b"], removal: ["/tmp/a", "/o/b"] },
  { input: "/bin/rm /o/x", literal: ["/o/x"], removal: ["/o/x"] },
  { input: "env FOO=1 rm /o/x", literal: ["/o/x"], removal: ["/o/x"] },
  { input: "command rm -- /o/x", literal: ["/o/x"], removal: ["/o/x"] },
  { input: "mv /o/a /o/b", literal: ["/o/a", "/o/b"], removal: ["/o/a", "/o/b"] },
  { input: "rmdir ~/d && unlink $HOME/l; shred ${HOME}/s", literal: ["/h/d", "/h/l", "/h/s"], removal: ["/h/d", "/h/l", "/h/s"] },
  { input: "trash /o/t", literal: ["/o/t"], removal: ["/o/t"] },
  { input: "rm /o/x > /o/log", literal: ["/o/x", "/o/log"], removal: ["/o/x", "/o/log"] },
  { input: "rm /o/x 2>/dev/null", literal: ["/o/x"], removal: ["/o/x"], after: {removal: ["/o/x", "/dev/null"]} },
  { input: "echo \"a; rm /tmp\"", literal: ["/tmp"], removal: ["/tmp"], programTextOff: [] },
  { input: "bash -c \"cd x; rm -rf /tmp\"", literal: ["/tmp"], removal: ["/tmp"], programTextOff: [] },
  { input: "bash -c \"rm -rf /tmp\"", literal: ["/tmp"], removal: [], after: {removal: ["/tmp"]}, programTextOff: [] },
  { input: "{ rm /o/x; }", literal: ["/o/x"], removal: [], after: {removal: ["/o/x"]} },
  { input: "(rm /o/x)", literal: ["/o/x"], removal: ["/o/x"] },
  { input: "echo $(rm /o/x)", literal: ["/o/x"], removal: [], after: {removal: ["/o/x"]} },
  { input: "echo `rm /o/x`", literal: ["/o/x`"], removal: [], after: {literal: ["/o/x"], removal: ["/o/x"]}, fakeWords: ["/o/x`"] },
  { input: "rm '/o/a b'", literal: ["/o/a"], removal: ["/o/a"], after: {literal: ["/o/a b", "/o/a"], removal: ["/o/a b", "/o/a"]}, programTextOff: ["/o/a b"] },
  { input: "rm \"$HOME/x\"", literal: ["/h/x"], removal: ["/h/x"] },
  { input: "rm ~/'a b'", literal: ["/h/'a"], removal: ["/h/'a"], after: {literal: ["/h/a b", "/h/a"], removal: ["/h/a b", "/h/a"]}, fakeWords: ["/h/'a"], programTextOff: ["/h/a b"] },
  { input: "\"rm\" /o/x", literal: ["/o/x"], removal: ["/o/x"] },
  { input: "if true; then rm /o/x; fi", literal: ["/o/x"], removal: [], sharedReading: { removal: ["/o/x"] } },
  { input: "xargs rm /o/x", literal: ["/o/x"], removal: [], sharedReading: { removal: ["/o/x"] } },
  { input: "find /tmp -delete", literal: ["/tmp"], removal: [] },
  { input: "rm ../x ./y z", literal: [], removal: [] },
  { input: "cat /o/a;rm /o/b", literal: ["/o/a;rm", "/o/b"], removal: ["/o/b"], after: {literal: ["/o/a", "/o/b"]}, fakeWords: ["/o/a;rm"] },
  { input: "cat /o/a&&rm /o/b", literal: ["/o/a&&rm", "/o/b"], removal: ["/o/b"], after: {literal: ["/o/a", "/o/b"]}, fakeWords: ["/o/a&&rm"] },
  { input: "cat /o/a|rm /o/b", literal: ["/o/a|rm", "/o/b"], removal: ["/o/b"], after: {literal: ["/o/a", "/o/b"]}, fakeWords: ["/o/a|rm"] },
  { input: "cat x 2>&1 /o/after", literal: ["/o/after"], removal: [] },
  { input: "ls -la ~ $HOME ${HOME}", literal: ["/h"], removal: [] },
  { input: "cat ~user/x", literal: [], removal: [] },
  { input: "echo /proc/self/x", literal: ["/proc/self/x"], removal: [] },
  { input: "cat /dev/stdin /dev/tty", literal: ["/dev/tty"], removal: [] },
  { input: "rm $(echo /tmp)", literal: ["/tmp"], removal: ["/tmp"] },
  { input: "rm `echo /tmp`", literal: ["/tmp`"], removal: ["/tmp`"], after: {literal: ["/tmp"], removal: ["/tmp"]}, fakeWords: ["/tmp`"] },
  { input: "rm \"$(echo /tmp)\"", literal: ["/tmp"], removal: ["/tmp"] },
  { input: "rm '/tmp x'", literal: ["/tmp"], removal: ["/tmp"], after: {literal: ["/tmp x", "/tmp"], removal: ["/tmp x", "/tmp"]}, programTextOff: ["/tmp x"] },
  { input: "rm /o/x # c /tmp", literal: ["/o/x", "/tmp"], removal: ["/o/x", "/tmp"] },
  { input: "rm /o/x <<EOF\n/tmp\nEOF", literal: ["/o/x", "/tmp"], removal: ["/o/x"], programTextOff: ["/o/x"] },
  { input: "diff <(cat /o/a) /o/b", literal: ["/o/a", "/o/b"], removal: [] },
  { input: "a=(/o/x)", literal: [], removal: [], after: {literal: ["/o/x"]} },
  { input: "cat {/o/a,/o/b}", literal: [], removal: [], after: {literal: ["/o/a,/o/b"]}, braceExpanded: ["/o/a,/o/b", "/o/a", "/o/b"] },
  { input: "cat $'/o/x'", literal: [], removal: [] },
  { input: "cat \\\"/o/x\\\"", literal: [], removal: [] },
  { input: "cat \"/o/x", literal: ["/o/x"], removal: [] },
  { input: "rm\t/o/x", literal: ["/o/x"], removal: ["/o/x"] },
  { input: "sudo -u root rm /o/x", literal: ["/o/x"], removal: [], sharedReading: { removal: ["/o/x"] } },
  { input: "(cd /o && rm -rf /o/y)", literal: ["/o", "/o/y"], removal: ["/o/y"] },
  { input: "rm -rf \"$(pwd)\"/x", literal: [], removal: [] },
  { input: "ssh host \"cat /etc/x; rm /tmp\"", literal: ["/etc/x", "/tmp"], removal: ["/tmp"], programTextOff: [] },
  { input: "cat ~/.ssh/id;ls", literal: ["/h/.ssh/id;ls"], removal: [], after: {literal: ["/h/.ssh/id"]}, fakeWords: ["/h/.ssh/id;ls"] },
  { input: "echo ${HOME}/x", literal: ["/h/x"], removal: [] },
  { input: "\"$HOME\"/x", literal: [], removal: [], after: {literal: ["/h/x"]} },
  { input: "ls #/o/c", literal: [], removal: [] },
  { input: "cat a#/o/x", literal: [], removal: [] },
  { input: "mv \"/o/a b\" /o/c", literal: ["/o/a", "/o/c"], removal: ["/o/a", "/o/c"], after: {literal: ["/o/a b", "/o/c", "/o/a"], removal: ["/o/a b", "/o/a", "/o/c"]}, programTextOff: ["/o/a b", "/o/c"] },
  { input: "  /usr/bin/env /o/x", literal: ["/o/x"], removal: [] },
  { input: "/bin/cat /bin/cat", literal: ["/bin/cat"], removal: [] },
  { input: "$(which rm) /o/x", literal: ["/o/x"], removal: [] },
  { input: "shred -u ~/l && rm ~/m", literal: ["/h/l", "/h/m"], removal: ["/h/l", "/h/m"] },
  { input: "{ shred ~/l; }", literal: ["/h/l"], removal: [], after: {removal: ["/h/l"]} },
];

describe("path-escape 읽기 비교 표 (T-631)", () => {
  it.each(ROWS.map((row) => [row.input, row] as const))("%j — 지금 출력이 표와 같다", (_input, row) => {
    expect(listLiteralPaths(row.input, H)).toEqual(
      row.braceExpanded ?? row.programTextOff ?? row.after?.literal ?? row.literal,
    );
    expect(listRemovalTargets(row.input, H)).toEqual(row.sharedReading?.removal ?? row.after?.removal ?? row.removal);
  });

  it("바뀐 칸은 넓어지기만 한다 — 옛 값 중 가짜 낱말 말고는 모두 남는다", () => {
    for (const row of ROWS) {
      const fake = new Set(row.fakeWords ?? []);
      for (const key of ["literal", "removal"] as const) {
        const now = row.after?.[key] ?? row[key];
        for (const old of row[key]) if (!fake.has(old)) expect(now, `${row.input} ${key}`).toContain(old);
      }
    }
  });

  it("가짜 낱말이 빠진 칸에는 같은 폴더의 실제 경로가 들어온다", () => {
    for (const row of ROWS) {
      for (const fake of row.fakeWords ?? []) {
        const parent = fake.slice(0, fake.lastIndexOf("/") + 1);
        const now = [...(row.programTextOff ?? row.after?.literal ?? row.literal), ...(row.after?.removal ?? row.removal)];
        expect(now.some((p) => p.startsWith(parent) && p !== fake), `${row.input} ${fake}`).toBe(true);
      }
    }
  });

  it("R-D3 코드 문자열은 다시 읽지 않아 가짜 경로가 생기지 않는다", () => {
    const found = listLiteralPaths(`python3 -c "open('/'+'tmp/x','w')"`, H);
    expect(found.filter((p) => p.startsWith("/+"))).toEqual([]);
  });

  it("R-S1·R-S2 치환이 든 낱말은 후보가 아니고, 치환 안 경로는 잡힌다", () => {
    expect(listLiteralPaths('cat "$(pwd)"/x', H)).not.toContain("/x");
    expect(listRemovalTargets('rm -rf "$(pwd)"/x', H)).not.toContain("/x");
    expect(listLiteralPaths("echo $(cat /o/s)", H)).toEqual(["/o/s"]);
  });

  it("R-E1 빈 입력·공백만은 빈 목록이고 예외가 없다", () => {
    for (const command of ["", "   "]) {
      expect(listLiteralPaths(command, H)).toEqual([]);
      expect(listRemovalTargets(command, H)).toEqual([]);
    }
  });

  it("R-DET 같은 입력은 같은 출력", () => {
    for (const { input } of ROWS) {
      expect(listLiteralPaths(input, H)).toEqual(listLiteralPaths(input, H));
      expect(listRemovalTargets(input, H)).toEqual(listRemovalTargets(input, H));
    }
  });

  it("R-EXP path-escape 가 다시 내보낸 셋은 literal-path 의 것과 같다", () => {
    expect(pathEscape.resolveLiteralPath).toBe(literalPath.resolveLiteralPath);
    expect(pathEscape.isHarmlessAbsolutePath).toBe(literalPath.isHarmlessAbsolutePath);
    expect(pathEscape.HARMLESS_ABSOLUTE_PATHS).toBe(literalPath.HARMLESS_ABSOLUTE_PATHS);
  });

  it("PM-07 entryOnly 는 링크를 따라 쓰는 shred 의 피연산자를 뺀다", () => {
    expect(listRemovalTargets("shred -u ~/l && rm ~/m", H)).toEqual(["/h/l", "/h/m"]);
    expect(listRemovalTargets("shred -u ~/l && rm ~/m", { ...H, entryOnly: true })).toEqual(["/h/m"]);
    expect(listRemovalTargets("{ shred ~/l; }", { ...H, entryOnly: true })).toEqual([]);
  });

  // T-697 사용자 결정 11-05: 끝 `/` 피연산자는 링크를 따르는 삭제(macOS 실측 `rm -r l/` 는 대상 폴더를 지운다).
  describe("PM-07 entryOnly 와 끝 `/` (T-697)", () => {
    const entry = (input: string): string[] => listRemovalTargets(input, { ...H, entryOnly: true });

    it("PM-07 RT-1 끝 `/` 없는 rm·mv 는 링크 항목 삭제로 남는다 — mv 목적지도 기존대로 목록에 든다(RT-1b)", () => {
      expect(entry("rm ~/l")).toEqual(["/h/l"]);
      expect(entry("mv ~/l /h/d")).toEqual(["/h/l", "/h/d"]);
    });

    it.each(["rm -r ~/l/", "rm -rf ~/l//", "rmdir ~/l/"])("PM-07 RT-2 끝 `/` 는 빠진다 — %s", (input) => {
      expect(entry(input)).toEqual([]);
    });

    it("PM-07 RT-2b 끝 `/` 로 옮기면 원본만 빠지고 목적지는 남는다", () => {
      expect(entry("mv ~/l/ /h/d")).toEqual(["/h/d"]);
    });

    it("PM-07 RT-8 목적지에 끝 `/` 가 붙어도 빠진다(목적지 링크 대상도 판정받는 쪽)", () => {
      expect(entry("mv /h/x /h/d/")).toEqual(["/h/x"]);
      expect(entry("mv ~/l/ /h/d/")).toEqual([]);
    });

    it.each(["trash ~/l/", "unlink ~/l/"])("PM-07 RT-3 동사와 무관하다 — %s", (input) => {
      expect(entry(input)).toEqual([]);
    });

    it.each(["rm ~/l; rm -r ~/l/", "rm -r ~/l/ && rm ~/l", "shred -u ~/l && rm ~/l"])(
      "PM-07 RT-4 RT-5 같은 경로가 둘 다로 나오면 따르는 쪽이 이긴다 — %s",
      (input) => {
        expect(entry(input)).toEqual([]);
      },
    );

    it("PM-07 RT-6 끝 `/` 없는 옆 피연산자는 남는다", () => {
      expect(entry("rm -r ~/l/ ~/m")).toEqual(["/h/m"]);
    });

    it("RT-7 entryOnly 없이는 끝 `/` 를 지운 같은 경로 모양이다", () => {
      expect(listRemovalTargets("rm -r ~/l/", H)).toEqual(["/h/l"]);
      expect(pathEscape.followsLastLink).toBe(literalPath.followsLastLink);
    });
  });
});
