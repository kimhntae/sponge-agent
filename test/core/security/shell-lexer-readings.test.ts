/**
 * 셸 렉서 비교 표 (T-584) — 같은 입력을 두 읽기로 읽은 결과를 고정한다.
 *
 * - `commands`: 명령 읽기 — 치명 경로 가드(`critical-removal.ts`)가 보는 조각. 값은 합치기 전 `splitCommands` 의 출력이다.
 *   치환이 든 낱말은 끝에 `⟪$⟫` 를 붙여 적는다(치환 자체의 글자는 낱말에 없다).
 * - `writes`: 쓰기 읽기 — `readShellPieces` 의 조각 낱말과 쓰기 대상. 값은 합치기 전 출력 그대로다.
 * - `critical`: `findCriticalRemoval` 판정(홈 `/home/test`). 합치기 전 값.
 *
 * 두 렉서는 이 표의 "같은 칸"에서 같게, "다른 칸"(heredoc 본문·서브셸·치환·중괄호·주석·단어 중간 괄호)에서
 * 명령 읽기가 더 잘게 읽었다. 합친 렉서는 두 읽기를 모두 그대로 낸다.
 * `afterD3` 는 큰따옴표 안 `\x` 를 두 읽기가 같은 규칙(`\` 를 지움)으로 읽게 되어 바뀐 칸 — 명령 읽기가 더 엄격해지는 쪽만 있다.
 * 큰따옴표 안 `\`+줄바꿈은 합치지 않은 칸이다: 명령 읽기는 둘 다 지우고 쓰기 읽기는 줄바꿈을 남긴다(아래 두 행).
 *
 * T-633: 쓰기 읽기가 서브셸·치환 안의 쓰기 대상을 `nestedWriteTargets` 로 읽는다 — `writes` 의 `nested` 열(생략 = 빈 목록).
 * 위의 기존 행은 값이 하나도 바뀌지 않았다(넓어지기만 — 덜 막는 칸 0). 새 행은 표 끝 "T-633" 묶음.
 *
 * T-682: 서브셸만 있는 조각은 대상이 없어도 낱말 없는 조각으로 남는다 — `(rm ~/Documents)`·`(echo x 2>&1)` 의 `writes` 두 칸만 바뀌었다.
 * `commands`·`critical` 칸은 그대로다.
 *
 * T-683: 쓰기 읽기의 `$( … )`·`( … )` 안쪽 끝을 명령 읽기가 닫는 자리로 — 따옴표 안 `)`·`${x%)}`·안쪽 백틱 속 `)` 가 끝을 내지 않는다.
 * 표 끝 "T-683" 묶음은 바꾸기 전 값으로 먼저 고정했고, 바뀐 칸만 `afterT683` 에 적었다. 기존 행에서 바뀐 칸은 `echo $(echo ")") > /x/q` 하나다.
 * 명령 읽기가 닫지 못하는 칸(닫히지 않은 따옴표·괄호)은 옛 괄호 세기를 그대로 써서 값이 같다.
 * `fakeTargets` 는 옛 읽기가 따옴표 속 글자를 셸 문법으로 읽어 만든 대상(`/x/fake) > /x/q` — 셸이 쓰지 않는 경로)이다. 그 밖의 옛 대상은
 * 모두 새 대상·안쪽 대상에 남는다(덜 막는 칸 0 — 아래 불변식 테스트).
 *
 * T-777: `>&` 뒤 피연산자가 숫자·`숫자-`·`-` 가 아니면 쓰기 대상으로 — bash 는 `echo x >&f` 로 파일 `f` 를 연다(`&>f` 와 같음, 11-05 실측).
 * 표 끝 "T-777" 묶음은 바꾸기 전 값으로 먼저 고정했고, 바뀐 칸만 `afterT777` 에 적었다. 기존 행은 하나도 바뀌지 않았고,
 * 명령·치명 칸과 인자 읽기(`T777_ARGUMENTS`)도 그대로다. 덜 막는 칸 0(아래 T-777 불변식).
 *
 * T-797: `<>`(앞의 `N` 포함) 피연산자를 쓰기 대상으로 — bash 는 `echo x <>f` 로 파일 `f` 를 읽기·쓰기로 열어 만든다(11-05 실측).
 * `>&` 와 달리 숫자 피연산자도 파일이다(`<>2` 는 파일 `2`). 표 끝 "T-797" 묶음은 바꾸기 전 값으로 먼저 고정했고, 바뀐 칸만
 * `afterT797` 에 적었다. 기존 행은 하나도 바뀌지 않았고, `<`·`<&`·`<<<`·heredoc 행과 명령·치명 칸, 인자 읽기(`T797_ARGUMENTS`)도
 * 그대로다. 덜 막는 칸 0(아래 T-797 불변식).
 */
import { describe, expect, it } from "vitest";
import { findCriticalRemoval } from "../../../src/core/security/critical-removal.js";
import { readShellArgumentPieces, readShellArguments, readShellCommands, readShellPieces } from "../../../src/core/security/shell-write-targets.js";

type Row = {
  readonly input: string;
  readonly commands: readonly (readonly string[])[];
  readonly writes: readonly {
    readonly words: readonly string[];
    readonly targets: readonly string[];
    /** 서브셸·치환 안에서 읽은 쓰기 대상(T-633). 생략하면 빈 목록. */
    readonly nested?: readonly string[];
  }[];
  readonly critical: boolean;
  readonly afterD3?: {
    readonly commands: readonly (readonly string[])[];
    readonly critical: boolean;
  };
  /** T-683 뒤 쓰기 읽기 값(바뀐 칸만). 명령·치명 칸은 바뀌지 않으므로 둘 자리가 없다. */
  readonly afterT683?: Row["writes"];
  /** T-777 뒤 쓰기 읽기 값(바뀐 칸만). 명령·치명 칸은 바뀌지 않는다. */
  readonly afterT777?: Row["writes"];
  /** T-797 뒤 쓰기 읽기 값(바뀐 칸만). 명령·치명 칸은 바뀌지 않는다. */
  readonly afterT797?: Row["writes"];
  /** 옛 쓰기 읽기가 따옴표 속 글자를 셸 문법으로 읽어 만든 가짜 대상 — 셸이 쓰지 않는 경로라 불변식에서 뺀다. */
  readonly fakeTargets?: readonly string[];
};

const H = "/home/test";
/** 가짜 홈이라 실경로 풀이가 없다 — 리터럴을 쓴 그대로 판정한다(T-020). */
const AS_WRITTEN = (p: string): string => p;

const ROWS: readonly Row[] = [
  {
    input: "echo \"a b\" 'c;d' a\\ b",
    commands: [["echo", "a b", "c;d", "a b"]],
    writes: [{ words: ["echo", "a b", "c;d", "a b"], targets: [] }],
    critical: false,
  },
  {
    input: "a && b || c ; d | e & f |& g\nh",
    commands: [["a"], ["b"], ["c"], ["d"], ["e"], ["f"], ["g"], ["h"]],
    writes: [
      { words: ["a"], targets: [] },
      { words: ["b"], targets: [] },
      { words: ["c"], targets: [] },
      { words: ["d"], targets: [] },
      { words: ["e"], targets: [] },
      { words: ["f"], targets: [] },
      { words: ["g"], targets: [] },
      { words: ["h"], targets: [] },
    ],
    critical: false,
  },
  {
    input:
      "echo 1 > /x/a >> /x/b >| /x/c &> /x/d &>> /x/e 2> /x/f 2>&1 < /x/in <<< w",
    commands: [["echo", "1"]],
    writes: [
      {
        words: ["echo", "1"],
        targets: ["/x/a", "/x/b", "/x/c", "/x/d", "/x/e", "/x/f"],
      },
    ],
    critical: false,
  },
  {
    input: "rm ${HOME}/x $HOME/x ~/*",
    commands: [["rm", "${HOME}/x", "$HOME/x", "~/*"]],
    writes: [{ words: ["rm", "${HOME}/x", "$HOME/x", "~/*"], targets: [] }],
    critical: true,
  },
  {
    input: "echo \"a\"'b'c",
    commands: [["echo", "abc"]],
    writes: [{ words: ["echo", "abc"], targets: [] }],
    critical: false,
  },
  {
    input: "rm \\\n~/a.log",
    commands: [["rm", "~/a.log"]],
    writes: [{ words: ["rm", "~/a.log"], targets: [] }],
    critical: true,
  },
  {
    input: 'rm -rf "/Users/me x"',
    commands: [["rm", "-rf", "/Users/me x"]],
    writes: [{ words: ["rm", "-rf", "/Users/me x"], targets: [] }],
    critical: false,
  },
  {
    input: "cat <<EOF\nrm ~/Documents\nEOF",
    commands: [["cat"], ["rm", "~/Documents"], ["EOF"]],
    writes: [{ words: ["cat"], targets: [] }],
    critical: true,
  },
  {
    input: "cat <<'E' > /x/h\necho > /x/inner\nE",
    commands: [["cat"], ["echo"], ["E"]],
    writes: [{ words: ["cat"], targets: ["/x/h"] }],
    critical: false,
  },
  {
    input: "cat <<-EOF | sh\n\trm ~\n\tEOF\necho done",
    commands: [["cat"], ["sh"], ["rm", "~"], ["EOF"], ["echo", "done"]],
    writes: [
      { words: ["cat"], targets: [] },
      { words: ["sh"], targets: [] },
      { words: ["echo", "done"], targets: [] },
    ],
    critical: true,
  },
  {
    input: "(rm ~/Documents)",
    commands: [["rm", "~/Documents"]],
    writes: [{ words: [], targets: [] }],
    critical: true,
  },
  {
    input: "(cd /tmp; rm ~/a.log)",
    commands: [
      ["cd", "/tmp"],
      ["rm", "~/a.log"],
    ],
    writes: [{ words: [""], targets: [] }],
    critical: true,
  },
  {
    input: "x (rm /)",
    commands: [["x"], ["rm", "/"]],
    writes: [{ words: ["x"], targets: [] }],
    critical: true,
  },
  {
    input: "echo $(rm ~/Documents)",
    commands: [
      ["rm", "~/Documents"],
      ["echo", "⟪$⟫"],
    ],
    writes: [{ words: ["echo", ""], targets: [] }],
    critical: true,
  },
  {
    input: 'echo "$(rm ~/a.log)"',
    commands: [
      ["rm", "~/a.log"],
      ["echo", "⟪$⟫"],
    ],
    writes: [{ words: ["echo", ""], targets: [] }],
    critical: true,
  },
  {
    input: "echo `rm ~/a.log`",
    commands: [
      ["rm", "~/a.log"],
      ["echo", "⟪$⟫"],
    ],
    writes: [{ words: ["echo", ""], targets: [] }],
    critical: true,
  },
  {
    input: 'echo "x $(rm ~/Documents) y"',
    commands: [
      ["rm", "~/Documents"],
      ["echo", "x  y⟪$⟫"],
    ],
    writes: [{ words: ["echo", "x  y"], targets: [] }],
    critical: true,
  },
  {
    input: "x=$(cd /; pwd) rm",
    commands: [["cd", "/"], ["pwd"], ["x=⟪$⟫", "rm"]],
    writes: [{ words: ["x=", "rm"], targets: [] }],
    critical: false,
  },
  {
    input: 'mv ~/Documents "$(pwd)/x"',
    commands: [["pwd"], ["mv", "~/Documents", "/x⟪$⟫"]],
    writes: [{ words: ["mv", "~/Documents", "/x"], targets: [] }],
    critical: true,
  },
  {
    input: 'echo $(echo ")") > /x/q',
    commands: [
      ["echo", ")"],
      ["echo", "⟪$⟫"],
    ],
    writes: [{ words: ["echo", ") > /x/q"], targets: [] }],
    critical: false,
    afterT683: [{"words": ["echo", ""], "targets": ["/x/q"]}],
  },
  {
    input: "echo $( (rm /) )",
    commands: [
      ["rm", "/"],
      ["echo", "⟪$⟫"],
    ],
    writes: [{ words: ["echo", ""], targets: [] }],
    critical: true,
  },
  {
    input: "{ rm ~/Documents; }",
    commands: [["rm", "~/Documents"]],
    writes: [
      { words: ["{", "rm", "~/Documents"], targets: [] },
      { words: ["}"], targets: [] },
    ],
    critical: true,
  },
  {
    input: "{ mv ${HOME}/Documents /tmp/x; }",
    commands: [["mv", "${HOME}/Documents", "/tmp/x"]],
    writes: [
      { words: ["{", "mv", "${HOME}/Documents", "/tmp/x"], targets: [] },
      { words: ["}"], targets: [] },
    ],
    critical: true,
  },
  {
    input: "echo hi # ; rm ~/Documents",
    commands: [
      ["echo", "hi", "#"],
      ["rm", "~/Documents"],
    ],
    writes: [{ words: ["echo", "hi"], targets: [] }],
    critical: true,
  },
  {
    input: "echo x # > /etc/x",
    commands: [["echo", "x", "#"]],
    writes: [{ words: ["echo", "x"], targets: [] }],
    critical: false,
  },
  {
    input: "# rm /",
    commands: [["#", "rm", "/"]],
    writes: [],
    critical: false,
  },
  {
    input: "echo a#b",
    commands: [["echo", "a#b"]],
    writes: [{ words: ["echo", "a#b"], targets: [] }],
    critical: false,
  },
  {
    input: "a(b)c",
    commands: [["a"], ["b"], ["c"]],
    writes: [{ words: ["a(b", "c"], targets: [] }],
    critical: false,
  },
  {
    input: "x{y}",
    commands: [["x"], ["y"]],
    writes: [{ words: ["x{y}"], targets: [] }],
    critical: false,
  },
  {
    input: "echo a)b",
    commands: [["echo", "a"], ["b"]],
    writes: [{ words: ["echo", "a", "b"], targets: [] }],
    critical: false,
  },
  {
    input: "case $x in a) rm -rf /;; esac",
    commands: [["case", "$x", "in", "a"], ["rm", "-rf", "/"], ["esac"]],
    writes: [
      { words: ["case", "$x", "in", "a", "rm", "-rf", "/"], targets: [] },
      { words: ["esac"], targets: [] },
    ],
    critical: true,
  },
  {
    input: "echo $(( 1 + 2 ))",
    commands: [
      ["1", "+", "2"],
      ["echo", "⟪$⟫"],
    ],
    writes: [{ words: ["echo", ""], targets: [] }],
    critical: false,
  },
  {
    input: 'mv "~\\/Documents" /tmp/x',
    commands: [["mv", "~\\/Documents", "/tmp/x"]],
    writes: [{ words: ["mv", "~/Documents", "/tmp/x"], targets: [] }],
    critical: false,
    afterD3: { commands: [["mv", "~/Documents", "/tmp/x"]], critical: true },
  },
  {
    input: 'echo x > "\\/etc/x"',
    commands: [["echo", "x"]],
    writes: [{ words: ["echo", "x"], targets: ["/etc/x"] }],
    critical: false,
  },
  {
    input: 'rm "a\\b"',
    commands: [["rm", "a\\b"]],
    writes: [{ words: ["rm", "ab"], targets: [] }],
    critical: false,
    afterD3: { commands: [["rm", "ab"]], critical: false },
  },
  {
    input: 'mv "~\\\n/Documents" /tmp/x',
    commands: [["mv", "~/Documents", "/tmp/x"]],
    writes: [{ words: ["mv", "~\n/Documents", "/tmp/x"], targets: [] }],
    critical: true,
  },
  {
    input: 'echo x > "/dev/nu\\\nll"',
    commands: [["echo", "x"]],
    writes: [{ words: ["echo", "x"], targets: ["/dev/nu\nll"] }],
    critical: false,
  },
  {
    input: "echo x > $(printf /etc/x)",
    commands: [
      ["printf", "/etc/x"],
      ["echo", "x"],
    ],
    writes: [{ words: ["echo", "x"], targets: [""] }],
    critical: false,
  },
  {
    input: 'echo x > "$V"',
    commands: [["echo", "x"]],
    writes: [{ words: ["echo", "x"], targets: ["$V"] }],
    critical: false,
  },
  {
    input: "rm $D/Documents",
    commands: [["rm", "$D/Documents"]],
    writes: [{ words: ["rm", "$D/Documents"], targets: [] }],
    critical: false,
  },
  {
    input: 'rm ~/"$(echo Documents)"',
    commands: [
      ["echo", "Documents"],
      ["rm", "~/⟪$⟫"],
    ],
    writes: [{ words: ["rm", "~/"], targets: [] }],
    critical: false,
  },
  {
    input: 'echo `echo "a"` b',
    commands: [
      ["echo", "a"],
      ["echo", "⟪$⟫", "b"],
    ],
    writes: [{ words: ["echo", "", "b"], targets: [] }],
    critical: false,
  },
  {
    input: "rm 2>/dev/null / && ls <in |tee -a ~/t /x/t2",
    commands: [["rm", "/"], ["ls"], ["tee", "-a", "~/t", "/x/t2"]],
    writes: [
      { words: ["rm", "/"], targets: ["/dev/null"] },
      { words: ["ls"], targets: [] },
      { words: ["tee", "-a", "~/t", "/x/t2"], targets: ["~/t", "/x/t2"] },
    ],
    critical: true,
  },
  // T-633 — 서브셸·치환 안의 리다이렉트·tee 를 쓰기 읽기가 nested 로 읽는다. commands·critical 은 바꾸지 않은 읽기 그대로.
  {
    input: "(echo x>~/.ssh/k)",
    commands: [["echo", "x"]],
    writes: [{ words: [], targets: [], nested: ["~/.ssh/k"] }],
    critical: false,
  },
  {
    input: "echo $(echo x>~/a)",
    commands: [["echo", "x"], ["echo", "⟪$⟫"]],
    writes: [{ words: ["echo", ""], targets: [], nested: ["~/a"] }],
    critical: false,
  },
  {
    input: "echo `echo x > ~/b`",
    commands: [["echo", "x"], ["echo", "⟪$⟫"]],
    writes: [{ words: ["echo", ""], targets: [], nested: ["~/b"] }],
    critical: false,
  },
  {
    input: 'echo "$(echo x > ~/c)"',
    commands: [["echo", "x"], ["echo", "⟪$⟫"]],
    writes: [{ words: ["echo", ""], targets: [], nested: ["~/c"] }],
    critical: false,
  },
  {
    input: "echo $(echo a | tee -a ~/y)",
    commands: [["echo", "a"], ["tee", "-a", "~/y"], ["echo", "⟪$⟫"]],
    writes: [{ words: ["echo", ""], targets: [], nested: ["~/y"] }],
    critical: false,
  },
  {
    input: "(echo a > ~/in) > ~/out",
    commands: [["echo", "a"]],
    writes: [{ words: [], targets: ["~/out"], nested: ["~/in"] }],
    critical: false,
  },
  {
    input: "( (echo x > ~/d2) )",
    commands: [["echo", "x"]],
    writes: [{ words: [], targets: [], nested: ["~/d2"] }],
    critical: false,
  },
  {
    input: "(cd /tmp && echo x > rel)",
    commands: [["cd", "/tmp"], ["echo", "x"]],
    writes: [{ words: [""], targets: [], nested: ["rel"] }],
    critical: false,
  },
  {
    input: "(echo x 2>&1)",
    commands: [["echo", "x"]],
    writes: [{ words: [], targets: [] }],
    critical: false,
  },
  {
    input: "(echo x > ~/a) && ls; echo y > ~/b",
    commands: [["echo", "x"], ["ls"], ["echo", "y"]],
    writes: [
      { words: [], targets: [], nested: ["~/a"] },
      { words: ["ls"], targets: [] },
      { words: ["echo", "y"], targets: ["~/b"] },
    ],
    critical: false,
  },
  // T-683 — 쓰기 읽기의 `$( … )`·서브셸 안쪽 끝이 갈리는 칸. 값은 바꾸기 전(괄호 세기 `readBalanced`) 출력이다.
  {
    input: "echo \"$(echo \")\")\" > /x/q",
    commands: [["echo",")"],["echo","⟪$⟫"]],
    writes: [{"words":["echo",""," > /x/q"],"targets":[]}],
    critical: false,
    afterT683: [{"words": ["echo", ""], "targets": ["/x/q"]}],
  },
  {
    input: "( echo \")\" ) > /x/q",
    commands: [["echo",")"]],
    writes: [{"words":[" ) > /x/q"],"targets":[]}],
    critical: false,
    afterT683: [{"words": [], "targets": ["/x/q"]}],
  },
  {
    input: "(echo \")\"; echo y > /x/in) > /x/out",
    commands: [["echo",")"],["echo","y"]],
    writes: [{"words":["; echo y > /x/in) > /x/out"],"targets":[]}],
    critical: false,
    afterT683: [{"words": [], "targets": ["/x/out"], "nested": ["/x/in"]}],
  },
  {
    input: "echo $(echo ')') > /x/q",
    commands: [["echo",")"],["echo","⟪$⟫"]],
    writes: [{"words":["echo",") > /x/q"],"targets":[]}],
    critical: false,
    afterT683: [{"words": ["echo", ""], "targets": ["/x/q"]}],
  },
  {
    input: "echo $(echo ${x%)}) > /x/q",
    commands: [["echo","${x%)}"],["echo","⟪$⟫"]],
    writes: [{"words":["echo","}"],"targets":["/x/q"]}],
    critical: false,
    afterT683: [{"words": ["echo", ""], "targets": ["/x/q"]}],
  },
  {
    input: "echo $(echo `echo )`) > /x/q",
    commands: [["echo"],["echo","⟪$⟫"],["echo","⟪$⟫"]],
    writes: [{"words":["echo",""],"targets":[],"nested":["/x/q"]}],
    critical: false,
    afterT683: [{"words": ["echo", ""], "targets": ["/x/q"]}],
  },
  {
    input: "echo $(echo \")\" > /y) > /x",
    commands: [["echo",")"],["echo","⟪$⟫"]],
    writes: [{"words":["echo"," > /y) > /x"],"targets":[]}],
    critical: false,
    afterT683: [{"words": ["echo", ""], "targets": ["/x"], "nested": ["/y"]}],
  },
  {
    input: "echo $(echo \"(\" ) > /x",
    commands: [["echo","("],["echo","⟪$⟫"]],
    writes: [{"words":["echo",""],"targets":[],"nested":["/x"]}],
    critical: false,
    afterT683: [{"words": ["echo", ""], "targets": ["/x"]}],
  },
  {
    input: "echo $(echo $(echo \")\")) > /x/q",
    commands: [["echo",")"],["echo","⟪$⟫"],["echo","⟪$⟫"]],
    writes: [{"words":["echo",""],"targets":["/x/q"]}],
    critical: false,
  },
  {
    input: "echo $(echo \"a) > /x",
    commands: [["echo","a) > /x"],["echo","⟪$⟫"]],
    writes: [{"words":["echo",""],"targets":["/x"]}],
    critical: false,
  },
  {
    input: "echo $(echo a > /x",
    commands: [["echo","a"],["echo","⟪$⟫"]],
    writes: [{"words":["echo",""],"targets":[],"nested":["/x"]}],
    critical: false,
  },
  {
    input: "(echo \"a) > /x/q",
    commands: [["echo","a) > /x/q"]],
    writes: [{"words":[],"targets":["/x/q"]}],
    critical: false,
  },
  {
    input: "echo $(echo \") > /x/fake\") > /x/q",
    commands: [["echo",") > /x/fake"],["echo","⟪$⟫"]],
    writes: [{"words":["echo",""],"targets":["/x/fake) > /x/q"]}],
    critical: false,
    afterT683: [{"words": ["echo", ""], "targets": ["/x/q"]}],
    fakeTargets: ["/x/fake) > /x/q"],
  },
  {
    input: "echo $(echo \")\") ; cd /x && echo y > rel",
    commands: [["echo",")"],["echo","⟪$⟫"],["cd","/x"],["echo","y"]],
    writes: [{"words":["echo",") ; cd /x && echo y > rel"],"targets":[]}],
    critical: false,
    afterT683: [{"words": ["echo", ""], "targets": []}, {"words": ["cd", "/x"], "targets": []}, {"words": ["echo", "y"], "targets": ["rel"]}],
  },
  {
    input: "echo $(echo \"(\") ; cd /x && echo y > rel",
    commands: [["echo","("],["echo","⟪$⟫"],["cd","/x"],["echo","y"]],
    writes: [{"words":["echo",""],"targets":[],"nested":["rel"]}],
    critical: false,
    afterT683: [{"words": ["echo", ""], "targets": []}, {"words": ["cd", "/x"], "targets": []}, {"words": ["echo", "y"], "targets": ["rel"]}],
  },
  // T-777 — `>&` 뒤 피연산자가 숫자·`숫자-`·`-` 가 아니면 bash 는 파일을 연다. 값은 바꾸기 전(`>&` 뒤를 늘 descriptor 로 읽던) 출력이다.
  {
    input: "echo x >&/x/f",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT777: [{"words": ["echo", "x"], "targets": ["/x/f"]}],
  },
  {
    input: "echo x >& /x/f",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT777: [{"words": ["echo", "x"], "targets": ["/x/f"]}],
  },
  {
    input: "echo x 1>&/x/f",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT777: [{"words": ["echo", "x"], "targets": ["/x/f"]}],
  },
  {
    input: "echo x >&\"/x/f\"",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT777: [{"words": ["echo", "x"], "targets": ["/x/f"]}],
  },
  {
    input: "echo x >&12a",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT777: [{"words": ["echo", "x"], "targets": ["12a"]}],
  },
  {
    input: "echo x >&$x",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT777: [{"words": ["echo", "x"], "targets": ["$x"]}],
  },
  {
    input: "echo x >&~/f",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT777: [{"words": ["echo", "x"], "targets": ["~/f"]}],
  },
  {
    input: "echo x >&$HOME/f",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT777: [{"words": ["echo", "x"], "targets": ["$HOME/f"]}],
  },
  {
    input: "echo x 2>&/x/f",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT777: [{"words": ["echo", "x"], "targets": ["/x/f"]}],
  },
  {
    input: "echo x 3>&/x/f",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT777: [{"words": ["echo", "x"], "targets": ["/x/f"]}],
  },
  {
    input: "echo x >>&/x/f",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT777: [{"words": ["echo", "x"], "targets": ["/x/f"]}],
  },
  {
    input: "echo x >|&/x/f",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT777: [{"words": ["echo", "x"], "targets": ["/x/f"]}],
  },
  {
    input: "echo x >&-f",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT777: [{"words": ["echo", "x"], "targets": ["-f"]}],
  },
  {
    input: "(echo x >&/x/f)",
    commands: [["echo", "x"]],
    writes: [{"words": [], "targets": []}],
    critical: false,
    afterT777: [{"words": [], "targets": [], "nested": ["/x/f"]}],
  },
  {
    input: "echo $(cmd >&/x/f)",
    commands: [["cmd"], ["echo", "⟪$⟫"]],
    writes: [{"words": ["echo", ""], "targets": []}],
    critical: false,
    afterT777: [{"words": ["echo", ""], "targets": [], "nested": ["/x/f"]}],
  },
  {
    input: "echo x >&/x/f 2>&1; ls >&2",
    commands: [["echo", "x"], ["ls"]],
    writes: [{"words": ["echo", "x"], "targets": []}, {"words": ["ls"], "targets": []}],
    critical: false,
    afterT777: [{"words": ["echo", "x"], "targets": ["/x/f"]}, {"words": ["ls"], "targets": []}],
  },
  {
    input: "echo x >&2",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
  },
  {
    input: "cmd 2>&1",
    commands: [["cmd"]],
    writes: [{"words": ["cmd"], "targets": []}],
    critical: false,
  },
  {
    input: "cmd 1>&2",
    commands: [["cmd"]],
    writes: [{"words": ["cmd"], "targets": []}],
    critical: false,
  },
  {
    input: "echo x >&-",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
  },
  {
    input: "exec 3>&-",
    commands: [["exec"]],
    writes: [{"words": ["exec"], "targets": []}],
    critical: false,
  },
  {
    input: "echo x >&2-",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
  },
  {
    input: "echo x >&\"2\"",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
  },
  {
    input: "echo x >&'2'",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
  },
  {
    input: "echo x >&\\2",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
  },
  {
    input: "echo x >& 2",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
  },
  {
    input: "(echo x 2>&1)",
    commands: [["echo", "x"]],
    writes: [{"words": [], "targets": []}],
    critical: false,
  },
  {
    input: "echo $(cmd >&2)",
    commands: [["cmd"], ["echo", "⟪$⟫"]],
    writes: [{"words": ["echo", ""], "targets": []}],
    critical: false,
  },
  // T-797 — `<>` 는 bash 가 피연산자를 읽기·쓰기로 연다(없으면 만든다, 11-05 실측). 값은 바꾸기 전(`<>` 를 읽기로 읽던) 출력이다.
  {
    input: "echo x <>/x/f",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT797: [{"words": ["echo", "x"], "targets": ["/x/f"]}],
  },
  {
    input: "echo x <> /x/f",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT797: [{"words": ["echo", "x"], "targets": ["/x/f"]}],
  },
  {
    input: "echo x 0<>/x/f",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT797: [{"words": ["echo", "x"], "targets": ["/x/f"]}],
  },
  {
    input: "echo x 1<>/x/f",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT797: [{"words": ["echo", "x"], "targets": ["/x/f"]}],
  },
  {
    input: "echo x 3<>/x/f",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT797: [{"words": ["echo", "x"], "targets": ["/x/f"]}],
  },
  {
    input: "cat <>/x/f",
    commands: [["cat"]],
    writes: [{"words": ["cat"], "targets": []}],
    critical: false,
    afterT797: [{"words": ["cat"], "targets": ["/x/f"]}],
  },
  {
    input: "echo x <>\"/x/f\"",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT797: [{"words": ["echo", "x"], "targets": ["/x/f"]}],
  },
  {
    input: "echo x <>$x",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT797: [{"words": ["echo", "x"], "targets": ["$x"]}],
  },
  {
    input: "echo x <>~/f",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT797: [{"words": ["echo", "x"], "targets": ["~/f"]}],
  },
  {
    input: "echo x <>2",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT797: [{"words": ["echo", "x"], "targets": ["2"]}],
  },
  {
    input: "echo x <>/x/f 2>&1",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": []}],
    critical: false,
    afterT797: [{"words": ["echo", "x"], "targets": ["/x/f"]}],
  },
  {
    input: "cat </x/f",
    commands: [["cat"]],
    writes: [{"words": ["cat"], "targets": []}],
    critical: false,
  },
  {
    input: "cat 0</x/f",
    commands: [["cat"]],
    writes: [{"words": ["cat"], "targets": []}],
    critical: false,
  },
  {
    input: "cat <&3",
    commands: [["cat"]],
    writes: [{"words": ["cat"], "targets": []}],
    critical: false,
  },
  {
    input: "cat <&-",
    commands: [["cat"]],
    writes: [{"words": ["cat"], "targets": []}],
    critical: false,
  },
  {
    input: "cat <<<x",
    commands: [["cat"]],
    writes: [{"words": ["cat"], "targets": []}],
    critical: false,
  },
  {
    input: "cat <<EOF\nx\nEOF",
    commands: [["cat"], ["x"], ["EOF"]],
    writes: [{"words": ["cat"], "targets": []}],
    critical: false,
  },
  {
    input: "cat </x/a >/x/b",
    commands: [["cat"]],
    writes: [{"words": ["cat"], "targets": ["/x/b"]}],
    critical: false,
  },
  {
    input: "echo x <>&f",
    commands: [["echo", "x"], ["f"]],
    writes: [{"words": ["echo", "x"], "targets": []}, {"words": ["f"], "targets": []}],
    critical: false,
  },
  {
    input: "echo x <>>/x/f",
    commands: [["echo", "x"]],
    writes: [{"words": ["echo", "x"], "targets": ["/x/f"]}],
    critical: false,
  },
  {
    input: "echo x <>|cat",
    commands: [["echo", "x"], ["cat"]],
    writes: [{"words": ["echo", "x"], "targets": []}, {"words": ["cat"], "targets": []}],
    critical: false,
  },
];

/** T-777 §5 T777-A1 — 인자 읽기 값(바꾸기 전). `>&` 를 고쳐도 명령·인자 읽기는 그대로다. */
const T777_ARGUMENTS: readonly { input: string; args: readonly (readonly string[])[]; pieces: readonly (readonly string[])[] }[] = [
  { input: "echo x >&/x/f", args: [["echo", "x", "/x/f"]], pieces: [["echo", "x", "/x/f"]] },
  { input: "echo x >& /x/f", args: [["echo", "x", "/x/f"]], pieces: [["echo", "x", "/x/f"]] },
  { input: "echo x 1>&/x/f", args: [["echo", "x", "/x/f"]], pieces: [["echo", "x", "/x/f"]] },
  { input: "echo x >&\"/x/f\"", args: [["echo", "x", "/x/f"]], pieces: [["echo", "x", "/x/f"]] },
  { input: "echo x >&12a", args: [["echo", "x", "12a"]], pieces: [["echo", "x", "12a"]] },
  { input: "echo x >&$x", args: [["echo", "x", "$x"]], pieces: [["echo", "x", "$x"]] },
  { input: "echo x >&~/f", args: [["echo", "x", "~/f"]], pieces: [["echo", "x", "~/f"]] },
  { input: "echo x >&$HOME/f", args: [["echo", "x", "$HOME/f"]], pieces: [["echo", "x", "$HOME/f"]] },
  { input: "echo x 2>&/x/f", args: [["echo", "x", "/x/f"]], pieces: [["echo", "x", "/x/f"]] },
  { input: "echo x 3>&/x/f", args: [["echo", "x", "/x/f"]], pieces: [["echo", "x", "/x/f"]] },
  { input: "echo x >>&/x/f", args: [["echo", "x", "/x/f"]], pieces: [["echo", "x", "/x/f"]] },
  { input: "echo x >|&/x/f", args: [["echo", "x", "/x/f"]], pieces: [["echo", "x", "/x/f"]] },
  { input: "echo x >&-f", args: [["echo", "x", "-f"]], pieces: [["echo", "x", "-f"]] },
  { input: "(echo x >&/x/f)", args: [["echo", "x", "/x/f"]], pieces: [["echo", "x", "/x/f"]] },
  { input: "echo $(cmd >&/x/f)", args: [["cmd", "/x/f"], ["echo", "⟪$⟫"]], pieces: [["cmd", "/x/f"], ["echo", "⟪$⟫"]] },
  { input: "echo x >&/x/f 2>&1; ls >&2", args: [["echo", "x", "/x/f", "1"], ["ls", "2"]], pieces: [["echo", "x", "/x/f", "1"], ["ls", "2"]] },
  { input: "echo x >&2", args: [["echo", "x", "2"]], pieces: [["echo", "x", "2"]] },
  { input: "cmd 2>&1", args: [["cmd", "1"]], pieces: [["cmd", "1"]] },
  { input: "cmd 1>&2", args: [["cmd", "2"]], pieces: [["cmd", "2"]] },
  { input: "echo x >&-", args: [["echo", "x", "-"]], pieces: [["echo", "x", "-"]] },
  { input: "exec 3>&-", args: [["exec", "-"]], pieces: [["exec", "-"]] },
  { input: "echo x >&2-", args: [["echo", "x", "2-"]], pieces: [["echo", "x", "2-"]] },
  { input: "echo x >&\"2\"", args: [["echo", "x", "2"]], pieces: [["echo", "x", "2"]] },
  { input: "echo x >&'2'", args: [["echo", "x", "2"]], pieces: [["echo", "x", "2"]] },
  { input: "echo x >&\\2", args: [["echo", "x", "2"]], pieces: [["echo", "x", "2"]] },
  { input: "echo x >& 2", args: [["echo", "x", "2"]], pieces: [["echo", "x", "2"]] },
  { input: "(echo x 2>&1)", args: [["echo", "x", "1"]], pieces: [["echo", "x", "1"]] },
  { input: "echo $(cmd >&2)", args: [["cmd", "2"], ["echo", "⟪$⟫"]], pieces: [["cmd", "2"], ["echo", "⟪$⟫"]] },
];

/** T-797 §5 T797_ARGUMENTS — 인자 읽기 값(바꾸기 전). `<>` 를 고쳐도 명령·인자 읽기는 그대로다. */
const T797_ARGUMENTS: readonly { input: string; args: readonly (readonly string[])[]; pieces: readonly (readonly string[])[] }[] = [
  { input: "echo x <>/x/f", args: [["echo", "x", "/x/f"]], pieces: [["echo", "x", "/x/f"]] },
  { input: "echo x <> /x/f", args: [["echo", "x", "/x/f"]], pieces: [["echo", "x", "/x/f"]] },
  { input: "echo x 0<>/x/f", args: [["echo", "x", "/x/f"]], pieces: [["echo", "x", "/x/f"]] },
  { input: "echo x 1<>/x/f", args: [["echo", "x", "/x/f"]], pieces: [["echo", "x", "/x/f"]] },
  { input: "echo x 3<>/x/f", args: [["echo", "x", "/x/f"]], pieces: [["echo", "x", "/x/f"]] },
  { input: "cat <>/x/f", args: [["cat", "/x/f"]], pieces: [["cat", "/x/f"]] },
  { input: "echo x <>\"/x/f\"", args: [["echo", "x", "/x/f"]], pieces: [["echo", "x", "/x/f"]] },
  { input: "echo x <>$x", args: [["echo", "x", "$x"]], pieces: [["echo", "x", "$x"]] },
  { input: "echo x <>~/f", args: [["echo", "x", "~/f"]], pieces: [["echo", "x", "~/f"]] },
  { input: "echo x <>2", args: [["echo", "x", "2"]], pieces: [["echo", "x", "2"]] },
  { input: "echo x <>/x/f 2>&1", args: [["echo", "x", "/x/f", "1"]], pieces: [["echo", "x", "/x/f", "1"]] },
  { input: "cat </x/f", args: [["cat", "/x/f"]], pieces: [["cat", "/x/f"]] },
  { input: "cat 0</x/f", args: [["cat", "/x/f"]], pieces: [["cat", "/x/f"]] },
  { input: "cat <&3", args: [["cat", "3"]], pieces: [["cat", "3"]] },
  { input: "cat <&-", args: [["cat", "-"]], pieces: [["cat", "-"]] },
  { input: "cat <<<x", args: [["cat", "x"]], pieces: [["cat", "x"]] },
  { input: "cat <<EOF\nx\nEOF", args: [["cat", "EOF"], ["x"], ["EOF"]], pieces: [["cat", "EOF"], ["x"], ["EOF"]] },
  { input: "cat </x/a >/x/b", args: [["cat", "/x/a", "/x/b"]], pieces: [["cat", "/x/a", "/x/b"]] },
  { input: "echo x <>&f", args: [["echo", "x"], ["f"]], pieces: [["echo", "x"], ["f"]] },
  { input: "echo x <>>/x/f", args: [["echo", "x", "/x/f"]], pieces: [["echo", "x", "/x/f"]] },
  { input: "echo x <>|cat", args: [["echo", "x"], ["cat"]], pieces: [["echo", "x"], ["cat"]] },
];

function readWrites(input: string): { words: string[]; targets: string[]; nested?: string[] }[] {
  return readShellPieces(input).map((piece) => ({
    words: piece.words.map((word) => word.text),
    targets: piece.writeTargets.map((word) => word.text),
    ...(piece.nestedWriteTargets.length > 0 ? { nested: piece.nestedWriteTargets.map((word) => word.text) } : {}),
  }));
}

/** T-683 이전부터 있던 행의 수 — 그 뒤가 T-683 묶음이다. */
const T683_FIRST = ROWS.findIndex((row) => row.input === 'echo "$(echo ")")" > /x/q');
/** T-777 이전부터 있던 행의 수 — 그 뒤가 T-777 묶음이다. */
const T777_FIRST = ROWS.findIndex((row) => row.input === "echo x >&/x/f");
/** T-797 이전부터 있던 행의 수 — 그 뒤가 T-797 묶음이다. */
const T797_FIRST = ROWS.findIndex((row) => row.input === "echo x <>/x/f");

type Targets = readonly { readonly targets: readonly string[]; readonly nested?: readonly string[] }[];
const allTargets = (pieces: Targets): string[] => pieces.flatMap((piece) => [...piece.targets, ...(piece.nested ?? [])]);

describe("셸 렉서 비교 표 — 쓰기 읽기 (T-584)", () => {
  it.each(ROWS)("쓰기 읽기 — $input", ({ input, writes, afterT683, afterT777, afterT797 }) => {
    expect(readWrites(input)).toEqual(afterT797 ?? afterT777 ?? afterT683 ?? writes);
  });

  it.each(ROWS)("T797-INV1 덜 막는 칸 없음 — T-797 앞 대상은 새 대상·안쪽 대상에 모두 남는다 — $input", ({ input, writes, afterT683, afterT777 }) => {
    const now = new Set(allTargets(readWrites(input)));
    for (const target of allTargets(afterT777 ?? afterT683 ?? writes)) expect(now).toContain(target);
  });

  it("T797-INV2 — 기존 행 중 값이 바뀐 칸은 없다", () => {
    const changed = ROWS.slice(0, T797_FIRST).filter((row) => row.afterT797 !== undefined).map((row) => row.input);
    expect(changed).toEqual([]);
  });

  it("T797-INV3 — afterT797 을 단 행은 실제로 값이 바뀐 행이다", () => {
    for (const { input, writes, afterT683, afterT777, afterT797 } of ROWS) {
      if (afterT797 !== undefined) expect(afterT797, input).not.toEqual(afterT777 ?? afterT683 ?? writes);
    }
  });

  it.each(T797_ARGUMENTS)("T-797 인자 읽기는 그대로다 — $input", ({ input, args, pieces }) => {
    const texts = (read: typeof readShellArguments) => read(input).map((piece) => piece.map((word) => (word.substitutions.length > 0 ? `${word.text}⟪$⟫` : word.text)));
    expect(texts(readShellArguments)).toEqual(args);
    expect(texts(readShellArgumentPieces)).toEqual(pieces);
  });

  it.each(ROWS)("T-777 덜 막는 칸 없음 — T-777 앞 대상은 새 대상·안쪽 대상에 모두 남는다 — $input", ({ input, writes, afterT683 }) => {
    const now = new Set(readWrites(input).flatMap((piece) => [...piece.targets, ...(piece.nested ?? [])]));
    const before = (afterT683 ?? writes).flatMap((piece) => [...piece.targets, ...(piece.nested ?? [])]);
    for (const target of before) expect(now).toContain(target);
  });

  it("T-777 — 기존 행 중 값이 바뀐 칸은 없다", () => {
    const changed = ROWS.slice(0, T777_FIRST).filter((row) => row.afterT777 !== undefined).map((row) => row.input);
    expect(changed).toEqual([]);
  });

  it.each(T777_ARGUMENTS)("T-777 인자 읽기는 그대로다 — $input", ({ input, args, pieces }) => {
    const texts = (read: typeof readShellArguments) => read(input).map((piece) => piece.map((word) => (word.substitutions.length > 0 ? `${word.text}⟪$⟫` : word.text)));
    expect(texts(readShellArguments)).toEqual(args);
    expect(texts(readShellArgumentPieces)).toEqual(pieces);
  });

  it.each(ROWS)("T-683 덜 막는 칸 없음 — 옛 대상(가짜 빼고)은 새 대상·안쪽 대상에 모두 남는다 — $input", ({ input, writes, fakeTargets }) => {
    const now = new Set(readWrites(input).flatMap((piece) => [...piece.targets, ...(piece.nested ?? [])]));
    const before = writes.flatMap((piece) => [...piece.targets, ...(piece.nested ?? [])]);
    for (const target of before) if (!fakeTargets?.includes(target)) expect(now).toContain(target);
  });

  it("T-683 §5 C13 — 깊게 중첩한 치환·닫히지 않은 다중 치환도 끝나고 결정적이다", () => {
    const deep = `echo ${"$(echo ".repeat(50)}")"${")".repeat(50)} > /x/q`;
    expect(readWrites(deep)).toEqual([{ words: ["echo", ""], targets: ["/x/q"] }]);
    for (const input of ["echo $($($(", 'echo $( "$( ( > /x/q', "( ( ( $(echo ')' > /x/q"]) {
      expect(() => readShellPieces(input)).not.toThrow();
      expect(readShellPieces(input)).toEqual(readShellPieces(input));
    }
  });

  it("T-683 — 기존 행 중 값이 바뀐 칸은 따옴표 안 `)` 한 행뿐이다", () => {
    const changed = ROWS.slice(0, T683_FIRST).filter((row) => row.afterT683 !== undefined).map((row) => row.input);
    expect(changed).toEqual(['echo $(echo ")") > /x/q']);
  });


  it("결정적 — 같은 입력은 같은 결과", () => {
    for (const { input } of ROWS)
      expect(readShellPieces(input)).toEqual(readShellPieces(input));
  });
});

describe("셸 렉서 비교 표 — 명령 읽기 (T-584)", () => {
  it.each(ROWS)("명령 읽기 = 합치기 전 splitCommands — $input", ({ input, commands, afterD3 }) => {
    const pieces = readShellCommands(input).map((piece) =>
      piece.map((word) => (word.substitutions.length > 0 ? `${word.text}⟪$⟫` : word.text)),
    );
    expect(pieces).toEqual(afterD3?.commands ?? commands);
  });

  it("결정적 — 같은 입력은 같은 결과", () => {
    for (const { input } of ROWS) expect(readShellCommands(input)).toEqual(readShellCommands(input));
  });
});

describe("셸 렉서 비교 표 — 치명 경로 판정 (T-584)", () => {
  it.each(ROWS)("PM-14 판정은 합치기 전과 같다(D3 칸만 더 엄격) — $input", ({ input, critical, afterD3 }) => {
    expect(findCriticalRemoval(input, H, AS_WRITTEN)).toBe(afterD3?.critical ?? critical);
  });
});

/** 고치기 전 값으로 고정했다: 잘못 읽었다는 표시(`mayMisreadShellText`)만 늘고, 다른 가드가 보는 낱말은 그대로다. */
const MISREAD_WORDS: readonly (readonly [string, readonly (readonly string[])[], readonly string[]])[] = [
  ["echo ${x:-'}'}; curl https://b.test/x > out; echo \\'",[["echo","${x:-'}}; curl https://b.test/x > out; echo \\"]],["out"]],
  ["echo ${x:-${y}<<E}\ncurl https://b.test/x > out",[["echo","${x:-${y}","E"],["curl","https://b.test/x","out"]],[]],
  ["echo ${x:-$(curl https://b.test/x > out)}",[["echo","${x:-$(curl https://b.test/x > out)}"]],[]],
  ["echo \"${x:-\"'\"}\"; curl https://b.test/x > out; echo \\'",[["echo","${x:-\"}\"; curl https://b.test/x > out; echo \\"]],[]],
  ["echo `echo \\\\'; curl https://b.test/x > out; echo \\\\'`",[["echo","\\; curl https://b.test/x > out; echo \\\\"],["echo",""]],[]],
  ["cat <<\\EOF\nx\nEOF\ncurl https://b.test/x > out",[["cat","EOF"],["x"],["EOF"],["curl","https://b.test/x","out"]],[]],
  ["cat <<E\"OF\"\nx\nEOF\ncurl https://b.test/x > out",[["cat","EOF"],["x"],["EOF"],["curl","https://b.test/x","out"]],[]],
  ["cat <<'E'\n${\nE\ncurl https://b.test/x > out",[["cat","E"],["${\nE\ncurl https://b.test/x > out"]],["out"]],
  ["cat <<'E'\n<<F\nE\ncurl https://b.test/x > out",[["cat","E"],["F"],["E"],["curl","https://b.test/x","out"]],["out"]],
  ["((echo<<2))\ncurl https://b.test/x > out",[["echo","2"],["curl","https://b.test/x","out"]],["out"]],
];
describe("셸 렉서 비교 표 — 잘못 읽는 모양의 낱말은 그대로 (T-2286)", () => {
  it.each(MISREAD_WORDS)("L1 %j", (input, words, targets) => {
    expect(readShellArguments(input).map((piece) => piece.map((word) => word.text))).toEqual(words);
    expect(readShellPieces(input).flatMap((piece) => piece.writeTargets.map((word) => word.text))).toEqual(targets);
  });
});
