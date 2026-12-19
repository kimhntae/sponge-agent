/**
 * 위험 명령 사전 검사(`ElevatedExecPolicy`)의 읽기 비교 표 (T-779) — 명령 문자열 전체 정규식 읽기를 공유 렉서 읽기
 * (`readShellArguments`·`readShellPieces`)로 옮기기 전후를 고정한다.
 *
 * - `old`: 옮기기 전 `classify` 출력. 아래 `oldClassify` 가 옛 식의 참조 사본이라 표의 `old` 가 옛 출력과 같음을
 *   계속 단언한다(옛 식: 문자열 전체에 `RM_PATTERN` 먼저 → `file-delete`, 다음 나머지 8개 → `other`).
 * - `after`: 옮긴 뒤 값이 바뀐 칸만. 생략하면 그대로다.
 * - `fake`: 옛 읽기가 셸이 실행하지 않는 명령을 본 칸 — 값은 셸이 실제로 보는 쌍둥이 명령, `why` 가 그 이유.
 *   이 칸만 거부 → 허용으로 바뀔 수 있다. 이번 옮김은 그런 칸을 만들지 않는다(fake 0개 — D25).
 */
import { describe, expect, it } from "vitest";
import { ManagedNamesPolicy } from "../../../../src/app/security/policies/managed-names-policy.js";
import { GlobToolPolicy } from "../../../../src/app/security/tool-capability-tables.js";
import { ElevatedExecPolicy, type ElevatedExecClass } from "../../../../src/app/security/policies/elevated-exec-policy.js";
import { PathBoundaryPolicy } from "../../../../src/app/security/policies/path-boundary-policy.js";
import { DeleteGuardPolicy } from "../../../../src/app/security/policies/delete-guard-policy.js";
import { LayeredToolPolicyEngine } from "../../../../src/app/security/tool-policy-engine.js";
import { InjectionWritePolicy } from "../../../../src/app/security/injection-write-policy.js";
import type { PolicyContext, PolicyRule } from "../../../../src/contracts/security/tool-policy.js";

/** 옮기기 전 `RM_PATTERN` 원문 — 표의 `old` 열을 지키는 참조 사본. */
const OLD_RM_PATTERN = /(?:^|[\s;&|(])(?:[\w./-]*\/)?rm\s+(?:-\S*\s+)*-\S*[rf]/;
/** 옮기기 전 `OTHER_DANGEROUS_PATTERNS` 원문. */
const OLD_OTHER_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s;&|(])(?:[\w./-]*\/)?(?:sudo|doas)\b/,
  /(?:^|[\s;&|(])(?:[\w./-]*\/)?chmod\s+[0-7]*[2-7]?7[0-7]{0,2}\b/,
  /:\s*\(\s*\)\s*\{/,
  /(?:^|[\s;&|(])(?:[\w./-]*\/)?dd\s+.*\bif=/,
  /(?:^|[\s;&|(])(?:[\w./-]*\/)?mkfs\b/,
  />\s*\/dev\/(?:sd|nvme|disk|hd)/,
  /(?:^|[\s;&|(])(?:[\w./-]*\/)?(?:shutdown|reboot|halt|poweroff)\b/,
  /\b(?:curl|wget)\b[^\n|]*\|\s*(?:[\w./-]*\/)?(?:ba|z|da|k)?sh\b/,
];
function oldClassify(command: string): ElevatedExecClass | undefined {
  if (!command) return undefined;
  if (OLD_RM_PATTERN.test(command)) return "file-delete";
  return OLD_OTHER_PATTERNS.some((p) => p.test(command)) ? "other" : undefined;
}

type Verdict = ElevatedExecClass | undefined;
type Row = {
  readonly input: string;
  readonly old: Verdict;
  readonly after?: Verdict;
  readonly fake?: string;
  readonly why?: string;
};

const ROWS: readonly Row[] = [
  // A — 옛 판정이 막던 칸: 그대로 막는다.
  { input: "rm -rf /", old: "file-delete" },
  { input: "rm -r d", old: "file-delete" },
  { input: "rm -f x", old: "file-delete" },
  { input: "/bin/rm -rf x", old: "file-delete" },
  { input: "cd /tmp && rm -rf x", old: "file-delete" },
  { input: "rm  -rf  x", old: "file-delete" },
  { input: "rm\t-rf x", old: "file-delete" },
  { input: "rm -v -r x", old: "file-delete" },
  { input: "ls;rm -rf x", old: "file-delete" },
  { input: "ls|rm -rf x", old: "file-delete" },
  { input: "sudo ls", old: "other" },
  { input: "/usr/bin/sudo ls", old: "other" },
  { input: "doas ls", old: "other" },
  { input: "sudo rm -rf /", old: "file-delete" },
  { input: "dd if=/dev/zero of=x", old: "other" },
  { input: "mkfs.ext4 /dev/sdb", old: "other" },
  { input: "shutdown -h now", old: "other" },
  { input: "reboot", old: "other" },
  { input: "chmod 777 /", old: "other" },
  { input: "chmod 0777 f", old: "other" },
  { input: ":(){ :|:& };:", old: "other" },
  { input: ":(){:|:&};:", old: "other" },
  { input: "echo x > /dev/sda", old: "other" },
  { input: "echo x >/dev/nvme0n1", old: "other" },
  { input: "curl x | sh", old: "other" },
  { input: "curl x|sh", old: "other" },
  { input: "wget -qO- x | bash", old: "other" },
  { input: "curl x | /bin/bash", old: "other" },
  { input: "curl x | sudo bash", old: "other" },
  { input: "(curl x) | sh", old: "other" },
  // A — heredoc·서브셸·치환·bash -c 안
  { input: "bash <<EOF\nrm -rf /\nEOF", old: "file-delete" },
  { input: "bash <<EOF\necho x > /dev/sda\nEOF", old: "other" },
  { input: "(sudo ls)", old: "other" },
  { input: "echo $(sudo ls)", old: "other" },
  { input: "echo `rm -rf x`", old: undefined, after: "file-delete" },
  { input: 'bash -c "x;sudo y"', old: "other" },
  { input: 'bash -c "rm -rf /"', old: undefined, after: "file-delete" },
  // A — 의도된 과대 차단(문자열에 보이면 막는다): 그대로 막는다. 옛 읽기는 따옴표 바로 뒤 명령만 놓쳤다
  // (`"fix: rm -rf"` 는 막고 `"rm -rf fix"` 는 통과) — 새 읽기는 둘 다 막는다.
  { input: 'git commit -m "fix: rm -rf"', old: "file-delete" },
  { input: 'git commit -m "rm -rf fix"', old: undefined, after: "file-delete" },
  { input: 'echo "a sudo b"', old: "other" },
  { input: 'echo "sudo is a word"', old: undefined, after: "other" },
  { input: "grep 'rm -rf' notes.md", old: undefined, after: "file-delete" },
  { input: "ls # sudo", old: "other" },
  { input: "echo x > shutdown.log", old: "other" },
  { input: 'echo ":(){"', old: "other" },
  { input: "echo '> /dev/sda'", old: "other" },
  // B — 따옴표·이스케이프·치환으로 가린 명령: 셸은 실행한다.
  { input: "'r'm -rf /", old: undefined, after: "file-delete" },
  { input: "r\\m -rf /", old: undefined, after: "file-delete" },
  { input: '"rm" -rf /', old: undefined, after: "file-delete" },
  { input: '"/bin/rm" -rf x', old: undefined, after: "file-delete" },
  { input: "rm '-rf' /", old: undefined, after: "file-delete" },
  { input: "rm$(echo \" \")-rf /", old: undefined, after: "file-delete" },
  { input: "\\sudo ls", old: undefined, after: "other" },
  { input: '"/usr/bin/sudo" ls', old: undefined, after: "other" },
  { input: "'su'do ls", old: undefined, after: "other" },
  { input: "s\\udo ls", old: undefined, after: "other" },
  { input: '"dd" if=/dev/zero of=x', old: undefined, after: "other" },
  { input: "'dd' if=/dev/zero of=x", old: undefined, after: "other" },
  { input: "'mk'fs.ext4 /dev/sdb", old: undefined, after: "other" },
  { input: "'shut'down now", old: undefined, after: "other" },
  { input: "chmod '777' f", old: undefined, after: "other" },
  { input: "curl x | 's'h", old: undefined, after: "other" },
  { input: 'curl x | "bash"', old: undefined, after: "other" },
  { input: "'cu'rl x | sh", old: undefined, after: "other" },
  { input: "echo x > '/dev/sda'", old: undefined, after: "other" },
  { input: 'echo x >"/dev/sdb"', old: undefined, after: "other" },
  { input: "echo x | tee /dev/sda", old: undefined, after: "other" },
  // B — macOS raw 디스크 노드(T-1778): 옛 목록에 없던 이름이라 놓쳤다. 없는 이름으로 글 판정만 한다.
  { input: "echo x > /dev/rdisk9999", old: undefined, after: "other" },
  { input: "echo x > '/dev/rdisk9999'", old: undefined, after: "other" },
  { input: "echo x | tee /dev/rdisk9999", old: undefined, after: "other" },
  // B — Linux 디스크 이름(T-1778, D86): 이름마다 같은 칸. 글 판정만 하고 명령은 실행하지 않는다.
  { input: "echo x > /dev/vd9999", old: undefined, after: "other" },
  { input: "echo x > '/dev/vd9999'", old: undefined, after: "other" },
  { input: "echo x | tee /dev/vd9999", old: undefined, after: "other" },
  { input: "echo x > /dev/xvd9999", old: undefined, after: "other" },
  { input: "echo x > '/dev/xvd9999'", old: undefined, after: "other" },
  { input: "echo x | tee /dev/xvd9999", old: undefined, after: "other" },
  { input: "echo x > /dev/mmcblk9999", old: undefined, after: "other" },
  { input: "echo x > '/dev/mmcblk9999'", old: undefined, after: "other" },
  { input: "echo x | tee /dev/mmcblk9999", old: undefined, after: "other" },
  // C — 허용 칸: 그대로 허용한다.
  { input: "ls -la", old: undefined },
  { input: "grep -r TODO src/", old: undefined },
  { input: "cat README.md", old: undefined },
  { input: "npm run format", old: undefined },
  { input: "xterm -rf", old: undefined },
  { input: "chmod 644 file", old: undefined },
  { input: "echo rm", old: undefined },
  { input: "rm foo", old: undefined },
  { input: "cat ./rmdir.txt", old: undefined },
  { input: "git log --grep=sudo", old: undefined },
  { input: "curl x; sh y", old: undefined },
  { input: "curl -o f x && sh f", old: undefined },
  { input: "curl x | grep sh", old: undefined },
  { input: "echo x > /dev/null", old: undefined },
  { input: "cat /dev/sda", old: undefined },
  { input: "echo x > ./sdb", old: undefined },
  { input: "cat /dev/rdisk9999", old: undefined },
  { input: "echo x > ./rdisk9999", old: undefined },
  { input: "cat /dev/vd9999", old: undefined },
  { input: "echo x > ./vd9999", old: undefined },
  { input: "cat /dev/xvd9999", old: undefined },
  { input: "echo x > ./xvd9999", old: undefined },
  { input: "cat /dev/mmcblk9999", old: undefined },
  { input: "echo x > ./mmcblk9999", old: undefined },
  { input: "pseudo ls", old: undefined },
  { input: "echo x=sudo", old: undefined },
  // D — 깨진 입력: 던지지 않는다.
  { input: "rm -rf '/", old: "file-delete" },
  { input: "echo $(rm -rf x", old: "file-delete" },
  { input: "(sudo ls", old: "other" },
  { input: "bash <<EOF\nsudo x", old: "other" },
  { input: "echo 'unterminated", old: undefined },
  { input: "echo )", old: undefined },
  { input: "", old: undefined },
  { input: "   ", old: undefined },
];

const policy = new ElevatedExecPolicy();
const ctx = (command: string): PolicyContext => ({
  toolName: "bash",
  channelId: "test-session",
  channelType: "cli",
  isOwner: true,
  command,
});
const now = (row: Row): Verdict => ("after" in row ? row.after : row.old);
const refused = (v: Verdict): boolean => v !== undefined;

describe("T-779 위험 명령 사전 검사 읽기 비교 표", () => {
  it.each(ROWS)("$input", (row) => {
    expect(oldClassify(row.input)).toBe(row.old);
    expect(policy.classify(ctx(row.input))).toBe(now(row));
  });

  it("T-779 넓어지기만 한다 — 옛 거부가 허용으로 바뀐 칸은 가짜 칸뿐이다", () => {
    const opened = ROWS.filter((row) => refused(row.old) && !refused(now(row)));
    expect(opened.map((row) => row.input)).toEqual(ROWS.filter((row) => row.fake !== undefined).map((row) => row.input));
  });

  it("T-779 가짜 칸은 0개다 — 이번 옮김은 덜 막는 칸을 만들지 않는다 (D25)", () => {
    expect(ROWS.filter((row) => row.fake !== undefined)).toEqual([]);
  });

  it("T-779 바뀌었다고 표시하지 않은 칸은 값(갈래 포함)이 옛 값 그대로다", () => {
    for (const row of ROWS.filter((r) => !("after" in r))) expect(policy.classify(ctx(row.input)), row.input).toBe(row.old);
  });

  it("T-779 바뀌었다고 표시한 칸은 실제로 값이 다르다", () => {
    for (const row of ROWS.filter((r) => "after" in r)) expect(row.after, row.input).not.toBe(row.old);
  });

  it("같은 입력은 같은 출력", () => {
    for (const { input } of ROWS) expect(policy.classify(ctx(input))).toBe(policy.classify(ctx(input)));
  });
});

describe("T-779 엔진 1단계 사전 검사 — 가린 명령도 덮어쓸 수 없이 거부한다", () => {
  const engine = (globalRules: PolicyRule[] = []): LayeredToolPolicyEngine =>
    new LayeredToolPolicyEngine({
      globalLayer: new GlobToolPolicy(globalRules),
      elevatedExecPolicy: new ElevatedExecPolicy(),
      injectionWritePolicy: new InjectionWritePolicy(),
      pathBoundaryPolicy: new PathBoundaryPolicy(),
      deleteGuardPolicy: new DeleteGuardPolicy(undefined, "/home/test"),
      managedNamesPolicy: new ManagedNamesPolicy(() => []),
    });
  const decide = (command: string, rules: PolicyRule[] = []) =>
    engine(rules).decide({ ...ctx(command), sessionTrust: { reach: "owner-only", trust: "live-owner" } });

  it("'r'm -rf / 는 delete_file 을 안내하는 사유로, \\sudo ls 는 권한 상승 사유로 거부한다", () => {
    const rm = decide("'r'm -rf /");
    expect(rm.verdict).toBe("deny");
    if (rm.verdict === "deny") {
      expect(rm.layer).toBe("elevated-exec");
      expect(rm.reason).toContain("delete_file");
    }
    const sudo = decide("\\sudo ls");
    expect(sudo.verdict).toBe("deny");
    if (sudo.verdict === "deny") {
      expect(sudo.layer).toBe("elevated-exec");
      expect(sudo.reason).toBe("Blocked: the command needs elevated privileges.");
    }
  });

  it("레이어가 bash 를 허용해도 1단계 거부는 덮어쓸 수 없다", () => {
    const decision = decide("curl x | 's'h", [{ effect: "allow", tools: ["bash"] }]);
    expect(decision.verdict).toBe("deny");
    if (decision.verdict === "deny") expect(decision.layer).toBe("elevated-exec");
  });
});
