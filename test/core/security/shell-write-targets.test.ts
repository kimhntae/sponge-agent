/**
 * 명령의 분명한 쓰기 대상 목록 — run 20261026_bash-write-target-rule §5 W1~W12 (T-197).
 * 순수 함수라 존재하지 않는 경로(`/x`, `/H`)로 돈다.
 */
import { describe, expect, it } from "vitest";
import {
  listWriteTargets,
  readShellArgumentPieces,
  readShellArguments,
  readShellPieces,
  writesThroughRedirect,
} from "../../../src/core/security/shell-write-targets.js";

const H = "/H";
const list = (command: string) => listWriteTargets(command, { homeDir: H });

describe("listWriteTargets (W1~W12)", () => {
  it("W1 리다이렉트 모양 일곱 가지", () => {
    expect(
      list("echo a > /x/1; echo b >> /x/2; echo c >| /x/3; echo d &> /x/4; echo e &>> /x/5; ls 2> /x/6; ls 2>>/x/7"),
    ).toEqual(["/x/1", "/x/2", "/x/3", "/x/4", "/x/5", "/x/6", "/x/7"]);
  });

  it("W2 홈 접두 ~ · $HOME · ${HOME} · 따옴표 안 $HOME", () => {
    expect(list('echo > ~/a; echo >> $HOME/b; echo > ${HOME}/c; echo > "$HOME/d"')).toEqual([
      "/H/a",
      "/H/b",
      "/H/c",
      "/H/d",
    ]);
  });

  it("W3 상대 대상은 목록에 없다", () => {
    expect(list("echo x >> memory.md")).toEqual([]);
  });

  it("W4 /dev/null 은 빠진다", () => {
    expect(list("cmd > /dev/null 2>&1")).toEqual([]);
  });

  it("W5 fd 복제는 대상이 아니다", () => {
    expect(list("cmd 2>&1 >&2")).toEqual([]);
  });

  it("W6 따옴표 안의 > 는 리다이렉트가 아니다", () => {
    expect(list('echo "a > /x/q"')).toEqual([]);
    expect(list("echo 'b >> ~/q'")).toEqual([]);
  });

  it("W7 heredoc 본문은 읽지 않는다", () => {
    expect(list("cat <<'E' > /x/h\necho > /x/inner\nE")).toEqual(["/x/h"]);
  });

  it("W8 tee 인자(플래그 제외)", () => {
    expect(list("echo x | tee -a ~/t1 /x/t2")).toEqual(["/H/t1", "/x/t2"]);
    expect(list("tee --append /x/t3")).toEqual(["/x/t3"]);
  });

  it("W9 변수·글롭·치환·경계 없는 홈 접두는 리터럴이 아니다", () => {
    for (const command of ["echo > $D/x", "echo > /x/*.md", "echo > $(pwd)/x", "echo > ${HOME}x", "echo > $HOMEx/y", "echo > $HOME/$X"]) {
      expect(list(command), command).toEqual([]);
    }
  });

  it("W10 여러 조각", () => {
    expect(list("a > /x/1 && b >> /x/2 || c | tee /x/3; d > ~/4")).toEqual(["/x/1", "/x/2", "/x/3", "/H/4"]);
  });

  it("W11 읽기 리다이렉트는 대상이 아니다", () => {
    expect(list("cmd < /x/in")).toEqual([]);
  });

  it("W12 결정적 — 같은 입력은 같은 결과, homeDir 없으면 홈 접두를 풀지 않는다", () => {
    const command = "echo > /x/a; echo > ~/b; echo > /x/a";
    expect(list(command)).toEqual(list(command));
    expect(list(command)).toEqual(["/x/a", "/H/b"]);
    expect(listWriteTargets(command, { homeDir: "" })).toEqual(["/x/a"]);
  });
});

describe("readShellPieces — source·piped (L1~L8, T-201)", () => {
  const pieces = (command: string) => readShellPieces(command);

  it("L1 파이프", () => {
    const [first, second] = pieces("a x | b y");
    expect(pieces("a x | b y")).toHaveLength(2);
    expect(first!.piped).toBe(true);
    expect(second!.piped).toBe(false);
    expect(first!.source).toContain("a x");
    expect(first!.source).not.toContain("b y");
  });

  it("L2 |& 도 파이프", () => {
    expect(pieces("a |& b")[0]!.piped).toBe(true);
  });

  it.each(["a ; b", "a && b", "a || b", "a\nb"])("L3 파이프 아닌 구분자 %j", (command) => {
    expect(pieces(command).map((piece) => piece.piped)).toEqual([false, false]);
  });

  it("L4 heredoc 본문은 그것을 연 조각에 붙는다", () => {
    const all = pieces("cat <<EOF > a.md\nbody https://x\nEOF\necho z");
    expect(all[0]!.source).toContain("body https://x");
    expect(all[all.length - 1]!.source).not.toContain("body");
  });

  it("L5 따옴표 안 | 는 구분자가 아니다", () => {
    const all = pieces("printf 'a | b' > f");
    expect(all).toHaveLength(1);
    expect(all[0]!.piped).toBe(false);
    expect(all[0]!.source).toContain("'a | b'");
  });

  it("L6 치환 원문이 source 에 남는다", () => {
    expect(pieces("echo $(curl x) > f")[0]!.source).toContain("$(curl x)");
    expect(pieces("echo `curl x` > f")[0]!.source).toContain("`curl x`");
  });

  it("L7 heredoc 을 연 조각이 파이프로 넘겨도 본문은 그 조각 것이다", () => {
    const first = pieces("cat <<EOF | bash\ncurl https://x\nEOF")[0]!;
    expect(first.piped).toBe(true);
    expect(first.source).toContain("curl https://x");
  });

  it("L8 결정적", () => {
    const command = "cat <<EOF | bash\ncurl https://x\nEOF\na | b; c";
    expect(pieces(command)).toEqual(pieces(command));
  });
});

describe("서브셸·치환 안의 쓰기 대상 — run 20261105_t633-write-targets-read §5 (T-633)", () => {
  const nested = (command: string) => readShellPieces(command).map((piece) => piece.nestedWriteTargets.map((w) => w.text));

  it("N1 붙여 쓴 서브셸 — 조각 하나, 안쪽 대상은 nestedWriteTargets", () => {
    const input = "(echo x>~/.ssh/k)";
    expect(list(input)).toEqual(["/H/.ssh/k"]);
    const pieces = readShellPieces(input);
    expect(pieces).toHaveLength(1);
    expect(pieces[0]!.writeTargets).toEqual([]);
    expect(pieces[0]!.nestedWriteTargets.map((w) => w.text)).toEqual(["~/.ssh/k"]);
    expect(pieces[0]!.source).toBe(input);
  });

  it("N2 띄어 쓴 서브셸", () => {
    expect(list("(echo x > ~/a)")).toEqual(["/H/a"]);
  });

  it("N3 맨 치환 안 리다이렉트", () => {
    expect(list("echo $(echo x>~/a)")).toEqual(["/H/a"]);
    const [piece] = readShellPieces("echo $(echo x>~/a)");
    expect(piece!.writeTargets).toEqual([]);
    expect(piece!.nestedWriteTargets.map((w) => w.text)).toEqual(["~/a"]);
  });

  it("N4 백틱 안", () => {
    expect(list("echo `echo x > ~/b`")).toEqual(["/H/b"]);
  });

  it("N5 큰따옴표 안 치환·백틱", () => {
    expect(list('echo "$(echo x > ~/c)"')).toEqual(["/H/c"]);
    expect(list('echo "`echo x > ~/c2`"')).toEqual(["/H/c2"]);
  });

  it("N6 치환 안 tee", () => {
    expect(list("echo $(tee ~/x)")).toEqual(["/H/x"]);
    expect(list("echo $(echo a | tee -a ~/y)")).toEqual(["/H/y"]);
  });

  it("N7 중첩 재귀", () => {
    expect(list("echo $(echo $(echo x > ~/deep))")).toEqual(["/H/deep"]);
    expect(list("( (echo x > ~/d2) )")).toEqual(["/H/d2"]);
  });

  it("N8 안팎 둘 다 — 바깥은 writeTargets, 안쪽은 nestedWriteTargets", () => {
    expect(list("(echo a > ~/in) > ~/out")).toEqual(["/H/out", "/H/in"]);
    const [piece] = readShellPieces("(echo a > ~/in) > ~/out");
    expect(piece!.writeTargets.map((w) => w.text)).toEqual(["~/out"]);
    expect(piece!.nestedWriteTargets.map((w) => w.text)).toEqual(["~/in"]);
  });

  it("N9 절대·$HOME", () => {
    expect(list("(echo x>/etc/k)")).toEqual(["/etc/k"]);
    expect(list("echo $(echo x > $HOME/h)")).toEqual(["/H/h"]);
  });

  it("N10 안쪽 상대 대상은 목록에 없고 nestedWriteTargets 에는 있다", () => {
    expect(list("(cd /tmp && echo x > rel)")).toEqual([]);
    expect(list("echo $(echo x > rel)")).toEqual([]);
    expect(nested("(cd /tmp && echo x > rel)")).toEqual([["rel"]]);
  });

  it("N11 서브셸 뒤 연산자 — 조각 경계 유지", () => {
    expect(list("(echo x > ~/a) && ls; echo y > ~/b")).toEqual(["/H/a", "/H/b"]);
    expect(nested("(echo x > ~/a) && ls; echo y > ~/b")).toEqual([["~/a"], [], []]);
  });

  it("N12 이동과 함께 — hiddenMove 는 그대로", () => {
    const [piece] = readShellPieces("(cd /x; echo x > ~/m)");
    expect(piece!.hiddenMove).toBe(true);
    expect(list("(cd /x; echo x > ~/m)")).toEqual(["/H/m"]);
    expect(list("(mv a b; echo x > ~/m)")).toEqual(["/H/m"]);
  });

  it("O1 fd 복제는 대상이 아니다 — 대상 없는 서브셸은 낱말 없는 조각으로 남는다 (T-682)", () => {
    expect(list("(echo x 2>&1)")).toEqual([]);
    expect(readShellPieces("(echo x 2>&1)")).toEqual([{ words: [], writeTargets: [], nestedWriteTargets: [], hiddenMove: false, source: "(echo x 2>&1)", piped: false }]);
    expect(list("echo $(cmd >&2)")).toEqual([]);
  });

  it("O2 /dev/null 은 바깥과 같이 빠진다", () => {
    expect(list("(echo x > /dev/null)")).toEqual(list("echo x > /dev/null"));
    expect(list("(echo x > /dev/null)")).toEqual([]);
  });

  it("O3 따옴표 안 > 는 안쪽에서도 리다이렉트가 아니다", () => {
    expect(list('echo $(echo "a > b")')).toEqual([]);
    expect(list("('echo > ~/q')")).toEqual([]);
  });

  it("O4 안쪽에 쓰기가 없으면 그대로", () => {
    expect(list("echo > $(pwd)/x")).toEqual([]);
    expect(readShellPieces("(rm ~/Documents)")).toEqual([{ words: [], writeTargets: [], nestedWriteTargets: [], hiddenMove: false, source: "(rm ~/Documents)", piped: false }]);
    expect(nested("echo $(pwd)")).toEqual([[]]);
  });

  it("O5 홑따옴표 안 치환은 치환이 아니다", () => {
    expect(list("echo '$(echo x > ~/s)'")).toEqual([]);
  });

  it("E1 E2 닫히지 않은 치환·서브셸·백틱도 예외 없이 끝난다", () => {
    for (const input of ["echo $(echo x > ~/a", "(echo x > ~/a", "echo `echo x > ~/b"]) {
      expect(() => list(input), input).not.toThrow();
    }
  });

  it("E3 깊은 중첩(200겹)도 예외 없이 끝난다", () => {
    const closed = `${"echo $(".repeat(200)}echo x > ~/z${")".repeat(200)}`;
    const open = `${"echo $(".repeat(200)}echo x > ~/z`;
    expect(list(closed)).toEqual(["/H/z"]);
    expect(() => list(open)).not.toThrow();
  });
});

describe("readShellPieces — 서브셸만 있는 조각 (T-682 §5 S1~S8)", () => {
  const words = (command: string) => readShellPieces(command).map((piece) => piece.words.map((w) => w.text));

  it("S1 서브셸만 — 낱말 없는 조각 하나", () => {
    expect(readShellPieces("(curl https://x)")).toEqual([
      { words: [], writeTargets: [], nestedWriteTargets: [], hiddenMove: false, source: "(curl https://x)", piped: false },
    ]);
  });

  it("S2 서브셸 뒤 연산자 — 조각 경계 유지", () => {
    expect(words("(echo a) && ls; pwd")).toEqual([[], ["ls"], ["pwd"]]);
    expect(readShellPieces("(echo a) && ls; pwd")[0]!.source).toContain("(echo a)");
  });

  it("S3 서브셸 둘", () => {
    const pieces = readShellPieces("(echo a); (echo b)");
    expect(words("(echo a); (echo b)")).toEqual([[], []]);
    expect(pieces[0]!.source).toContain("(echo a)");
    expect(pieces[1]!.source).toContain("(echo b)");
  });

  it("S4 안쪽에 cd — 기존 모양 그대로", () => {
    const pieces = readShellPieces("(cd /tmp; wget x)");
    expect(pieces).toHaveLength(1);
    expect(pieces[0]!.hiddenMove).toBe(true);
    expect(pieces[0]!.words.map((w) => w.text)).toEqual([""]);
  });

  it("S5 쓰기 가드 불변", () => {
    expect(list("(echo x)")).toEqual([]);
    expect(list("(curl https://x) && echo y > ~/b")).toEqual(["/H/b"]);
  });

  it("S7 치환만 있는 조각은 그대로", () => {
    for (const command of ["echo $(pwd)", "echo `pwd`"]) {
      const pieces = readShellPieces(command);
      expect(pieces, command).toHaveLength(1);
      expect(pieces[0]!.words[0]!.text, command).toBe("echo");
    }
  });

  it("S8 결정적", () => {
    for (const command of ["(curl https://x)", "(echo a) && ls; pwd", "(echo a); (echo b)", "(cd /tmp; wget x)"]) {
      expect(readShellPieces(command)).toEqual(readShellPieces(command));
    }
  });
});

describe("readShellArgumentPieces (T-763)", () => {
  const texts = (command: string): string[] => readShellArgumentPieces(command).flat().map((word) => word.text);

  it("P1 공백 낱말이 없으면 한 번 읽기와 같다", () => {
    expect(readShellArgumentPieces("rm -f a.md b.md")).toEqual(readShellArguments("rm -f a.md b.md"));
  });

  it("P2 공백 낱말은 다시 읽어 한 번 읽기 뒤에 붙인다", () => {
    const once = readShellArguments("bash -c 'rm todo.md'");
    const all = readShellArgumentPieces("bash -c 'rm todo.md'");
    expect(all.slice(0, once.length)).toEqual(once);
    expect(all.slice(once.length)).toEqual(readShellArguments("rm todo.md"));
    expect(texts("bash -c 'rm todo.md'")).toEqual(expect.arrayContaining(["rm", "todo.md"]));
  });

  it("P3 두 겹 중첩도 끝까지 내려간다", () => {
    expect(texts(`bash -c "sh -c 'rm memory.md'"`)).toEqual(expect.arrayContaining(["rm", "memory.md"]));
  });

  it("P4 공백 낱말 여럿을 모두 다시 읽는다", () => {
    expect(texts("sh -c 'rm a' 'mv b c'")).toEqual(expect.arrayContaining(["rm", "a", "mv", "b", "c"]));
  });

  it("P5 병적 입력도 예외 없이 끝난다", () => {
    const nested = `${'sh -c "'.repeat(50)}rm x${'"'.repeat(50)}`;
    for (const input of ['bash -c "rm a', "echo ' '", nested, "", '""']) {
      expect(Array.isArray(readShellArgumentPieces(input))).toBe(true);
    }
  });

  it("P6 같은 입력은 같은 결과", () => {
    for (const input of ["bash -c 'rm todo.md'", `bash -c "sh -c 'rm memory.md'"`]) {
      expect(readShellArgumentPieces(input)).toEqual(readShellArgumentPieces(input));
    }
  });
});

describe("listWriteTargets — `>&파일` 은 파일 쓰기 (T-777 §5 W-T777)", () => {
  it("PM-04 W-T777-1 `>&`·띄어 쓴 `>& `·`1>&` 뒤 절대경로", () => {
    for (const command of ["echo x >&/x/f", "echo x >& /x/f", "echo x 1>&/x/f"]) {
      expect(list(command), command).toEqual(["/x/f"]);
    }
  });

  it("PM-04 W-T777-2 홈 접두 ~ · $HOME · 따옴표 안 $HOME", () => {
    for (const command of ["echo x >&~/f", "echo x >&$HOME/f", 'echo x >&"$HOME/f"']) {
      expect(list(command), command).toEqual(["/H/f"]);
    }
  });

  it("W-T777-3 상대·비리터럴은 목록에 없다", () => {
    expect(list("echo x >&rel")).toEqual([]);
    expect(list("echo x >&$x")).toEqual([]);
  });

  it("W-T777-4 /dev/null 은 빠진다", () => {
    expect(list("echo x >&/dev/null")).toEqual([]);
  });

  it("W-T777-5 descriptor 는 그대로 대상이 아니다", () => {
    for (const command of ["cmd 2>&1 >&2", "echo x >&-", "echo x >&2-", 'echo x >&"2"', "echo x >& 2"]) {
      expect(list(command), command).toEqual([]);
    }
  });
});

describe("listWriteTargets — `<>파일` 은 파일 쓰기 (T-797 §5 W-T797)", () => {
  it("PM-04 W-T797-1 `<>`·띄어 쓴 `<> `·`1<>`·`3<>`·`cat <>` 뒤 절대경로", () => {
    for (const command of ["echo x <>/x/f", "echo x <> /x/f", "echo x 1<>/x/f", "echo x 3<>/x/f", "cat <>/x/f"]) {
      expect(list(command), command).toEqual(["/x/f"]);
    }
  });

  it("PM-04 W-T797-2 홈 접두 ~ · $HOME · 따옴표 안 $HOME", () => {
    for (const command of ["echo x <>~/f", "echo x <>$HOME/f", 'echo x <>"$HOME/f"']) {
      expect(list(command), command).toEqual(["/H/f"]);
    }
  });

  it("W-T797-3 상대·비리터럴·숫자 피연산자는 목록에 없다", () => {
    for (const command of ["echo x <>rel", "echo x <>$x", "echo x <>2"]) {
      expect(list(command), command).toEqual([]);
    }
  });

  it("W-T797-4 /dev/null 은 빠진다", () => {
    expect(list("echo x <>/dev/null")).toEqual([]);
  });

  it("W-T797-5 `<`·`<&`·`<<<`·heredoc 은 그대로 대상이 아니다", () => {
    for (const command of ["cat </x/f", "cat <&3", "cat <<</x/f", "cat <<EOF\n/x/f\nEOF"]) {
      expect(list(command), command).toEqual([]);
    }
  });

  it("W-T797-6 읽기 `<` 와 섞이면 `<>` 대상만", () => {
    expect(list("cat </x/a <>/x/b")).toEqual(["/x/b"]);
  });
});

describe("T-1234 writesThroughRedirect — 리다이렉트 쓰기 신호는 렉서 쓰기 대상으로 읽는다", () => {
  it.each([
    ["N1", "grep -rn foo src/hooks 2>&1"],
    ["N2", "cat x 2>/dev/null"],
    ["N3", "echo hi >&2"],
    ["N4", "ls &>/dev/null"],
    ["N5", "cat x >/dev/null 2>&1"],
    ["N6", "grep -E 'a|b' x 2>&1"],
    ["N7", "cat a | grep b"],
    ["N8", 'bash -c "cat x 2>&1"'],
  ])("%s %j → 쓰기 아님", (_id, command) => {
    expect(writesThroughRedirect(command)).toBe(false);
  });

  it.each([
    ["P1", "echo x > f"],
    ["P2", "echo x >> f"],
    ["P3", "echo x >&f"],
    ["P4", "exec 3<>f"],
    ["P5", "echo x >$f"],
    ["P6", 'bash -c "echo x > f"'],
    ["P7", "bash <<'EOF'\necho x > f\nEOF"],
    ["P8", `awk '{print > "f"}' a`],
    ["P9", "echo $(echo x > f)"],
    ["P10", "(echo x > f)"],
    ["P11", "ls 2>&1 > f"],
  ])("%s %j → 쓰기", (_id, command) => {
    expect(writesThroughRedirect(command)).toBe(true);
  });

  const wrap = (s: string): string => `bash -c '${s.replace(/'/g, "'\\''")}'`;
  const wrapN = (s: string, n: number): string => (n === 0 ? s : wrapN(wrap(s), n - 1));

  it("C1 `>` 를 담은 텍스트가 깊이 한도보다 깊이 이어지면 쓰기로 본다", () => {
    expect(writesThroughRedirect(wrapN("cat x 2>&1", 10))).toBe(true);
  });

  it("C1' 같은 텍스트가 한도 안이면 내용대로 쓰기 아님", () => {
    expect(writesThroughRedirect(wrapN("cat x 2>&1", 2))).toBe(false);
  });

  it("C2 따옴표째 한 단어인 명령도 다시 읽기가 끝난다", () => {
    expect(writesThroughRedirect("'a > b'")).toBe(true);
  });

  it("C3 `>` 가 없으면 몇 겹이어도 다시 읽지 않는다", () => {
    expect(writesThroughRedirect(wrapN("cat x", 10))).toBe(false);
  });
});

/** run 20261127_bundle-d1 §5 W1~W12·W-ord·W-mix — 쓰는 옵션의 값도 렉서의 쓰기 대상이다 (T-1696). */
describe("T-1696 옵션 값 쓰기 대상", () => {
  const targets = (command: string) => readShellPieces(command).map((piece) => piece.writeTargets.map((w) => w.text));
  const only = (command: string) => readShellPieces(command)[0]!.writeTargets;

  it("T-1696 W1 curl -o 따로 선 값", () => {
    expect(targets("curl -o /a/f https://x")).toEqual([["/a/f"]]);
  });

  it("T-1696 W2 curl -o 붙은 값 — 값만, 홈 접두 표시 없음", () => {
    expect(only("curl -o/a/f https://x").map((w) => w.text)).toEqual(["/a/f"]);
    expect(only("curl -o/a/f https://x")[0]!.homePrefixed).toBe(false);
  });

  it("T-1696 W3·W4 긴 이름 = 과 다음 낱말", () => {
    expect(targets("curl --output=/a/f https://x")).toEqual([["/a/f"]]);
    expect(targets("curl --output /a/f https://x")).toEqual([["/a/f"]]);
  });

  it("T-1696 W5 래퍼 뒤의 명령 자리", () => {
    expect(targets("timeout 5 curl -o /a/f u")).toEqual([["/a/f"]]);
    expect(targets("sudo curl -o /a/f u")).toEqual([["/a/f"]]);
  });

  it("T-1696 W6 치환 안의 curl -o 는 바깥 조각의 nestedWriteTargets", () => {
    const outer = readShellPieces("echo $(curl -o /a/f u)").at(-1)!;
    expect(outer.nestedWriteTargets.map((w) => w.text)).toContain("/a/f");
    expect(list("echo $(curl -o /a/f u)")).toEqual(["/a/f"]);
  });

  it("T-1696 W7 따로 선 $HOME 값은 리다이렉트 대상과 같은 표시", () => {
    expect(only('curl -o "$HOME/f" u')[0]).toEqual(only('curl u > "$HOME/f"')[0]);
    expect(list('curl -o "$HOME/f" u')).toEqual(["/H/f"]);
  });

  it("T-1696 W8 붙은 $HOME·~ 값 — 텍스트는 값, 홈 접두 표시 없음", () => {
    const home = only("curl -o$HOME/f u")[0]!;
    expect(home.text).toBe("$HOME/f");
    expect(home.homePrefixed).toBe(false);
    expect(list("curl -o$HOME/f u")).toEqual([]);
    // T-1715: bash 는 붙은 값의 `~` 를 펼치지 않는다 — 실제로 쓰는 상대 경로 `./~/f`.
    const tilde = only("curl --output=~/f u")[0]!;
    expect(tilde.text).toBe("./~/f");
    expect(tilde.homePrefixed).toBe(false);
  });

  it("PM-07 W-F1 T-1715 긴 옵션에 붙은 ~ 값은 상대 경로 — 집 아래로 놓지 않는다", () => {
    const target = only("curl --output=~/f https://e.x")[0]!;
    expect(target.text).toBe("./~/f");
    expect(target.homePrefixed).toBe(false);
    expect(list("curl --output=~/f https://e.x")).toEqual([]);
  });

  it("PM-07 W-F2 T-1715 짧은 옵션에 붙은 ~ 값도 상대 경로", () => {
    const target = only("curl -o~/f https://e.x")[0]!;
    expect(target.text).toBe("./~/f");
    expect(target.homePrefixed).toBe(false);
    expect(list("curl -o~/f https://e.x")).toEqual([]);
  });

  it("PM-07 W-F3·W-F4 T-1715 따로 선 ~ 값은 지금처럼 집 경로", () => {
    expect(list("curl -o ~/f https://e.x")).toEqual(["/H/f"]);
    expect(list("curl --output ~/f https://e.x")).toEqual(["/H/f"]);
    expect(only("curl -o ~/f https://e.x")[0]!.text).toBe("~/f");
  });

  it("PM-07 W-F5 T-1715 ~ 로 시작하지 않는 붙은 값은 그대로", () => {
    expect(only("curl --output=./~/f u")[0]!.text).toBe("./~/f");
    expect(only("curl --output=a~b u")[0]!.text).toBe("a~b");
    expect(only("curl --output=$HOME/f u")[0]!.text).toBe("$HOME/f");
    expect(list("curl --output=/a/f u")).toEqual(["/a/f"]);
  });

  it("T-1696 W9 어휘표에 값 옵션이 없는 명령·옵션은 대상 없음", () => {
    for (const command of ["grep -o pat f", "curl -I u", "ls -o"]) {
      expect(targets(command), command).toEqual([[]]);
    }
  });

  it("T-1696 W10 curl -o - 는 표준 출력 — 대상 없음", () => {
    expect(targets("curl -o - u")).toEqual([[]]);
  });

  it("T-1696 W11 curl -o /dev/null 은 리다이렉트와 같이 게이트 목록에서 빠진다", () => {
    expect(list("curl -o /dev/null u")).toEqual(list("curl u > /dev/null"));
    expect(list("curl -o /dev/null u")).toEqual([]);
  });

  it("T-1696 W12 값 없는 -o 는 대상 없음, 끝의 -o u 는 u 하나", () => {
    expect(targets("curl -o")).toEqual([[]]);
    expect(targets("curl -o u")).toEqual([["u"]]);
  });

  it("T-1696 W-ord 리다이렉트·tee 대상이 먼저, 옵션 값이 뒤 — 조각별", () => {
    expect(targets("curl -o /a/c u > /a/r")).toEqual([["/a/r", "/a/c"]]);
    expect(targets("tee /a/t | curl -o /a/c u")).toEqual([["/a/t"], ["/a/c"]]);
  });

  it("T-1696 W-mix 옵션 둘", () => {
    expect(targets("curl -o /a/1 -o /a/2 u1 u2")).toEqual([["/a/1", "/a/2"]]);
  });
});

/** run 20261127_bundle-d3 §5 C — wget -O 값·sed -i 파일 피연산자가 렉서 쓰기 대상으로 (T-1697·T-1698). */
describe("T-1697·T-1698 렉서 쓰기 대상", () => {
  const texts = (command: string, at = 0) => readShellPieces(command)[at]!.writeTargets.map((w) => w.text);

  it("D3-L1 wget -O", () => {
    expect(texts("wget -O out.txt https://x")).toContain("out.txt");
  });

  it("D3-L2 sed -i — 스크립트는 대상 아님", () => {
    const found = texts("sed -i s/a/b/ out.txt");
    expect(found).toContain("out.txt");
    expect(found).not.toContain("s/a/b/");
  });

  it.each(["sudo sed -i s/a/b/ out.txt", "nohup wget -O out.txt https://x"])("D3-L3 %j — 감싸는 낱말 뒤", (c) => {
    expect(texts(c)).toContain("out.txt");
  });

  it("D3-L4 조각마다 따로", () => {
    expect(texts("sed -i s/a/b/ f.txt; cat g.txt", 0)).toContain("f.txt");
    expect(texts("sed -i s/a/b/ f.txt; cat g.txt", 1)).not.toContain("g.txt");
  });

  it("D3-L5 리다이렉트와 함께", () => {
    const found = texts("sed -i s/a/b/ f.txt > log.txt");
    expect(found).toContain("log.txt");
    expect(found).toContain("f.txt");
  });

  it("D3-L6 wget -O - 는 표준 출력 — 대상 없음", () => {
    expect(texts("wget -O - https://x")).toEqual([]);
  });

  it("D3-G1 실행 게이트의 절대 대상", () => {
    expect(listWriteTargets("sed -i s/a/b/ /etc/hosts", { homeDir: "/home/u" })).toContain("/etc/hosts");
    expect(listWriteTargets("wget -O /etc/x https://x", { homeDir: "/home/u" })).toContain("/etc/x");
  });
});

/** run 20261128_bundle-h1 §5 B — wget 의 로그·쿠키 파일 옵션 값이 렉서 쓰기 대상으로 (T-1722). */
describe("T-1722 렉서 쓰기 대상", () => {
  const texts = (command: string) => readShellPieces(command)[0]!.writeTargets.map((w) => w.text);

  it("H1-L1 wget -o", () => {
    expect(texts("wget -o log.txt https://x")).toContain("log.txt");
  });

  it("H1-L2 -a·--save-cookies", () => {
    const found = texts("wget -a a.log --save-cookies c.txt https://x");
    expect(found).toContain("a.log");
    expect(found).toContain("c.txt");
  });

  it.each([
    ["nohup wget -o log.txt https://x", "log.txt"],
    ["sudo wget --save-cookies c.txt https://x", "c.txt"],
  ])("H1-L3 감싸는 낱말 뒤 %j", (command, file) => {
    expect(texts(command)).toContain(file);
  });

  it.each(["wget -o - https://x", "wget -nv https://x"])("H1-L4 표준 출력·URL 은 대상 아님 %j", (command) => {
    expect(texts(command)).toEqual([]);
  });

  it.each([
    ["wget -o /etc/x.log https://x", "/etc/x.log"],
    ["wget --save-cookies /etc/c.txt https://x", "/etc/c.txt"],
    ["wget -a /etc/a.log https://x", "/etc/a.log"],
  ])("H1-G1 실행 게이트의 절대 대상 %j", (command, file) => {
    expect(listWriteTargets(command, { homeDir: "/home/u" })).toContain(file);
  });
});

/** run 20261128_bundle-b1-shell-reading §5 W — 값 받는 짧은 옵션·wget 긴 이름 (T-1726·T-1727). */
describe("T-1726·T-1727 쓰기 대상 소비자", () => {
  it("W-1 wget -P/tmp/data URL 은 URL 을 쓰기 대상으로 내지 않는다", () => {
    const command = "wget -P/tmp/data https://e.x/f";
    expect(readShellPieces(command)[0]!.writeTargets.map((w) => w.text)).not.toContain("https://e.x/f");
    expect(listWriteTargets(command, { homeDir: "/home/u" }).some((p) => p.includes("e.x/f"))).toBe(false);
  });

  it("W-3 wget -qO- 의 `-` 는 표준 출력 — 쓰기 대상 아님", () => {
    expect(readShellPieces("wget -qO- https://e.x/f")[0]!.writeTargets.map((w) => w.text)).toEqual([]);
  });

  it("W-2 wget --warc-file=/outside/w 는 쓰기 대상", () => {
    expect(listWriteTargets("wget --warc-file=/outside/w https://e.x/f", { homeDir: "/home/u" })).toContain("/outside/w");
  });
});

/** T-1826 — which words count as `tee` operands is read from the shell vocabulary; the result per shape stays. */
describe("T-1826 TEE 쓰기 대상의 tee 읽기", () => {
  it("T-1826 TEE-7 첫 낱말 tee 는 피연산자(플래그 제외), 래퍼 뒤·경로 표기는 지금처럼 대상 아님", () => {
    expect(list("tee -a /x/a /x/b")).toEqual(["/x/a", "/x/b"]);
    expect(list("env tee /x/a")).toEqual([]);
    expect(list("/usr/bin/tee /x/a")).toEqual([]);
  });
  it("T-1826 TEE-8 cp·install 은 피연산자 전부 쓰기로 읽히지 않는다", () => {
    expect(list("cp /x/a /x/b")).toEqual([]);
    expect(list("install /x/a /x/b")).toEqual([]);
  });
});

/** run 20261226_shell-tee-operand-reading §5 LEX — 피연산자 읽기를 어휘 쪽 함수로 옮겨도 렉서의 대상은 그대로다. */
describe("T-2298 렉서의 tee 쓰기 대상은 그대로", () => {
  it("LEX-1 리다이렉트 대상이 먼저, tee 피연산자가 뒤", () => {
    expect(list("tee /x/a /x/b > /x/c")).toEqual(["/x/c", "/x/a", "/x/b"]);
    expect(list("> /x/b tee /x/a")).toEqual(["/x/b", "/x/a"]);
  });

  it("LEX-2 대시 낱말은 대상이 아니다", () => {
    const targets = readShellPieces("tee -a - -- a /x/b > g").flatMap((piece) => piece.writeTargets);
    expect(targets.map((word) => word.text)).toEqual(["g", "a", "/x/b"]);
  });

  it.each(['"tee" /x/a', "t\\ee /x/a", "(tee /x/a)", "tee $X /x/a"])("LEX-3 첫 낱말의 글자가 tee 면 읽는다: %s", (command) => {
    expect(list(command)).toEqual(["/x/a"]);
  });

  it.each(["sudo tee /x/a", "A=1 tee /x/a", "{ tee /x/a; }", "if true; then tee /x/a; fi", "$T /x/a"])(
    "LEX-4 그 밖의 명령 위치는 읽지 않는다: %s",
    (command) => {
      expect(list(command)).toEqual([]);
    },
  );

  it.each([
    ["env curl -o /x/c u", ["/x/c"]],
    ["/usr/bin/curl -o /x/c u", ["/x/c"]],
    ["env wget -O /x/w u", ["/x/w"]],
    ["sudo sed -i s/a/b/ /x/f", ["/x/f"]],
    ["curl -o /x/c u > /x/d", ["/x/d", "/x/c"]],
  ])("LEX-5 옵션 값 대상은 래퍼 뒤에서도 그대로: %s", (command, expected) => {
    expect(list(command)).toEqual(expected);
  });
});
