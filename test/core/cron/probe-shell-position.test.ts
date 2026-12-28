/**
 * 예약 점검의 셸 위치 추정·상대 쓰기 대상 — run 20261026_cron-check-relative-write §5 P1~P17 (T-189).
 * 순수 함수라 존재하지 않는 경로(`/H`)로 돈다.
 */
import { describe, expect, it } from "vitest";
import { followProbeShell } from "../../../src/core/cron/probe-shell-position.js";

const H = "/H";

describe("followProbeShell (P1~P17)", () => {
  it("P1 상대 리다이렉트는 시작 위치로 푼다", () => {
    expect(followProbeShell("printf x >> memory.md", H)).toEqual({ writeTargets: ["/H/memory.md"], cwd: H });
  });

  it("P2 같은 명령의 리터럴 절대경로 cd 뒤 쓰기는 그 폴더로 푼다", () => {
    expect(followProbeShell("cd /H/projects/daily && echo a >> memory.md", "/X")).toEqual({
      writeTargets: ["/H/projects/daily/memory.md"],
      cwd: "/H/projects/daily",
    });
  });

  it("P3 ; 와 줄바꿈도 조각을 나눈다", () => {
    expect(followProbeShell("cd /A; echo > b.md", H)).toEqual({ writeTargets: ["/A/b.md"], cwd: "/A" });
    expect(followProbeShell("cd /A\necho > b.md", H)).toEqual({ writeTargets: ["/A/b.md"], cwd: "/A" });
  });

  it("P4 따옴표 안의 > 는 리다이렉트가 아니다", () => {
    expect(followProbeShell('echo "a > b" >> memory.md', H).writeTargets).toEqual(["/H/memory.md"]);
    expect(followProbeShell("echo 'x >> y'", H).writeTargets).toEqual([]);
  });

  it("P5 변수로 만든 cd 뒤에는 위치를 모르고 상대 대상을 풀지 않는다", () => {
    expect(followProbeShell('cd "$D" && echo >> memory.md', H)).toEqual({ writeTargets: [], cwd: undefined });
    expect(followProbeShell("cd $D; echo > m.md", H)).toEqual({ writeTargets: [], cwd: undefined });
  });

  it("P6 pushd·popd 는 따라가지 않는다", () => {
    expect(followProbeShell("pushd /A && echo >> m.md", H)).toEqual({ writeTargets: [], cwd: undefined });
    expect(followProbeShell("popd; echo > m.md", H)).toEqual({ writeTargets: [], cwd: undefined });
  });

  it("P7 서브셸·명령 치환 안의 이동은 위치를 모르게 만든다", () => {
    expect(followProbeShell("(cd /A) && echo >> m.md", H)).toEqual({ writeTargets: [], cwd: undefined });
    expect(followProbeShell("x=$(cd /A) ; echo > m.md", H)).toEqual({ writeTargets: [], cwd: undefined });
    expect(followProbeShell("`cd /A` ; echo > m.md", H)).toEqual({ writeTargets: [], cwd: undefined });
  });

  it("P8 상대 cd·인자 없는 cd·cd ~ 는 따라가지 않는다", () => {
    expect(followProbeShell("cd sub && echo >> m.md", H)).toEqual({ writeTargets: [], cwd: undefined });
    expect(followProbeShell("cd", H)).toEqual({ writeTargets: [], cwd: undefined });
    expect(followProbeShell("cd ~", H)).toEqual({ writeTargets: [], cwd: undefined });
  });

  it("P9 위치를 모를 때는 풀지 않고, 리터럴 절대경로 cd 로 위치를 되찾는다", () => {
    expect(followProbeShell("echo > m.md", undefined)).toEqual({ writeTargets: [], cwd: undefined });
    expect(followProbeShell("cd /A && echo > m.md", undefined)).toEqual({ writeTargets: ["/A/m.md"], cwd: "/A" });
  });

  it("P10 절대·~·변수·글롭·치환·fd 복제·읽기는 대상이 아니다", () => {
    for (const command of [
      "echo > /abs/m.md",
      "echo > ~/m.md",
      "echo > $HOME/m.md",
      "echo > *.md",
      "echo > `f`",
      "cmd 2>&1",
      "echo x >&2",
      "cat < memory.md",
    ]) {
      expect(followProbeShell(command, H).writeTargets, command).toEqual([]);
    }
  });

  it("P11 리다이렉트 여러 모양", () => {
    expect(followProbeShell("a >| x.md", H).writeTargets).toEqual(["/H/x.md"]);
    expect(followProbeShell("a &> y.md", H).writeTargets).toEqual(["/H/y.md"]);
    expect(followProbeShell("a &>> z.md", H).writeTargets).toEqual(["/H/z.md"]);
    expect(followProbeShell("a 2> err.log", H).writeTargets).toEqual(["/H/err.log"]);
    expect(followProbeShell("a 1>o.md", H).writeTargets).toEqual(["/H/o.md"]);
  });

  it("P12 tee 피연산자(옵션 제외)", () => {
    expect(followProbeShell("echo a | tee -a memory.md notes.md", H).writeTargets).toEqual([
      "/H/memory.md",
      "/H/notes.md",
    ]);
  });

  it("P13 heredoc 본문은 읽지 않는다", () => {
    expect(followProbeShell("cat <<EOF > out.md\nline > fake.md\nEOF", H).writeTargets).toEqual(["/H/out.md"]);
    expect(followProbeShell("cat <<'EOF' > out.md\nline > fake.md\nEOF", H).writeTargets).toEqual(["/H/out.md"]);
  });

  // T-728 (사용자 결정 11-05): `..` 는 접지 않고 남겨 게이트의 링크 걷기에 넘긴다 — `.` 만 정리한다.
  it("P14 .. 는 남기고 . 만 정리한 절대경로로", () => {
    expect(followProbeShell("echo > ../x.md", "/H/p").writeTargets).toEqual(["/H/p/../x.md"]);
    expect(followProbeShell("echo > ./a/../b.md", "/H/p").writeTargets).toEqual(["/H/p/a/../b.md"]);
  });

  it("P15 마지막 위치를 돌려준다", () => {
    expect(followProbeShell("cd /A && cd /B", H).cwd).toBe("/B");
    expect(followProbeShell('cd /A && cd "$D" && cd /B', H).cwd).toBe("/B");
  });

  it("P16 || · | · & 뒤의 대상도 푼다", () => {
    expect(followProbeShell("true || echo > a.md", H).writeTargets).toEqual(["/H/a.md"]);
    expect(followProbeShell("x | echo > b.md", H).writeTargets).toEqual(["/H/b.md"]);
    expect(followProbeShell("sleep 1 & echo > c.md", H).writeTargets).toEqual(["/H/c.md"]);
  });

  it("P17 결정적이다", () => {
    const command = "cd /A && printf x >> memory.md | tee b.md";
    expect(followProbeShell(command, H)).toEqual(followProbeShell(command, H));
  });
});

describe("followProbeShell — 서브셸·치환 안의 쓰기 대상은 풀지 않는다 (T-633 §5 P1~P2)", () => {
  it("T633-P1 안쪽 상대 쓰기는 바깥 위치로 풀리지 않는다", () => {
    expect(followProbeShell("(cd sub && echo x > out.txt)", H).writeTargets).toEqual([]);
    expect(followProbeShell("echo $(echo x > out.txt)", H).writeTargets).toEqual([]);
  });

  it("T633-P2 바깥 상대 쓰기는 기존대로 조각 시작 위치로 푼다", () => {
    expect(followProbeShell("echo x > out.txt", H).writeTargets).toEqual(["/H/out.txt"]);
  });
});

describe("followProbeShell — `..` 를 접지 않는다 (T-728 §5 T728-P1~P6)", () => {
  it("T728-P1 cd 위치의 `..` 가 남는다", () => {
    expect(followProbeShell("cd /A/../B && echo > x", H)).toEqual({ writeTargets: ["/A/../B/x"], cwd: "/A/../B" });
  });

  it("T728-P2 위치 위에 대상의 `..` 가 그대로 이어진다", () => {
    expect(followProbeShell("cd /A/l/.. && echo > ../y", H).writeTargets).toEqual(["/A/l/../../y"]);
  });

  it("T728-P3 다음 호출로 넘긴 위치에도 `..` 가 남는다", () => {
    const first = followProbeShell("cd /A/l/..", H);
    expect(first.cwd).toBe("/A/l/..");
    expect(followProbeShell("echo > z", first.cwd).writeTargets).toEqual(["/A/l/../z"]);
  });

  it("T728-P4 루트 위로 올라가도 던지지 않고 결정적이다", () => {
    const step = followProbeShell("echo > ../../x", "/");
    expect(step.writeTargets).toEqual(["/../../x"]);
    expect(followProbeShell("echo > ../../x", "/")).toEqual(step);
  });

  it("T728-P5 빈 칸·`.`·끝 `/` 만 정리한다", () => {
    expect(followProbeShell("echo > ./a//b/", H).writeTargets).toEqual(["/H/a/b"]);
    expect(followProbeShell("cd /A//B/ && echo > c", H)).toEqual({ writeTargets: ["/A/B/c"], cwd: "/A/B" });
  });

  it("T728-P6 변수·글롭·상대 cd 는 여전히 풀지 않는다", () => {
    expect(followProbeShell('echo > "$F"', H).writeTargets).toEqual([]);
    expect(followProbeShell("echo > *.md", H).writeTargets).toEqual([]);
    expect(followProbeShell("cd sub/.. && echo > x", H)).toEqual({ writeTargets: [], cwd: undefined });
  });
});

describe("followProbeShell — 대상 없는 서브셸 조각은 위치를 바꾸지 않는다 (T-682 §5 S6)", () => {
  it("T682-P1 서브셸 뒤 쓰기·서브셸만", () => {
    expect(followProbeShell("(echo hi); echo > b.md", H)).toEqual({ writeTargets: ["/H/b.md"], cwd: H });
    expect(followProbeShell("(echo x)", H)).toEqual({ writeTargets: [], cwd: H });
  });
});

describe("followProbeShell — 따옴표 안 `)` 가 든 치환 뒤 (T-683 §5 C12)", () => {
  it("C12 치환 뒤 조각의 리터럴 cd 를 따라간다", () => {
    expect(followProbeShell('echo $(echo ")") ; cd /x && echo y > rel', H)).toEqual({ writeTargets: ["/x/rel"], cwd: "/x" });
    expect(followProbeShell('echo $(echo "(") ; cd /x && echo y > rel', H)).toEqual({ writeTargets: ["/x/rel"], cwd: "/x" });
  });

  it("C12b 리터럴이 아닌 cd 는 그대로 위치를 모르게 한다", () => {
    expect(followProbeShell('cd $(echo ")") && echo hi > q', H)).toEqual({ writeTargets: [] });
  });
});

describe("followProbeShell — `>&파일` 은 쓰기 대상 (T-777 §5 T777-P1~P4)", () => {
  it("PM-25 T777-P1 상대 `>&` 대상은 시작 위치로 푼다", () => {
    expect(followProbeShell("echo x >&out.md", H).writeTargets).toEqual(["/H/out.md"]);
  });

  it("PM-25 T777-P2 cd 뒤 띄어 쓴 `>& ` 대상은 그 폴더로 푼다", () => {
    expect(followProbeShell("cd /a && echo x >& f.md", H).writeTargets).toEqual(["/a/f.md"]);
  });

  it("T777-P3 descriptor 는 대상이 아니다", () => {
    for (const command of ["cmd 2>&1", "echo x >&2", "echo x >&-", "echo x >&2-", 'echo x >&"2"']) {
      expect(followProbeShell(command, H).writeTargets, command).toEqual([]);
    }
  });

  it("T777-P4 변수 대상은 풀지 않는다", () => {
    expect(followProbeShell("echo x >&$f", H).writeTargets).toEqual([]);
  });
});

describe("followProbeShell — `<>파일` 은 쓰기 대상 (T-797 §5 T797-P1~P5)", () => {
  it("PM-25 T797-P1 상대 `<>` 대상은 시작 위치로 푼다", () => {
    expect(followProbeShell("echo x <>out.md", H).writeTargets).toEqual(["/H/out.md"]);
  });

  it("PM-25 T797-P2 cd 뒤 띄어 쓴 `<> ` 대상은 그 폴더로 푼다", () => {
    expect(followProbeShell("cd /a && echo x <> f.md", H).writeTargets).toEqual(["/a/f.md"]);
  });

  it("PM-25 T797-P3 숫자 피연산자도 파일이다", () => {
    expect(followProbeShell("echo x <>2", H).writeTargets).toEqual(["/H/2"]);
  });

  it("PM-25 T797-P4 `3<>` 대상", () => {
    expect(followProbeShell("echo x 3<>f.md", H).writeTargets).toEqual(["/H/f.md"]);
  });

  it("T797-P5 읽기 리다이렉트·변수 대상은 대상이 아니다", () => {
    for (const command of ["cat <in.md", "cat <&0", "cat <<<x", "echo x <>$f"]) {
      expect(followProbeShell(command, H).writeTargets, command).toEqual([]);
    }
  });
});

/** run 20261127_bundle-b22 §5 — 쓰는 옵션의 값(T-1678). 위치 규칙(절대 `cd` 만 위치를 바꾼다)은 그대로다. */
describe("T-1678 옵션 값 쓰기 대상", () => {
  const P = "/p";

  it("C-P1 T-1678 재현 — 절대 cd 뒤 curl -o", () => {
    expect(followProbeShell("cd /h/.sponge/projects/daily && curl -o memory.md https://x", H).writeTargets).toEqual([
      "/h/.sponge/projects/daily/memory.md",
    ]);
  });

  it("C-P2 맨 명령", () => {
    expect(followProbeShell("curl -o out.txt https://x", P).writeTargets).toEqual(["/p/out.txt"]);
  });

  it("C-P3 긴 이름·=·붙인 값·묶음 끝", () => {
    expect(followProbeShell("curl --output=a.txt https://x", P).writeTargets).toEqual(["/p/a.txt"]);
    expect(followProbeShell("curl -ob.txt https://x", P).writeTargets).toEqual(["/p/b.txt"]);
    expect(followProbeShell("curl -sSLo c.txt https://x", P).writeTargets).toEqual(["/p/c.txt"]);
  });

  it("C-P4 감싸는 낱말·예약어 뒤", () => {
    expect(followProbeShell("timeout 5 curl -o a.txt https://x", P).writeTargets).toEqual(["/p/a.txt"]);
    expect(followProbeShell("if true; then curl -o b.txt https://x; fi", P).writeTargets).toEqual(["/p/b.txt"]);
  });

  it("C-P4b 절대 cd 뒤 여러 대상", () => {
    expect(new Set(followProbeShell("cd /q && curl -D h.txt -o o.txt https://x", P).writeTargets)).toEqual(
      new Set(["/q/h.txt", "/q/o.txt"]),
    );
  });

  it("C-P5 위치 모름은 그대로 — 대상 없음", () => {
    for (const command of [
      "cd sub && curl -o o.txt https://x",
      "cd ~/.sponge/projects/daily && curl -o memory.md https://x",
      'cd "$D" && curl -o o.txt https://x',
    ]) {
      expect(followProbeShell(command, P).writeTargets, command).toEqual([]);
    }
  });

  it("C-P5b 위치가 모름이 되기 전의 대상은 남는다", () => {
    expect(followProbeShell("curl -o a.txt https://x && cd sub && curl -o b.txt https://x", P).writeTargets).toEqual([
      "/p/a.txt",
    ]);
  });

  it("C-P6 기존 대상과 함께", () => {
    expect(new Set(followProbeShell("curl -o a.txt https://x > b.txt", P).writeTargets)).toEqual(
      new Set(["/p/a.txt", "/p/b.txt"]),
    );
    expect(new Set(followProbeShell("curl -o a.txt https://x | tee c.txt", P).writeTargets)).toEqual(
      new Set(["/p/a.txt", "/p/c.txt"]),
    );
  });

  it("C-P7 거르는 값", () => {
    for (const command of [
      "curl -o - https://x",
      "curl -o /dev/null https://x",
      "curl -o /abs/f https://x",
      "curl -o ~/f https://x",
      'curl -o "$F" https://x',
      "curl -o '' https://x",
    ]) {
      expect(followProbeShell(command, P).writeTargets, command).toEqual([]);
    }
  });

  it("C-P8 좁게 읽기", () => {
    for (const command of [
      "curl -O https://x/a",
      "curl -XPOST https://x",
      "curl --output-dir d https://x",
    ]) {
      expect(followProbeShell(command, P).writeTargets, command).toEqual([]);
    }
  });

  // T-1726(사용자 결정 2026-11-28) 기대값 변경: 묶음을 왼쪽부터 읽어 가운데 파일 글자 `o` 의 나머지를 낸다 — 예전엔 C-P8 의 빈 목록.
  it("C-P8b 묶음 가운데 파일 글자 (T-1726)", () => {
    expect(followProbeShell("curl -sSofile https://x", P).writeTargets).toEqual(["/p/file"]);
  });

  it("C-P9 결정적", () => {
    const command = "cd /h/.sponge/projects/daily && curl -o memory.md https://x";
    expect(followProbeShell(command, H)).toEqual(followProbeShell(command, H));
  });
});

/** run 20261127_bundle-d1 §5 — 옵션 값은 렉서 쓰기 대상으로 온다(T-1696). 사전 점검의 결과는 T-1678 과 같다. */
describe("T-1696 사전 점검은 렉서의 옵션 값 대상을 쓴다", () => {
  it("T-1696 P-dup 같은 대상이 한 번만", () => {
    expect(followProbeShell("curl -o out.txt u", "/w").writeTargets).toEqual(["/w/out.txt"]);
  });

  it("T-1696 P-mix 리다이렉트와 옵션 값 둘 다", () => {
    expect([...followProbeShell("curl -o out.txt u > log.txt", "/w").writeTargets].sort()).toEqual([
      "/w/log.txt",
      "/w/out.txt",
    ]);
  });
});

/** run 20261127_bundle-d3 §5 D — 사전 점검이 wget -O 값·sed -i 파일 피연산자를 쓰기 대상으로 (T-1697·T-1698). */
describe("T-1697·T-1698 사전 점검 쓰기 대상", () => {
  const P = "/p";

  it("D3-P1 T-1697 재현 — cd 뒤 wget -O", () => {
    expect(followProbeShell("cd /p && wget -O out.txt https://x", undefined).writeTargets).toContain("/p/out.txt");
  });

  it("D3-P2 T-1698 재현 — sed -i", () => {
    const found = followProbeShell("sed -i s/a/b/ out.txt", P).writeTargets;
    expect(found).toContain("/p/out.txt");
    expect(found).not.toContain("/p/s/a/b/");
  });

  it.each(["sed -i '' s/a/b/ out.txt", "sed -i -e s/a/b/ out.txt"])("D3-P3 %j — 정확히 그 파일", (c) => {
    expect(followProbeShell(c, P).writeTargets).toEqual(["/p/out.txt"]);
  });

  it("D3-P4 중복은 한 번", () => {
    expect(followProbeShell("sed -i s/a/b/ out.txt > out.txt", P).writeTargets).toEqual(["/p/out.txt"]);
  });

  it.each(["sed s/a/b/ out.txt", "wget https://x", "wget -O - https://x", "wget -o - https://x", "wget -nv https://x"])("D3-P5·H1-P3 %j — 대상 없음", (c) => {
    expect(followProbeShell(c, P).writeTargets).toEqual([]);
  });
});

/** run 20261128_bundle-h1 §5 B — 사전 점검 위치 추정이 wget 의 로그·쿠키 파일을 낸다 (T-1722). */
describe("T-1722 사전 점검 쓰기 대상", () => {
  it("H1-P1 T-1722 재현 — cd 뒤 wget -o", () => {
    expect(followProbeShell("cd /p && wget -o log.txt https://x", undefined).writeTargets).toContain("/p/log.txt");
  });

  it.each([
    ["cd /p && wget -a a.log https://x", "/p/a.log"],
    ["cd /p && wget --save-cookies=c.txt https://x", "/p/c.txt"],
  ])("H1-P2 %j", (command, file) => {
    expect(followProbeShell(command, undefined).writeTargets).toContain(file);
  });
});

describe("T-1826 TEE 사전검사의 tee 읽기", () => {
  it("T-1826 TEE-7 래퍼 뒤 tee 피연산자, 경로 표기 tee 는 지금과 같다", () => {
    expect(followProbeShell("env tee a.md", H).writeTargets).toEqual(["/H/a.md"]);
    expect(followProbeShell("sudo tee -a a.md b.md", H).writeTargets).toEqual(["/H/a.md", "/H/b.md"]);
    expect(followProbeShell("/usr/bin/tee a.md", H).writeTargets).toEqual([]);
  });
  it("T-1826 TEE-8 cp·install 은 피연산자 전부 쓰기로 읽히지 않는다", () => {
    expect(followProbeShell("cp a.md b.md", H).writeTargets).toEqual([]);
    expect(followProbeShell("env install a.md b.md", H).writeTargets).toEqual([]);
  });
});

describe("T-2298 피연산자 읽기를 옮겨도 사전 점검의 대상은 그대로", () => {
  it.each([
    ["PRB-1", "env tee - a.md", ["/H/a.md"]],
    ["PRB-1", "env tee -- a.md", ["/H/a.md"]],
    ["PRB-1", "env tee --append a.md", ["/H/a.md"]],
    ["PRB-2", "env tee a.md > b.md", ["/H/b.md", "/H/a.md"]],
    ["PRB-2", "env tee a.md < in.md", ["/H/a.md"]],
    ["PRB-3", "tee a.md > b.md", ["/H/b.md", "/H/a.md"]],
    ["PRB-3", "A=1 tee a.md", ["/H/a.md"]],
    ["PRB-3", "env /usr/bin/tee a.md", ["/H/a.md"]],
  ])("%s %s", (_id, command, expected) => {
    expect(followProbeShell(command, H).writeTargets).toEqual(expected);
  });
});
