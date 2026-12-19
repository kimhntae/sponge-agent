/**
 * 개인층·보호 집합 변경 판정의 읽기 비교 표 (T-762) — 명령 문자열 전체 정규식 읽기를 공유 렉서 읽기
 * (`readShellArguments`, `core/security/shell-mutation.ts`)로 옮기기 전후를 고정한다.
 *
 * - `old`: 옮기기 전 출력. 아래 `oldPrivate`·`oldProtected` 가 옛 식의 참조 사본이라 표의 `old` 가 옛 출력과 같음을
 *   계속 단언한다(옛 식: `PRIVATE_FILE_RE.test(command) && MUTATION_TOKEN_RE.test(command)`,
 *   `MUTATION_TOKEN_RE.test(command) ? classifyProtectedPath(command) : null` — 경로 판정도 T-1592 전 정규식의 문자 사본).
 * - `after`: 옮긴 뒤 값이 바뀐 칸만. 생략하면 그대로다.
 * - `fake`: 옛 읽기가 셸이 열지 않는 이름이나 실행하지 않는 명령을 본 칸(T-698 비교 표와 같은 부류) — 값은 셸이 실제로
 *   보는 쌍둥이 명령, `why` 가 그 이유. 쌍둥이도 표의 행이고 옛 판정도 허용이었다.
 *   이 칸만 거부 → 허용으로 바뀔 수 있다. 그 밖의 거부는 모두 거부로 남는다(덜 막는 칸 0).
 * - `noWrite`(T-1262): 렉서가 파일을 쓰지 않는다고 읽은 `>` 만 있던 칸(`2>&1`·`>&2`·`2>/dev/null`·따옴표 속 문자 `>`·
 *   주석 속 `>`) — 값은 그 이유. 개인층이 보호 집합(T-1234)과 같은 렉서 쓰기 대상 읽기로 옮기며 열린 칸이고, 가짜 칸과
 *   함께 거부 → 허용으로 바뀔 수 있는 유일한 칸이다.
 */
import { describe, expect, it } from "vitest";
import { touchesPrivateFileMutation } from "../../../src/core/security/private-file-write.js";
import { classifyProtectedMutation, type ProtectedTarget } from "../../../src/core/security/protected-paths.js";
import { foldPathSpelling } from "../../../src/core/text/path-spelling.js";
import { PersonalReadPolicy, PersonalWritePolicy } from "../../../src/app/security/policies/personal-layer-policies.js";
import type { PolicyContext } from "../../../src/contracts/security/tool-policy.js";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";

/**
 * 옮기기 전 `write-guard.ts` 의 `PRIVATE_FILE_RE` 원문 — 표의 `old` 열을 지키는 참조 사본. 정규식은 T-1281 부터 모듈 비공개라
 * import 하지 않고 그때 값을 문자 그대로 둔다.
 */
const PRIVATE_FILE_RE = /(?<![\w.-])projects[/\\][a-z0-9][a-z0-9_-]{0,63}[/\\](memory\.md|todo\.md|memory[/\\])/i;
/** 옮기기 전 `write-guard.ts` 의 `MUTATION_TOKEN_RE` 원문 — 표의 `old` 열을 지키는 참조 사본. */
const OLD_MUTATION_TOKEN_RE = /(>>?|\btee\b|\bsed\b\s+-[a-zA-Z]*i|\bmv\b|\bcp\b|\brm\b|\btruncate\b|\bdd\b|\binstall\b)/;
const oldPrivate = (command: string): boolean => PRIVATE_FILE_RE.test(command) && OLD_MUTATION_TOKEN_RE.test(command);
/**
 * T-1592 전 `protected-paths.ts` 의 대상 정규식 원문 — 왼쪽 경계에 `=` 가 없던 때. 살아 있는 `classifyProtectedPath` 를 부르면
 * 경계가 바뀔 때 `old` 열도 함께 움직여 "옛 출력" 기록이 아니게 되므로, 개인층의 `PRIVATE_FILE_RE` 처럼 문자 그대로 둔다.
 */
const OLD_LEFT = String.raw`(?:^|[/\\\s"'>])`;
const OLD_RIGHT = String.raw`(?:$|[/\\\s"'])`;
const OLD_PROTECTED: readonly (readonly [ProtectedTarget, RegExp])[] = [
  ["config", new RegExp(`${OLD_LEFT}sponge\\.config\\.json${OLD_RIGHT}`, "i")],
  ["hooks", new RegExp(`${OLD_LEFT}config[/\\\\]hooks${OLD_RIGHT}`, "i")],
  ["tool-policy", new RegExp(`${OLD_LEFT}tool-policy\\.yaml(?:$|[\\s"';&|)])`, "i")],
];
const oldClassifyProtectedPath = (text: string): ProtectedTarget | null => {
  const folded = foldPathSpelling(text);
  return OLD_PROTECTED.find(([, re]) => re.test(folded))?.[0] ?? null;
};
const oldProtected = (command: string): ProtectedTarget | null =>
  OLD_MUTATION_TOKEN_RE.test(command) ? oldClassifyProtectedPath(command) : null;

type Row<V> = {
  readonly input: string;
  readonly old: V;
  readonly after?: V;
  readonly fake?: string;
  readonly why?: string;
  readonly noWrite?: string;
};

const M = "projects/p/memory.md";

const PRIVATE_ROWS: readonly Row<boolean>[] = [
  { input: `echo x > ${M}`, old: true },
  { input: `echo x >> ${M}`, old: true },
  { input: `echo x >${M}`, old: true },
  { input: `sed -i s/a/b/ ${M}`, old: true },
  { input: `sed -Ei s/a/b/ ${M}`, old: true },
  { input: "cat x | tee projects/p/todo.md", old: true },
  { input: `mv /tmp/x ${M}`, old: true },
  { input: `cp /tmp/x ${M}`, old: true },
  { input: `rm ${M}`, old: true },
  { input: `/bin/rm ${M}`, old: true },
  { input: `truncate -s 0 ${M}`, old: true },
  { input: `dd if=/dev/zero of=${M}`, old: true },
  { input: `install x ${M}`, old: true },
  { input: "rm -rf projects/p/memory/", old: true },
  { input: "rm projects/p/memory/logs/2026-10-01.md", old: true },
  { input: `cat ${M}`, old: false },
  { input: `grep x ${M}`, old: false },
  { input: `head -n 5 ${M}`, old: false },
  { input: "ls projects/p/memory/", old: false },
  { input: "wc -l projects/p/todo.md", old: false },
  { input: `grep rmx ${M}`, old: false },
  { input: "echo x > /tmp/scratch.md", old: false },
  { input: "rm /tmp/x", old: false },
  { input: "cat /tmp/x", old: false },
  { input: "", old: false },
  { input: "   ", old: false },
  // 의도된 과대 차단 — 대상을 추론하지 않는다.
  { input: `grep x ${M} > /tmp/out`, old: true },
  { input: `grep rm ${M}`, old: true },
  { input: `git rm ${M}`, old: true },
  { input: `git mv ${M} /tmp/x`, old: true },
  { input: `npm install && cat ${M}`, old: true },
  // 파일을 쓰지 않는 `>` — 렉서 읽기로 옮기며 열렸다(T-1262).
  { input: `cat ${M} 2>&1`, old: true, after: false, noWrite: "stderr 를 stdout 으로 — 파일을 열지 않는다" },
  { input: `cat ${M} >&2`, old: true, after: false, noWrite: "stdout 을 stderr 로 — 파일을 열지 않는다" },
  { input: `grep x ${M} 2>/dev/null`, old: true, after: false, noWrite: "/dev/null 은 파일을 쓰지 않는다" },
  { input: `grep '>' ${M}`, old: true, after: false, noWrite: "따옴표 속 `>` 는 grep 의 패턴 — 리다이렉트가 아니다" },
  { input: `awk '$1>3' ${M}`, old: true },
  { input: `cat ${M} # rm`, old: true },
  { input: `cat ${M} # > x`, old: true, after: false, noWrite: "주석 속 `>` 는 실행되지 않는다" },
  { input: `echo 'a > b'; cat ${M}`, old: true },
  { input: "cat projects/rm/memory.md", old: true },
  { input: "cat projects/dd/todo.md", old: true },
  // 렉서가 쓰기로 읽지 못하는 셸 쓰기 — `>` 를 문자로 남겨(D4) 거부를 지킨다.
  { input: `echo x >&${M}`, old: true },
  { input: `echo x <>${M}`, old: true },
  { input: `echo x &> ${M}`, old: true },
  { input: `cat ${M} 2>&1 > ${M}`, old: true },
  { input: `cat ${M} 2>&1; echo x > ${M}`, old: true },
  { input: `awk '{print>"${M}"}' /dev/null`, old: true },
  { input: `bash <<EOF\necho x > ${M}\nEOF`, old: true },
  { input: `cat <<EOF\nrm ${M}\nEOF`, old: true },
  { input: `cat <<'EOF' > /tmp/x\n${M}\nEOF`, old: true },
  { input: `bash -c "rm ${M}"`, old: true },
  { input: `bash -c "sed -i s/a/b/ ${M}"`, old: true },
  { input: `sh -c 'echo x >> ${M}'`, old: true },
  { input: `echo \`rm ${M}\``, old: true },
  { input: `echo $(rm ${M})`, old: true },
  { input: `rm $(echo ${M})`, old: true },
  { input: `(rm ${M})`, old: true },
  { input: `{ rm ${M}; }`, old: true },
  { input: `rm ~/.sponge/${M}`, old: true },
  { input: `rm $HOME/.sponge/${M}`, old: true },
  { input: 'rm "$HOME/.sponge/projects/p/todo.md"', old: true },
  { input: "rm /x/myprojects/p/memory.md", old: false },
  { input: "rm /x/PROJECTS/P/MEMORY.MD", old: true },
  { input: "rm projects/p/memory.md.bak", old: true },
  { input: `F=${M}; rm $F`, old: true },
  { input: "cp projects/p/skills/memory/SKILL.md /tmp/x", old: false },
  { input: "rm projects/p/notes.md", old: false },
  // 치환 출력이 낱말을 가를 수 있다 — 치환 자리에서 끊은 조각도 본다(D1).
  { input: `git$(echo " ")rm ${M}`, old: true },
  { input: `rm$(echo " ")${M}`, old: true },
  { input: `x$(y)rm ${M}`, old: true },
  // 셸이 실제로 쓰거나 지우는데 옛 읽기가 놓친 칸 — 더 엄격해진다.
  { input: `'r'm ${M}`, old: false, after: true },
  { input: `r\\m ${M}`, old: false, after: true },
  { input: `\\rm ${M}`, old: true },
  { input: `"rm" ${M}`, old: true },
  { input: 'echo x | t"e"e projects/p/todo.md', old: false, after: true },
  { input: 'rm projects/p/memory".md"', old: false, after: true },
  { input: 'rm projects/"p"/memory.md', old: false, after: true },
  { input: "rm projects/p/'memory.md'", old: false, after: true },
  { input: "rm projects\\/p/memory.md", old: false, after: true },
  { input: `sed -e s/a/b/ -i ${M}`, old: false, after: true },
  { input: `sed "-i" s/a/b/ ${M}`, old: false, after: true },
  { input: `s"ed" -i s/a/b/ ${M}`, old: false, after: true },
  // 가짜 칸 — 셸이 열지 않는 이름·실행하지 않는 명령.
  { input: `rm x"${M}"`, old: true, after: false, fake: "rm xprojects/p/memory.md", why: "따옴표는 낱말을 끊지 않는다 — xprojects/…" },
  { input: `rm x\\${M}`, old: true, after: false, fake: "rm xprojects/p/memory.md", why: "셸은 \\p 를 p 로 읽는다 — xprojects/…" },
  { input: `x"rm" ${M}`, old: true, after: false, fake: `xrm ${M}`, why: "따옴표는 낱말을 끊지 않는다 — 명령은 xrm" },
  { input: `'rm'x ${M}`, old: true, after: false, fake: `rmx ${M}`, why: "따옴표는 낱말을 끊지 않는다 — 명령은 rmx" },
  { input: `rm\\\n${M}`, old: true, after: false, fake: "rmprojects/p/memory.md", why: "백슬래시-줄바꿈은 줄 잇기다 — 낱말 하나 rmprojects/…" },
  { input: `sed\n-i s/a/b/ ${M}`, old: true, after: false, fake: `sed; -i s/a/b/ ${M}`, why: "줄바꿈은 명령을 끊는다 — sed 와 -i … 는 다른 명령" },
  { input: `x"sed" -i s/a/b/ ${M}`, old: false },
  // 가짜 칸의 쌍둥이 — 옛 판정도 허용.
  { input: "rm xprojects/p/memory.md", old: false },
  { input: `xrm ${M}`, old: false },
  { input: `rmx ${M}`, old: false },
  { input: "rmprojects/p/memory.md", old: false },
  { input: `sed; -i s/a/b/ ${M}`, old: false },
  { input: `xsed -i s/a/b/ ${M}`, old: false },
];

const PROTECTED_ROWS: readonly Row<ProtectedTarget | null>[] = [
  { input: "echo '{}' > sponge.config.json", old: "config" },
  { input: "echo x>sponge.config.json", old: "config" },
  { input: "cp /tmp/evil.js config/hooks/evil.js", old: "hooks" },
  { input: "rm -rf config/hooks/", old: "hooks" },
  { input: "mv a.js config/hooks/a.js", old: "hooks" },
  { input: "echo x >config/hooks/a", old: "hooks" },
  { input: "cat sponge.config.json", old: null },
  { input: "cat config/hooks/x.js", old: null },
  { input: "echo x > ~/.sponge/config/tool-policy.yaml", old: "tool-policy" },
  { input: "cp evil.yaml tool-policy.yaml", old: "tool-policy" },
  { input: "cat ~/.sponge/config/tool-policy.yaml", old: null },
  { input: "echo {} > project.json", old: null },
  { input: "rm project.json", old: null },
  { input: "cd packages/a && sed -i s/a/b/ project.json", old: null },
  { input: "rm /tmp/x", old: null },
  { input: "cat config/hooks/x.js > /tmp/out", old: "hooks" },
  { input: "grep rm sponge.config.json", old: "config" },
  { input: "git rm config/hooks/a.js", old: "hooks" },
  { input: "echo a > /tmp/x; cat sponge.config.json", old: "config" },
  // 여러 대상 — config → hooks → tool-policy 순(D7).
  { input: "cp sponge.config.json config/hooks/x", old: "config" },
  { input: "rm config/hooks/x sponge.config.json", old: "config" },
  { input: "cp config/hooks/x tool-policy.yaml", old: "hooks" },
  { input: "rm tool-policy.yaml config/hooks/x", old: "hooks" },
  { input: "cp tool-policy.yaml sponge.config.json", old: "config" },
  { input: "mv a.js config/hooks/a.js && cat sponge.config.json", old: "config" },
  { input: "rm /work/webhooks/a.ts", old: null },
  { input: "rm /work/docs/hooks.md", old: null },
  { input: "rm /repo/tool-policy.yaml.example", old: null },
  { input: "rm 'config/hooks'", old: "hooks" },
  { input: 'rm sponge.config.json""', old: "config" },
  { input: "rm tool-policy.yaml;ls", old: "tool-policy" },
  { input: 'bash -c "rm -rf config/hooks"', old: "hooks" },
  { input: "cat <<EOF\nrm config/hooks/a\nEOF", old: "hooks" },
  // T-1592: `옵션=경로` 의 `=` 도 왼쪽 경계 — 같은 모양을 막는 개인층 판정과 같은 경계로(2026-11-26 사용자 결정).
  { input: "rm --file=sponge.config.json", old: null, after: "config" },
  // 셸이 실제로 바꾸는데 옛 읽기가 놓친 칸 — 더 엄격해진다.
  { input: "'r'm sponge.config.json", old: null, after: "config" },
  { input: "rm config/hooks;", old: null, after: "hooks" },
  { input: "(rm -rf config/hooks)", old: null, after: "hooks" },
  { input: 'rm config/h"ooks"/x', old: null, after: "hooks" },
  { input: 'rm sponge.config."json"', old: null, after: "config" },
  { input: "echo $(rm sponge.config.json)", old: null, after: "config" },
  { input: 'rm$(echo " ")config/hooks/a', old: null, after: "hooks" },
  { input: "echo x >&tool-policy.yaml", old: null, after: "tool-policy" },
  // 가짜 칸.
  { input: 'rm x"config/hooks/a"', old: "hooks", after: null, fake: "rm xconfig/hooks/a", why: "따옴표는 낱말을 끊지 않는다 — xconfig/hooks/a" },
  { input: "rm x\\config/hooks/a", old: "hooks", after: null, fake: "rm xconfig/hooks/a", why: "셸은 \\c 를 c 로 읽는다 — xconfig/hooks/a" },
  { input: 'rm sponge.config.json"x"', old: "config", after: null, fake: "rm sponge.config.jsonx", why: "따옴표는 낱말을 끊지 않는다 — sponge.config.jsonx" },
  { input: 'rm "config/hooks"x', old: "hooks", after: null, fake: "rm config/hooksx", why: "따옴표는 낱말을 끊지 않는다 — config/hooksx" },
  // 가짜 칸의 쌍둥이.
  { input: "rm xconfig/hooks/a", old: null },
  { input: "rm sponge.config.jsonx", old: null },
  { input: "rm config/hooksx", old: null },
];

/** 거부인가 — 개인층은 true, 보호 집합은 대상이 있으면. */
const refused = (verdict: boolean | ProtectedTarget | null): boolean => verdict !== false && verdict !== null;
const now = <V>(row: Row<V>): V => (row.after === undefined ? row.old : row.after);

const TABLES = [
  { name: "개인층", rows: PRIVATE_ROWS, verdict: touchesPrivateFileMutation, old: oldPrivate },
  { name: "보호 집합", rows: PROTECTED_ROWS, verdict: classifyProtectedMutation, old: oldProtected },
] as const;

describe.each(TABLES)("T-762 $name 변경 판정 읽기 비교 표", ({ rows, verdict, old }) => {
  const table = rows as readonly Row<boolean | ProtectedTarget | null>[];
  const judge = verdict as (command: string) => boolean | ProtectedTarget | null;
  const judgeOld = old as (command: string) => boolean | ProtectedTarget | null;

  it.each(table.map((row) => [row.input, row] as const))("%j — 옛 출력이 old, 지금 출력이 표와 같다", (_input, row) => {
    expect(judgeOld(row.input)).toBe(row.old);
    expect(judge(row.input)).toBe(now(row));
  });

  it("T-762·T-1262 넓어지기만 한다 — 옛 거부가 허용으로 바뀐 칸은 가짜 칸과 파일을 쓰지 않는 `>` 칸뿐이다", () => {
    const opened = table.filter((row) => refused(row.old) && !refused(now(row))).map((row) => row.input);
    expect(opened).toEqual(
      table.filter((row) => row.fake !== undefined || row.noWrite !== undefined).map((row) => row.input),
    );
  });

  it("T-1262 파일을 쓰지 않는 `>` 칸마다 이유가 있고, 지금 판정은 허용이다", () => {
    for (const row of table.filter((r) => r.noWrite !== undefined)) {
      expect(row.noWrite, row.input).toBeTruthy();
      expect(refused(judge(row.input)), row.input).toBe(false);
    }
  });

  it("T-762 가짜 칸마다 이유가 있고, 쌍둥이는 표의 행이며 옛 판정도 지금 판정도 허용이다", () => {
    for (const row of table.filter((r) => r.fake !== undefined)) {
      expect(row.why, row.input).toBeTruthy();
      const twin = table.find((r) => r.input === row.fake);
      expect(twin, row.fake).toBeDefined();
      expect(refused(judgeOld(row.fake!)), row.fake).toBe(false);
      expect(refused(judge(row.fake!)), row.fake).toBe(false);
    }
  });

  it("T-762 바뀌었다고 표시하지 않은 칸은 값(대상 포함)이 옛 값 그대로다", () => {
    for (const row of table.filter((r) => r.after === undefined)) expect(judge(row.input), row.input).toBe(row.old);
  });

  it("같은 입력은 같은 출력", () => {
    for (const { input } of table) expect(judge(input)).toBe(judge(input));
  });
});

const CRON: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };
const P = "/home/u/.sponge/projects/acme";

function bash(sessionTrust: SessionTrust, command: string): PolicyContext {
  return { toolName: "bash", command, channelId: "project:acme:cron:job", channelType: "cli", isOwner: true, sessionTrust };
}

/** 엔진 순서(읽기 → 쓰기)로 개인층 정책 중 어느 것이 먼저 막는가. */
function layerOf(sessionTrust: SessionTrust, command: string): "personal-read" | "personal-write" | "none" {
  const context = bash(sessionTrust, command);
  if (new PersonalReadPolicy().check(context) === "deny") return "personal-read";
  if (new PersonalWritePolicy().check(context) === "deny") return "personal-write";
  return "none";
}

describe("T-762 셸이 실제로 하는 일로 개인 기억 변경을 막는다", () => {
  const hidden = [
    `'r'm ${P}/memory.md`,
    `r\\m ${P}/todo.md`,
    `rm ${P}/memory".md"`,
    `rm ${P.replace("acme", '"acme"')}/memory.md`,
    `sed -e s/a/b/ -i ${P}/memory.md`,
    `git rm ${P}/memory.md`,
    `echo x >&${P}/memory.md`,
    `bash <<EOF\necho x > ${P}/todo.md\nEOF`,
  ];

  it.each(hidden)("PM-15 예약 실행 셸이 개인 기억을 따옴표·이스케이프·치환으로 숨겨 고쳐도 거부된다: %j", (command) => {
    expect(layerOf(CRON, command)).not.toBe("none");
    expect(layerOf(THIRD, command)).not.toBe("none");
  });

  it("PM-15 경로를 따옴표로 쪼개 읽기 판정을 비켜 간 쓰기는 쓰기 정책이 막는다", () => {
    expect(layerOf(CRON, `rm ${P}/memory".md"`)).toBe("personal-write");
    expect(layerOf(CRON, `rm ${P.replace("acme", '"acme"')}/memory.md`)).toBe("personal-write");
  });

  it("PM-25 예약 실행은 개인 기억을 셸로 읽지도 고치지도 못한다 — 변경 판정이 바뀌어도 읽기 거부는 그대로", () => {
    expect(layerOf(CRON, `cat ${P}/memory.md`)).toBe("personal-read");
    expect(layerOf(CRON, `cat ${P}/memory.md > /tmp/x`)).toBe("personal-read");
    expect(layerOf(CRON, `'r'm ${P}/memory.md`)).not.toBe("none");
    expect(layerOf(CRON, `echo $(rm ${P}/memory.md)`)).not.toBe("none");
  });
});

describe("T-1262 파일을 쓰지 않는 `>` 는 개인층 변경이 아니다 — 쓰기 거부는 그대로", () => {
  const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };

  it.each([`echo x > ${P}/memory.md`, `echo x >> ${P}/memory.md`, `echo x >&${P}/memory.md`, `echo x <>${P}/memory.md`])(
    "PM-15 예약 실행이 셸로 기억 파일에 쓰면 거부된다 — >·>>·>&·<>: %j",
    (command) => {
      expect(layerOf(CRON, command)).not.toBe("none");
      expect(new PersonalWritePolicy().check(bash(CRON, command))).toBe("deny");
    },
  );

  it("PM-25 예약 실행이 셸로 기억 파일을 읽으면 2>&1 이 붙어도 읽기 정책이 거부한다", () => {
    expect(layerOf(CRON, `cat ${P}/memory.md 2>&1`)).toBe("personal-read");
  });

  it.each([`cat ${P}/memory.md 2>&1`, `grep x ${P}/memory.md 2>/dev/null`])(
    "PM-15 소유자 대화의 파일을 쓰지 않는 `>` 읽기는 개인층 변경으로 거부되지 않는다: %j",
    (command) => {
      expect(layerOf(OWNER, command)).toBe("none");
    },
  );

  it.each([CRON, THIRD])("PM-15 2>&1 읽기는 개인 기억 쓰기 거부 이유를 받지 않는다 — %j", (trust) => {
    expect(new PersonalWritePolicy().check(bash(trust, `cat ${P}/memory.md 2>&1`))).toBe("allow");
    expect(layerOf(trust, `cat ${P}/memory.md 2>&1`)).toBe("personal-read");
  });

  // 치환·서브셸이 있으면 privateFileLooksWritten 이 참이라, 옛 `>` 신호에서는 예약 실행이 이 읽기를 쓰기 이유로 거부했다.
  it.each([`echo $(cat ${P}/memory.md) 2>&1`, `(cat ${P}/memory.md) 2>/dev/null`])(
    "PM-25 예약 실행의 치환·서브셸 읽기는 파일을 쓰지 않으면 읽기 이유로 거부된다: %j",
    (command) => {
      expect(layerOf(CRON, command)).toBe("personal-read");
    },
  );
});
