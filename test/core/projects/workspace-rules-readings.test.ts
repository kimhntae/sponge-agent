/**
 * 뼈대 이동·삭제 판정의 읽기 비교 표 (T-698) — 정규식 셸 읽기를 공유 렉서 읽기(`readShellArguments`)로 옮기기 전후를 고정한다.
 *
 * - `old`: 옮기기 전(`REMOVAL_COMMAND_RE`·`TOKEN_END`·뼈대 토큰 정규식) `classifySkeletonRemoval` 출력. 집은 `H`.
 *   입력의 `H/`·`"H"` 는 집 절대 경로로 바뀐다.
 * - `after`: 옮긴 뒤 값이 바뀐 칸만. 생략하면 그대로다.
 * - `fake`: 옛 읽기가 셸이 열지 않는 이름이나 하지 않는 이동을 뼈대로 읽은 칸(T-631 비교 표의 `fakeWords` 와 같은 부류) —
 *   값은 셸이 실제로 보는 쌍둥이 명령이다(`rm x"todo.md"` → `rm xtodo.md`), `why` 가 그 이유. 쌍둥이도 표의 행이다 —
 *   옛 판정도 쌍둥이는 막지 않았다.
 *   이 칸만 거부 → 허용으로 바뀔 수 있다. 그 밖의 거부는 모두 거부로 남는다(덜 막는 칸 0).
 */
import { describe, expect, it } from "vitest";
import { classifySkeletonRemoval, type SkeletonRemovalKind } from "../../../src/core/projects/workspace-rules.js";

type Verdict = SkeletonRemovalKind | null;
type Row = {
  readonly input: string;
  readonly old: Verdict;
  readonly after?: Verdict;
  readonly fake?: string;
  readonly why?: string;
};

const H = "/home/u/.sponge/projects/daily";
const expand = (input: string): string => input.replaceAll("H/", `${H}/`).replaceAll('"H"', `"${H}"`);

const ROWS: readonly Row[] = [
  { input: "mv memory/2026-10-01.md memory/archive/", old: "daily-log" },
  { input: "rm memory/2026-10-01.md", old: "daily-log" },
  { input: "rm -f memory/2026-10-01.md", old: "daily-log" },
  { input: "rm -rf memory", old: "daily-log" },
  { input: "rmdir memory/archive", old: "daily-log" },
  { input: "mv ./memory/2026-10-01.md /tmp/", old: "daily-log" },
  { input: "mv H/memory/x.md /tmp/", old: "daily-log" },
  { input: "mv ~/.sponge/projects/daily/memory/x.md /tmp/", old: "daily-log" },
  { input: "mv 초안.md memory/", old: "daily-log" },
  { input: "unlink memory.md", old: "reserved" },
  { input: "mv PROJECT.md a", old: "reserved" },
  { input: "mv STRUCTURE.md 구조.md", old: "reserved" },
  { input: "rm todo.md", old: "reserved" },
  { input: "rm memory.md", old: "reserved" },
  { input: "mv skills/foo skills/bar", old: "reserved" },
  { input: "rm -r skills/foo", old: "reserved" },
  { input: "ls && mv todo.md x", old: "reserved" },
  { input: "mv todo.md x ; echo done", old: "reserved" },
  { input: "cat list | xargs rm todo.md", old: "reserved" },
  { input: "/bin/mv todo.md /tmp", old: "reserved" },
  { input: "mv \"todo.md\" x", old: "reserved" },
  { input: "cd memory && mv 2026-10-01.md archive/", old: "daily-log" },
  { input: "F=memory/a.md; rm $F", old: "daily-log" },
  { input: "mv memory/logs/2026-10-17.md memory/archive/", old: "daily-log" },
  { input: "rm -rf memory/logs", old: "daily-log" },
  { input: "rm memory/summary/2026-10-17.md", old: "daily-log" },
  { input: "mv memory/summary/2026-10-17.md /tmp/", old: "daily-log" },
  { input: "cat memory/2026-10-01.md", old: null },
  { input: "ls memory/", old: null },
  { input: "ls -la", old: null },
  { input: "grep x memory.md", old: null },
  { input: "grep rm memory.md", old: null },
  { input: "head todo.md", old: null },
  { input: "wc -l PROJECT.md STRUCTURE.md", old: null },
  { input: "mv 주식/memory.md 주식/memory.old.md", old: null },
  { input: "rm 주식/todo.md", old: null },
  { input: "mv a.txt 주식/PROJECT.md.bak", old: null },
  { input: "mv 주식/a.md 주식/b.md", old: null },
  { input: "rm 주식/tmp.txt", old: null },
  { input: "rm -rf node_modules", old: null },
  { input: "rm todo.md.bak", old: null },
  { input: "mkdir -p 리서치 && mv 주식/초안.md 리서치/", old: null },
  { input: "echo x >> memory/2026-10-01.md", old: null },
  { input: "sed -i s/a/b/ todo.md", old: null },
  { input: "cp memory.md 주식/backup.md", old: null },
  { input: "echo '| 리서치/ | 조사 | |' >> STRUCTURE.md", old: null },
  { input: "echo \"mv memory/x\"", old: null, after: "daily-log" },
  { input: "git commit -m \"rm memory.md 정리\"", old: null, after: "reserved" },
  { input: "find 주식 -name '*.tmp' -exec rm {} +", old: null },
  { input: "python3 scripts/summarize.py memory/2026-10-01.md", old: null },
  { input: "rm /home/u/projects/foo/skills.txt", old: null },
  { input: "mv 2026-10-01.md archive/", old: null },
  { input: "rm mem*/a.md", old: null },
  { input: "git rm todo.md", old: null },
  { input: "find memory -name '*.md' -delete", old: null },
  { input: "mv /data/projects/daily/memory/a.md /tmp", old: "daily-log" },
  { input: "mv archive old", old: "reserved" },
  { input: "rm -rf archive", old: "reserved" },
  { input: "rmdir archive", old: "reserved" },
  { input: "mv ./archive/ x", old: "reserved" },
  { input: "mv archive/ old/", old: "reserved" },
  { input: "rm -r ./archive", old: "reserved" },
  { input: "rm -rf H/archive", old: "reserved" },
  { input: "mv H/archive H/old", old: "reserved" },
  { input: "cd . && rm -rf archive", old: "reserved" },
  { input: "mv archive/2026-10-19/a.txt docs/a.txt", old: null },
  { input: "rm notes/archive.md", old: null },
  { input: "mv my-archive x", old: null },
  { input: "rm -rf docs/archive", old: null },
  { input: "mv archive/2026-10-19/docs docs-restored", old: null },
  { input: "ls archive", old: null },
  { input: "cp -r archive backup", old: null },
  { input: "mv archive.zip docs/", old: null },
  { input: "mv old.txt archive/", old: null },
  { input: "rm -rf Archive", old: "reserved" },
  { input: "mv ARCHIVE x", old: "reserved" },
  { input: "rm archive/2026-10-19/a.txt", old: "archive-content" },
  { input: "rm ./archive/2026-10-19/a.txt", old: "archive-content" },
  { input: "rm H/archive/2026-10-19/a.txt", old: "archive-content" },
  { input: "rmdir archive/2026-10-19", old: "archive-content" },
  { input: "unlink archive/2026-10-19/a.txt", old: "archive-content" },
  { input: "rm /x/.sponge/projects/p/archive/2026-10-19/a.txt", old: "archive-content" },
  { input: "rm archive", old: "reserved" },
  { input: "rm archive/", old: "reserved" },
  { input: "rm ./archive", old: "reserved" },
  { input: "mv ./archive/2026-10-19/a.txt .", old: null },
  { input: "mv archive/2026-10-19/a.txt archive/2026-10-20/a.txt", old: null },
  { input: "cat archive/2026-10-19/a.txt", old: null },
  { input: "echo x >> archive/2026-10-19/a.txt", old: null },
  { input: "rm docs/archive/a.md", old: null },
  { input: "rm archive2/a.md", old: null },
  { input: "rm my-archive/a.md", old: null },
  { input: "rm archive.zip", old: null },
  { input: "rm memory/archive/2026-01-01.md", old: "daily-log" },
  { input: "mv memory/distill/2026-10-18-090507.md docs/", old: "daily-log" },
  { input: "mv memory/distill old", old: "daily-log" },
  { input: "cd archive && rm 2026-10-19/a.txt", old: "reserved" },
  { input: "cd archive/2026-10-19 && rm a.txt", old: "archive-content" },
  { input: "rm 2026-10-19/a.txt", old: null },
  { input: "mv archive/2026-10-19/a.txt docs/ && rm tmp.txt", old: "archive-content" },
  { input: "rm tmp.txt && ls archive/2026-10-19", old: "archive-content" },
  { input: "rm Archive/2026-10-19/a.txt", old: "archive-content" },
  { input: "\"rm\" todo.md", old: null, after: "reserved" },
  { input: "\\rm todo.md", old: null, after: "reserved" },
  { input: "'rm' memory.md", old: null, after: "reserved" },
  { input: "{ rm todo.md; }", old: null, after: "reserved" },
  { input: "(rm todo.md)", old: "reserved" },
  { input: "if true; then rm todo.md; fi", old: null, after: "reserved" },
  { input: "for f in a; do rm todo.md; done", old: null, after: "reserved" },
  { input: "xargs -0 rm todo.md", old: null, after: "reserved" },
  { input: "env rm todo.md", old: null, after: "reserved" },
  { input: "command rm todo.md", old: null, after: "reserved" },
  { input: "sudo rm todo.md", old: "reserved" },
  { input: "doas rm todo.md", old: "reserved" },
  // T-1584: the shared command reading skips the value of `sudo -u` (`shell-command-reading.ts`), so `rm` is found.
  { input: "sudo -u root rm todo.md", old: null, after: "reserved" },
  { input: "nohup rm todo.md", old: null, after: "reserved" },
  { input: "time rm todo.md", old: null, after: "reserved" },
  { input: "! rm todo.md", old: null, after: "reserved" },
  { input: "find . -exec rm todo.md \\;", old: "reserved" },
  { input: "find . -execdir rm todo.md \\;", old: null, after: "reserved" },
  { input: "find . -ok rm todo.md \\;", old: null, after: "reserved" },
  { input: "echo xargs rm todo.md", old: "reserved" },
  { input: "foo-xargs rm todo.md", old: "reserved" },
  { input: "rm;ls todo.md", old: null, after: "reserved" },
  { input: "rm", old: null },
  { input: "rm\ttodo.md", old: "reserved" },
  { input: "rm\nls todo.md", old: "reserved" },
  { input: "ls\nrm todo.md", old: "reserved" },
  { input: "ls; rm todo.md", old: "reserved" },
  { input: "ls|rm todo.md", old: "reserved" },
  { input: "ls&rm todo.md", old: "reserved" },
  { input: "ls&&rm todo.md", old: "reserved" },
  { input: "ls||rm todo.md", old: "reserved" },
  { input: "echo $(rm todo.md)", old: "reserved" },
  { input: "echo `rm todo.md`", old: null, after: "reserved" },
  { input: "echo \"$(rm todo.md)\"", old: "reserved" },
  { input: "x=$(rm todo.md)", old: "reserved" },
  { input: "echo \"a; rm memory.md\"", old: "reserved" },
  { input: "echo 'a; rm memory.md'", old: "reserved" },
  { input: "echo \"a;rm memory.md\"", old: "reserved" },
  { input: "bash -c \"rm memory.md\"", old: null, after: "reserved" },
  { input: "bash -c 'rm todo.md'", old: null, after: "reserved" },
  { input: "sh -c \"cd x; rm -rf todo.md\"", old: "reserved" },
  { input: "ssh host \"rm todo.md\"", old: null, after: "reserved" },
  { input: "find . -exec sh -c 'rm memory.md' \\;", old: null, after: "reserved" },
  { input: "cat <<EOF\nrm todo.md\nEOF", old: "reserved" },
  { input: "cat <<'EOF'\nrm todo.md\nEOF", old: "reserved" },
  { input: "rm x <<EOF\ntodo.md\nEOF", old: "reserved" },
  { input: "ls # ; rm todo.md", old: "reserved" },
  { input: "ls #; rm todo.md", old: "reserved" },
  { input: "rm x # todo.md", old: "reserved" },
  { input: "rm todo.md # c", old: "reserved" },
  { input: "rm 'todo.md'", old: "reserved" },
  { input: "rm \"memory/a b.md\"", old: "daily-log" },
  { input: "rm memory/a\\ b.md", old: "daily-log" },
  { input: "rm ./././todo.md", old: null, after: "reserved" },
  { input: "rm .\\todo.md", old: "reserved", after: null, fake: "rm .todo.md", why: "셸은 \\t 를 t 로 읽어 .todo.md 를 지운다" },
  { input: "rm ./memory", old: "daily-log" },
  { input: "rm x=todo.md", old: "reserved" },
  { input: "rm --x=todo.md", old: "reserved" },
  { input: "X=todo.md rm $X", old: null, after: "reserved" },
  { input: "rm a=(todo.md)", old: "reserved" },
  { input: "a=(rm todo.md)", old: "reserved" },
  { input: "rm \"H\"/memory.md", old: null, after: "reserved" },
  { input: "rm \"H/memory.md\"", old: "reserved" },
  { input: "rm X=H/memory.md", old: "reserved" },
  { input: "rm H/memory.md", old: "reserved" },
  { input: "rm $HOME/.sponge/projects/daily/memory.md", old: "reserved" },
  { input: "rm ~/.sponge/projects/daily/todo.md", old: "reserved" },
  { input: "rm \"$HOME/.sponge/projects/daily/todo.md\"", old: "reserved" },
  { input: "rm /x/projects/p/todo.md.bak", old: null },
  { input: "rm /x/myprojects/p/todo.md", old: null },
  { input: "rm /x/PROJECTS/P/TODO.MD", old: "reserved" },
  { input: "rm TODO.MD", old: "reserved" },
  { input: "rm Memory/a.md", old: "daily-log" },
  { input: "rm \"$(pwd)\"/todo.md", old: null },
  { input: "rm $(pwd)/todo.md", old: null },
  { input: "rm \"$(x)\"todo.md", old: "reserved" },
  { input: "rm $X/todo.md", old: null },
  { input: "rm ${D}todo.md", old: null },
  { input: "rm x\"todo.md\"", old: "reserved", after: null, fake: "rm xtodo.md", why: "따옴표는 낱말을 끊지 않는다 — xtodo.md" },
  { input: "rm todo.md\"x\"", old: "reserved", after: null, fake: "rm todo.mdx", why: "따옴표는 낱말을 끊지 않는다 — todo.mdx" },
  { input: "rm 'a'memory.md", old: "reserved", after: null, fake: "rm amemory.md", why: "따옴표는 낱말을 끊지 않는다 — amemory.md" },
  { input: "mv x\"todo.md\" y", old: "reserved", after: null, fake: "mv xtodo.md y", why: "따옴표는 낱말을 끊지 않는다 — xtodo.md" },
  { input: "rm memory.md')'", old: "reserved", after: null, fake: "rm memory.md\\)", why: "따옴표 안 ) 는 이름의 일부다 — memory.md)" },
  { input: "rm todo.md)", old: "reserved" },
  { input: "rm (todo.md", old: "reserved" },
  { input: "mv x archive\nls", old: "reserved", after: null, fake: "mv x archive", why: "줄바꿈 뒤 ls 는 다른 명령이다 — 보관 폴더로 넣기만 한다" },
  { input: "mv x archive # c", old: "reserved" },
  { input: "mv x archive && ls", old: null },
  { input: "mv x archive; mv archive y", old: null, after: "reserved" },
  { input: "mv x archive && mv archive y", old: null, after: "reserved" },
  { input: "mv archive 2>/dev/null", old: "reserved" },
  { input: "mv archive >/dev/null", old: "reserved" },
  { input: "mv old archive", old: null },
  { input: "echo \"mv archive old\"", old: null, after: "reserved" },
  { input: "bash -c \"mv archive old\"", old: null, after: "reserved" },
  { input: "rm -rf \"archive\"", old: "reserved" },
  { input: "rm -rf 'archive'/", old: "reserved" },
  { input: "rm -rf arch\"ive\"", old: null, after: "reserved" },
  { input: "rm archive\"/a.txt\"", old: "reserved", after: "archive-content" },
  { input: "rm \"archive/a.txt\"", old: "archive-content" },
  { input: "mv archive\"/x\" y", old: null },
  { input: "rm x; ls archive/a", old: "archive-content" },
  { input: "mv archive/a x; rm y", old: "archive-content" },
  { input: "ls archive/a | xargs rm", old: null, after: "archive-content" },
  { input: "rm $(ls archive/a)", old: "archive-content" },
  { input: "echo archive/a > l; rm l", old: "archive-content" },
  { input: "mv archive/2026/a.txt archive", old: null },
  { input: "mv a archive/", old: null },
  { input: "mv archive/ archive2", old: "reserved" },
  { input: "mv -t archive x", old: "reserved" },
  { input: "mv archive -t x", old: "reserved" },
  { input: "rm todo.md memory/a.md", old: "reserved" },
  { input: "rm memory/a.md todo.md", old: "daily-log" },
  { input: "mv memory/a archive/b", old: "daily-log" },
  { input: "rm archive/a memory.md", old: "reserved" },
  { input: "cat archive/a todo.md | rm x", old: "reserved" },
  // 가짜 칸의 쌍둥이 — 옛 소스로 낸 값(모두 허용).
  { input: "rm .todo.md", old: null },
  { input: "rm xtodo.md", old: null },
  { input: "rm todo.mdx", old: null },
  { input: "rm amemory.md", old: null },
  { input: "mv xtodo.md y", old: null },
  { input: "rm memory.md\\)", old: null },
  { input: "mv x archive", old: null },
];

const now = (row: Row): Verdict => (row.after === undefined ? row.old : row.after);
const verdict = (input: string): Verdict => classifySkeletonRemoval(expand(input), H);

/** D5 — the cells where the old reading took a name the shell never opens (or a move it never makes) for skeleton. */
const FAKE_CELLS = [
  "rm .\\todo.md",
  'rm x"todo.md"',
  'rm todo.md"x"',
  "rm 'a'memory.md",
  'mv x"todo.md" y',
  "rm memory.md')'",
  "mv x archive\nls",
];

describe("WM-03 뼈대 이동·삭제 판정 읽기 비교 표 (T-698)", () => {
  it.each(ROWS.map((row) => [row.input, row] as const))("%j — 지금 출력이 표와 같다", (_input, row) => {
    expect(verdict(row.input)).toBe(now(row));
  });

  it("T-698 넓어지기만 한다 — 옛 거부가 허용으로 바뀐 칸은 가짜 칸 7개뿐이다", () => {
    const opened = ROWS.filter((row) => row.old !== null && now(row) === null).map((row) => row.input);
    expect(opened).toEqual(FAKE_CELLS);
    expect(ROWS.filter((row) => row.fake !== undefined).map((row) => row.input)).toEqual(FAKE_CELLS);
  });

  it("T-698 가짜 칸마다 이유가 있고, 쌍둥이는 옛 판정에서도 허용이며 지금 판정이 가짜 칸과 같다", () => {
    for (const row of ROWS.filter((r) => r.fake !== undefined)) {
      expect(row.why, row.input).toBeTruthy();
      const twin = ROWS.find((r) => r.input === row.fake);
      expect(twin, row.fake).toBeDefined();
      expect(twin!.old, row.fake).toBeNull();
      expect(verdict(row.fake!), row.fake).toBe(now(row));
    }
  });

  it("T-698 바뀌었다고 표시하지 않은 거부 칸은 종류(daily-log·reserved·archive-content)가 그대로다", () => {
    for (const row of ROWS.filter((r) => r.old !== null && r.after === undefined)) {
      expect(verdict(row.input), row.input).toBe(row.old);
    }
  });

  it("같은 입력은 같은 출력", () => {
    for (const { input } of ROWS) expect(verdict(input)).toBe(verdict(input));
  });
});

describe("T-698 셸이 실제로 하는 일로 판정한다", () => {
  it.each([
    ['"rm" todo.md', "reserved"],
    ["'rm' todo.md", "reserved"],
    ["\\rm todo.md", "reserved"],
    ["{ rm todo.md; }", "reserved"],
    ["if x; then rm todo.md; fi", "reserved"],
    ["echo `rm todo.md`", "reserved"],
    ["echo $(rm todo.md)", "reserved"],
    ['bash -c "rm memory.md"', "reserved"],
    ['sh -c "cd x; rm -rf todo.md"', "reserved"],
    ["xargs -0 rm memory/2026-10-01.md", "daily-log"],
    ["sudo /bin/mv memory/2026-10-01.md archive/", "daily-log"],
    ["find . -execdir rm todo.md \\;", "reserved"],
  ])("T-698 WM-03 셸이 실제로 여는 뼈대 이동·삭제는 거부: %s", (command, kind) => {
    expect(verdict(command)).toBe(kind);
  });

  it("T-698 WM-03 셸이 열지 않는 이름은 뼈대가 아니다", () => {
    expect(verdict('rm x"todo.md"')).toBeNull();
    expect(verdict("rm xtodo.md")).toBeNull();
    expect(verdict('rm "todo.md"')).toBe("reserved");
    expect(verdict("rm ./todo.md")).toBe("reserved");
    expect(verdict("echo a >> todo.md")).toBeNull();
    expect(verdict("sed -i s/a/b/ memory/2026-10-01.md")).toBeNull();
  });

  it("T-698 WM-04 보관 폴더 자신은 옮기거나 지울 수 없고 보관에서 꺼내는 것은 막지 않는다", () => {
    expect(verdict("mv archive y")).toBe("reserved");
    expect(verdict("mv x archive && mv archive y")).toBe("reserved");
    expect(verdict("rm -rf archive")).toBe("reserved");
    expect(verdict("mv x archive")).toBeNull();
    expect(verdict("mv archive/2026-10-19/a.txt docs/a.txt")).toBeNull();
    expect(verdict("mv memory/archive/2026-10-01.md memory/")).toBe("daily-log");
  });
});
