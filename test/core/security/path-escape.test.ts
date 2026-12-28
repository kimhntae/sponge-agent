import { describe, expect, it } from "vitest";
import {
  guessBashMode,
  HARMLESS_ABSOLUTE_PATHS,
  listLiteralPaths,
  listOperandWriteTargets,
  listRemovalTargets,
} from "../../../src/core/security/path-escape.js";
import { listWriteTargets } from "../../../src/core/security/shell-write-targets.js";
import { READONLY_COMMANDS } from "../../../src/adapters/tools/bash/permission-gate.js";


describe("`/dev/null` 예외는 정확히 그 경로 하나다", () => {
  it("목록에는 /dev/null 하나뿐이다 — 넓히려면 근거를 대고 여기를 바꾼다", () => {
    expect([...HARMLESS_ABSOLUTE_PATHS]).toEqual(["/dev/null"]);
  });
});

describe("listLiteralPaths — 명령의 리터럴 경로 전부", () => {
  const params = { homeDir: "/h" };

  it("T-B61 첫 토큰만이 아니라 전부 나열한다", () => {
    expect(listLiteralPaths("cp /o/a /o2/b", params)).toEqual(["/o/a", "/o2/b"]);
  });

  it("T-B62 ~ · $HOME · ${HOME} 을 전개하고 `..` 상대 토큰은 풀지 않는다", () => {
    expect(listLiteralPaths('cat ~/x $HOME/y "${HOME}/z" ../news/w', params)).toEqual([
      "/h/x",
      "/h/y",
      "/h/z",
    ]);
  });

  it("PM-07 W-F6 T-1715 옵션에 붙은 ~ 값은 상대 경로 — 대입의 ~ 는 지금처럼 집", () => {
    expect(listLiteralPaths("curl --output=~/f https://e.x", params)).toEqual([]);
    expect(listLiteralPaths("curl -o~/f https://e.x", params)).toEqual([]);
    expect(listLiteralPaths("FOO=~/x cmd", params)).toEqual(["/h/x"]);
    expect(listLiteralPaths("curl --output=/o/f https://e.x", params)).toEqual(["/o/f"]);
  });

  it("T-071 P-1 `..` 이 든 상대 토큰은 하나도 목록에 오르지 않는다", () => {
    expect(listLiteralPaths("cat ../a ../../b sub/../c", params)).toEqual([]);
  });

  it("T-071 P-2 명령 안 cd 뒤의 `cd ..` 는 위험 목록에 없다", () => {
    expect(listLiteralPaths("cd /abs/dir && cd .. && cat x", params)).toEqual(["/abs/dir"]);
  });

  it("T-071 T-707 P-3 절대·`~` 토큰은 남기고 그 안의 `..` 는 접지 않는다 (게이트의 걷기가 커널처럼 푼다)", () => {
    expect(listLiteralPaths("cat /a/../b ~/c/../d", params)).toEqual(["/a/../b", "/h/c/../d"]);
  });

  it("T-B63 /dev/null·맨 앞 실행 파일 경로는 뺀다", () => {
    expect(listLiteralPaths("echo hi > /dev/null", params)).toEqual([]);
    expect(listLiteralPaths("/usr/bin/env python3 /o/s.py", params)).toEqual(["/o/s.py"]);
  });

  it("= 뒤 값도 경로로 본다", () => {
    expect(listLiteralPaths("tar --file=/o/a.tar -c .", params)).toEqual(["/o/a.tar"]);
  });

  it("T-B70 숨긴 경로는 식별하지 못한다 — 수용한 한계(명세 PM-12)를 고정", () => {
    expect(listLiteralPaths(`python3 -c "open('/'+'tmp/x','w')"`, params)).toEqual([]);
  });
});

describe("guessBashMode — T-B64", () => {
  it.each([
    ["cat /o/x", "read"],
    ["ls /o", "read"],
    ["echo hi > /o/y", "write"],
    ["cat a >> /o/y", "write"],
    ["cat a | tee /o/y", "write"],
    ["cp /o/a ./b", "write"],
    ["python3 /o/s.py", "write"],
    ["cat /o/x; rm /o/x", "write"],
  ])("%s → %s", (command, expected) => {
    expect(guessBashMode(command, READONLY_COMMANDS)).toBe(expected);
  });
});

/** T-2275 — `readlink` 는 링크가 가리키는 곳을 출력할 뿐이라 읽기다. 쓰기가 섞인 줄과 다른 명령은 그대로 쓰기다. */
describe("guessBashMode — readlink (T-2275)", () => {
  it.each([
    "readlink /o/x",
    "readlink -f /o/x",
    "readlink -n /o/x",
    "/usr/bin/readlink /o/x",
    "readlink /o/x; ls /o",
    "readlink /o/x | head",
  ])("B1 %j → read", (command) => {
    expect(guessBashMode(command, READONLY_COMMANDS)).toBe("read");
  });

  it.each([
    "readlink /o/x > /o/y",
    "readlink /o/x >> /o/y",
    "readlink /o/x | tee /o/y",
    "readlink /o/x; rm /o/x",
    "readlink /o/x && rm /o/x",
    "readlink /o/x\nrm /o/x",
    "readlink $(rm /o/x)",
    "readlink `rm /o/x`",
    "sudo readlink /o/x",
    "nice readlink /o/x",
  ])("B2 %j → write", (command) => {
    expect(guessBashMode(command, READONLY_COMMANDS)).toBe("write");
  });

  it.each([
    "stat /o/x",
    "realpath /o/x",
    "file /o/x",
    "diff /o/x /o/y",
    "sort /o/x",
    "readlinkx /o/x",
    "greadlink /o/x",
  ])("B3 %j → write", (command) => {
    expect(guessBashMode(command, READONLY_COMMANDS)).toBe("write");
  });
});

/**
 * T-293 — `;`·`|`·`&&` 로 이은 읽기 명령은 읽기다(명세 PM-21·PM-22 가 이어 붙인 읽기에서도 지켜지게).
 * 하나라도 애매하면 지금처럼 쓰기로 떨어진다 — 쓰기를 읽기로 푸는 모양을 먼저 고정한다(R-1).
 */
describe("guessBashMode — 이어 붙인 명령 (T-293)", () => {
  const G = "/i/docs";
  const mode = (command: string) => guessBashMode(command, READONLY_COMMANDS);

  describe("R-2 조각이 모두 읽기 명령이면 read", () => {
    it.each([
      [`tail -n 5 ${G}/03-gateway.md; wc -l ${G}/03-gateway.md`],
      [`cat ${G}/x.md | head`],
      [`cat ${G}/x.md | head -n 20`],
      [`ls ${G} && cat ${G}/x.md`],
      [`cat a | grep b | wc -l`],
      [`find ${G} -name '*.md' | head`],
      [`echo start; cat a; echo end`],
      [`cat a;ls`],
      [`ls&&cat a`],
      [`cat a|head`],
      [`cat a ; ls`],
      [`/bin/cat a | /usr/bin/head`],
    ])("PM-21 %s → read", (command) => {
      expect(mode(command)).toBe("read");
    });
  });

  describe("R-1 쓰기를 읽기로 풀지 않는다 — 전부 write", () => {
    it.each([
      // 조각 하나가 목록 밖
      [`cat a; rm b`],
      [`cat a | sh`],
      [`cat a | bash -c x`],
      [`cat a && cp a b`],
      [`cat a | xargs rm`],
      [`ls; sed -i s/a/b/ f`],
      [`X=1; cat a`],
      [`cat a | env rm b`],
      [`cat a; eval rm b`],
      [`cat a | sudo rm b`],
      // 리다이렉트·tee — `>` 는 숫자·& 뒤여도 체인에서는 쓰기
      [`cat a > b; ls`],
      [`cat a >> b && ls`],
      [`cat a | tee b`],
      [`cat a; tee b < c`],
      [`ls 2>/o/x | head`],
      [`ls 2> /o/x; cat a`],
      [`cat a &> b; ls`],
      [`cat a 2>&1 | head`],
      [`cat a >| b; ls`],
      // 허용하지 않은 연결자
      [`cat a || rm b`],
      [`cat a || ls`],
      [`cat a & rm b`],
      [`cat a & ls`],
      [`cat a |& head`],
      // 명령 치환·프로세스 치환
      [`cat $(rm b) | head`],
      [`cat \`rm b\`; ls`],
      [`cat <(rm b) | head`],
      [`cat a | head >(rm b)`],
      // 서브셸·그룹
      [`(rm b); ls`],
      [`(cat a); ls`],
      [`{ rm b; }; ls`],
      // 줄바꿈
      ["cat a; ls\nrm b"],
      ["cat a | head\nrm b"],
      ["cat a; ls\rrm b"],
      // 빈 조각
      [`cat a;; ls`],
      [`cat a;`],
      [`; cat a`],
      [`cat a | | ls`],
      [`cat a |`],
      [`cat a &&`],
      [`&& cat a`],
      // 따옴표가 조각을 깨면 애매함 — 셸처럼 해석하지 않는다
      [`echo "a; rm b"`],
      [`cat "x | head"`],
      [`echo 'a && rm b'`],
    ])("PM-21 %j → write", (command) => {
      expect(mode(command)).toBe("write");
    });
  });

  describe("D2 단일 명령도 줄바꿈·프로세스 치환은 write", () => {
    it.each([["cat a\nrm b"], ["cat a\rrm b"], ["ls\n"], ["cat <(rm b)"], ["cat >(rm b)"], ["cat $(rm b)"], ["cat `rm b`"]])(
      "%j → write",
      (command) => {
        expect(mode(command)).toBe("write");
      },
    );
  });

  describe("R-3 단일 명령 판정은 그대로", () => {
    it.each([
      ["cat /o/x", "read"],
      ["ls -la /o", "read"],
      ["tail -n 5 /o/x", "read"],
      ["wc -l /o/x", "read"],
      ["ls 2>/o/x", "read"], // 대상은 게이트의 쓰기 먼저 판정(T-197)이 잡는다
      ["echo hi > /o/y", "write"],
      ["rm /o/x", "write"],
      ["git status", "write"],
    ])("%j → %s", (command, expected) => {
      expect(mode(command)).toBe(expected);
    });
  });
});

/**
 * T-299 — 쓰기 옵션이 붙은 `find` 는 쓰기다(결정 2026-11-01 사용자 · 명세 PM-21·PM-22 "쓸 수 없다"가
 * `find` 경로에서도 지켜지게). 평범한 `find` 는 읽기 그대로. 보안 판정이라 우회 형태를 먼저 고정한다 —
 * 셸이 결국 쓰기 옵션으로 넘기는 모양은 전부 write(R-B), 평범한 `find` 는 read(R-A).
 */
describe("guessBashMode — 쓰기 옵션이 붙은 find (T-299)", () => {
  const G = "/i/docs";
  const mode = (command: string) => guessBashMode(command, READONLY_COMMANDS);

  describe("R-B 결정 목록의 옵션 하나하나 — 단일 명령이면 write", () => {
    it.each([
      [`find ${G} -delete`],
      [`find ${G} -name '*.md' -delete`],
      [`find ${G} -exec rm {} +`],
      [`find ${G} -exec rm -rf {} +`],
      [`find ${G} -execdir rm {} +`],
      [`find ${G} -ok rm {} +`],
      [`find ${G} -okdir rm {} +`],
      [`find ${G} -fprint ${G}/out`],
      [`find ${G} -fprint0 ${G}/out`],
      [`find ${G} -fprintf ${G}/out '%p'`],
      [`find ${G} -fls ${G}/out`],
      [`find ${G} -type f -name x -o -delete`],
    ])("PM-21 PM-22 %j → write", (command) => {
      expect(mode(command)).toBe("write");
    });
  });

  it.each([[`find ${G} -{exec,x} rm {} +`], [`find ${G} -ok[d]ir rm {} +`], [`find ${G} -fprint$X ${G}/out`]])(
    "T-1691 RA-1 술어를 어휘로 옮긴 뒤에도 숨긴 모양은 write — %j",
    (command) => {
      expect(mode(command)).toBe("write");
    },
  );

  describe("R-B 우회 형태 — 셸이 쓰기 옵션으로 넘기는 모양은 전부 write", () => {
    it.each([
      // 대소문자
      [`find ${G} -DELETE`],
      [`find ${G} -Delete`],
      [`find ${G} -EXEC rm {} +`],
      [`find ${G} -ExecDir rm {} +`],
      [`find ${G} -FPRINT ${G}/out`],
      // `--`
      [`find ${G} --delete`],
      [`find -- ${G} -delete`],
      [`find ${G} ---exec rm {} +`],
      // 인용·이스케이프 — 셸이 지우고 넘긴다
      [`find ${G} '-delete'`],
      [`find ${G} "-delete"`],
      [`find ${G} -de"le"te`],
      [`find ${G} -de''lete`],
      [`find ${G} ""-delete`],
      [`find ${G} \\-delete`],
      [`find ${G} -del\\ete`],
      [`find ${G} "-exec" rm {} +`],
      [`find ${G} '-fprint' ${G}/out`],
      [`find ${G} -Ex'ec' rm {} +`],
      // glob·brace — 셸이 펼쳐 쓰기 옵션이 될 수 있다(D2)
      [`find ${G} -[d]elete`],
      [`find ${G} -del?te`],
      [`find ${G} -delet*`],
      [`find ${G} -{delete,print}`],
      // 변수 확장 — 영속 셸에 앞 명령의 `export X=-delete` 가 남을 수 있다(D2)
      [`find ${G} $X`],
      [`find ${G} \${X}`],
      [`find ${G} "$X"`],
      [`find ${G} -name x $ACTION`],
      // 경로 접두
      [`/usr/bin/find ${G} -delete`],
      [`/usr/bin/find ${G} -exec rm {} +`],
      // `-exec … \;` 형태 — 이미 write 지만 같이 고정
      [`find ${G} -exec rm {} \\;`],
      [`find ${G} -exec rm {} ';'`],
      [`find ${G} -execdir rm {} \\;`],
    ])("PM-21 PM-22 %j → write", (command) => {
      expect(mode(command)).toBe("write");
    });
  });

  describe("R-B 여러 조각 안의 find — 어느 자리여도 write", () => {
    it.each([
      [`ls ${G}; find ${G} -delete`],
      [`find ${G} -delete; ls ${G}`],
      [`cat ${G}/x.md && find ${G} -exec rm {} +`],
      [`find ${G} -delete | head`],
      [`find ${G} -name '*.md' | head; find ${G} -delete`],
      [`ls ${G} && find ${G} -DELETE`],
      [`ls ${G}; find ${G} '-delete'`],
      [`ls ${G}; /usr/bin/find ${G} -fprint ${G}/out`],
      [`cat a | find ${G} -fls ${G}/out`],
      [`echo x;find ${G} -delete`],
      [`ls&&find ${G} -okdir rm {} +`],
    ])("PM-21 PM-22 %j → write", (command) => {
      expect(mode(command)).toBe("write");
    });
  });

  describe("R-B xargs 와의 조합 — 전부 write", () => {
    it.each([
      [`find ${G} -name '*.md' | xargs rm`],
      [`find ${G} -print0 | xargs -0 rm`],
      [`find ${G} -name '*.md' | xargs cat`],
      [`ls ${G} | xargs find -delete`],
      [`echo ${G} | xargs -I{} find {} -delete`],
      [`xargs find ${G} -delete < list`],
      [`find ${G} -delete | xargs echo`],
    ])("PM-21 PM-22 %j → write", (command) => {
      expect(mode(command)).toBe("write");
    });
  });

  describe("D3 받아들이는 과승인 — 값 자리의 쓰기 옵션 모양도 write", () => {
    it.each([
      [`find ${G} -name '-delete'`],
      [`find ${G} -name "-exec"`],
      [`find ${G} -name '-*'`],
    ])("%j → write", (command) => {
      expect(mode(command)).toBe("write");
    });
  });

  describe("R-A 평범한 find 는 read 그대로 (PM-21 회귀 방지)", () => {
    it.each([
      [`find ${G}`],
      [`find`],
      [`find .`],
      [`find ${G} -name '*.md'`],
      [`find ${G} -iname "*.MD"`],
      [`find ${G} -type f`],
      [`find ${G} -maxdepth 2 -type d`],
      [`find ${G} -name '*.md' -print`],
      [`find ${G} -print0`],
      // 쓰기 옵션과 앞부분이 같은 읽기 옵션 — 접두 일치로 잡지 않는다
      [`find ${G} -printf '%p\\n'`],
      [`find ${G} -ls`],
      [`find ${G} -type f -executable`],
      [`find ${G} -readable -writable`],
      [`find ${G} -fstype apfs`],
      [`find ${G} -regex '.*\\.md'`],
      [`find ${G} -newer ${G}/x.md`],
      [`find ${G} -path '*/skills/*' -prune -o -print`],
      // 이름·경로에 쓰기 옵션 단어가 들어도 `-` 로 시작하는 토큰이 아니면 읽기
      [`find ${G}/delete -type f`],
      [`find ${G}/exec-notes -name delete`],
      [`find ${G} -name exec.md`],
      // $HOME 은 변수 확장 예외(D2)
      [`find $HOME/docs -name '*.md'`],
      [`find \${HOME}/docs -type f`],
      [`/usr/bin/find ${G} -name '*.md'`],
      // 이어 붙인 읽기 (T-293 과 같이)
      [`find ${G} -name '*.md' | head`],
      [`find ${G} -type f | wc -l`],
      [`ls ${G}; find ${G} -name '*.md'`],
      [`find ${G} -name '*.md' | grep gateway | head -n 3`],
    ])("PM-21 PM-22 %j → read", (command) => {
      expect(mode(command)).toBe("read");
    });
  });

  describe("R-C find 가 아닌 읽기 명령은 인자를 보지 않는다 — 판정 그대로 read", () => {
    it.each([
      [`echo -delete`],
      [`echo find ${G} -delete`],
      [`grep -e -exec ${G}/x.md`],
      [`grep -r delete ${G}`],
      [`ls -- -delete`],
      [`cat ${G}/-exec.md`],
      [`cat ${G}/x.md | grep -- -fprint`],
    ])("%j → read", (command) => {
      expect(mode(command)).toBe("read");
    });
  });
});

/** PM-23 — 임시 구역 폴더 자체(`/tmp`)가 삭제·이동 동사의 피연산자인지 (설계 20261016_tmp-root-literal-zone D2). */
describe("listRemovalTargets — 삭제·이동 동사의 피연산자", () => {
  const params = { homeDir: "/h" };
  const targets = (command: string): string[] => listRemovalTargets(command, params);

  it.each([
    ["rm -rf /tmp"],
    ["rmdir /tmp"],
    ["unlink /tmp"],
    ["shred /tmp"],
    ["trash /tmp"],
    ["mv /tmp /x"],
  ])("PM-23 RT-1 동사 6종: %s → /tmp 를 돌려준다", (command) => {
    expect(targets(command)).toContain("/tmp");
  });

  it("PM-23 RT-1 mv 는 목적지도 돌려준다", () => {
    expect(targets("mv /tmp /x")).toEqual(["/tmp", "/x"]);
  });

  it.each([
    ["sudo rm -rf /tmp"],
    ["env rm /tmp"],
    ["command rm /tmp"],
    ["sudo env rm /tmp"],
  ])("PM-23 RT-2 접두어: %s → /tmp", (command) => {
    expect(targets(command)).toContain("/tmp");
  });

  it.each([
    ["cd /tmp; rm -rf /tmp"],
    ["true && rm /tmp"],
    ["false || rm /tmp"],
    ["echo y | rm /tmp"],
    ["cd /x\nrm -rf /tmp"],
  ])("PM-23 RT-3 조각 분리: %s → /tmp", (command) => {
    expect(targets(command)).toContain("/tmp");
  });

  it("PM-23 RT-4 다른 조각의 리터럴은 섞이지 않는다", () => {
    const found = targets("cd /tmp; rm -rf /a");
    expect(found).toContain("/a");
    expect(found).not.toContain("/tmp");
  });

  it("PM-23 RT-5 토큰 해석이 listLiteralPaths 와 같다", () => {
    expect(targets("rm ~/x")).toEqual(["/h/x"]);
    expect(targets("rm $HOME/x")).toEqual(["/h/x"]);
    expect(targets("rm ../x")).toEqual([]);
    expect(targets("rm -- /tmp/")).toEqual(["/tmp"]);
    for (const command of ["rm ~/x", "rm $HOME/x", "rm -- /tmp/", "rm ../x"]) {
      expect(targets(command)).toEqual(listLiteralPaths(command, params));
    }
  });

  it("T-071 P-4 `..` 피연산자는 삭제 대상 목록에 오르지 않는다", () => {
    expect(targets("rm -rf .. && rm ~/x")).toEqual(["/h/x"]);
  });

  it.each([
    ["cd /tmp"],
    ["ls /tmp"],
    ["cd /tmp; curl -sS https://example.com -o page.html"],
    ["cat /tmp/a > /tmp/b"],
  ])("PM-23 RT-6 비동사: %s → /tmp 미포함", (command) => {
    expect(targets(command)).not.toContain("/tmp");
  });

  it.each([["rmx /tmp"], ["mvn /tmp"], ["trashcan /tmp"], ["echo rm /tmp"]])(
    "PM-23 RT-7 첫 단어 완전 일치만 동사다: %s → /tmp 미포함",
    (command) => {
      expect(targets(command)).not.toContain("/tmp");
    },
  );

  it.each([["/bin/rm -rf /tmp"], ["/usr/bin/env rm /tmp"]])(
    "PM-23 RT-8 경로로 부른 동사는 basename 으로 맞춘다: %s → /tmp",
    (command) => {
      expect(targets(command)).toContain("/tmp");
    },
  );

  it.each([["find /tmp -delete"], ["ls / | xargs rm"]])(
    "PM-23 RT-9 수용한 한계 D4: 첫 단어가 동사가 아니면 잡지 않는다: %s",
    (command) => {
      expect(targets(command)).not.toContain("/tmp");
    },
  );

  // T-631: 공백이 든 인자를 같은 렉서로 다시 읽어 따옴표 안 명령의 첫 단어도 동사로 본다 — RT-9 에서 옮긴 행(더 엄격).
  it("PM-23 RT-11 따옴표 안 명령의 동사도 잡는다: bash -c 'rm -rf /tmp' → /tmp", () => {
    expect(targets("bash -c 'rm -rf /tmp'")).toContain("/tmp");
  });

  it("PM-23 RT-10 빈 입력은 빈 목록이고 예외가 없다", () => {
    expect(targets("")).toEqual([]);
    expect(targets("   ")).toEqual([]);
  });
});

/** T-1593 — `mv` 의 원본과 목적지를 가른다. 목적지는 옮겨지는 대상이 아니다(PM-23). */
describe("listRemovalTargets — mv 원본·목적지 (T-1593)", () => {
  const H = { homeDir: "/h", tmpDir: "/z" };
  const sources = (command: string): string[] => listRemovalTargets(command, { ...H, sourcesOnly: true });
  const destinations = (command: string): string[] => listRemovalTargets(command, { ...H, destinationsOnly: true });
  const all = (command: string): string[] => listRemovalTargets(command, H);

  it("PM-23 RT-12 목적지는 원본 목록에 없다", () => {
    for (const command of ["mv /h/x /tmp", "mv /h/x /tmp/", "mv -t /tmp /h/x", "mv /h/x /tmp 2>&1"]) {
      expect(sources(command), command).toEqual(["/h/x"]);
      expect(destinations(command).map((p) => p.replace(/\/$/, "")), command).toEqual(["/tmp"]);
    }
  });

  it("PM-23 RT-13 원본이 구역 폴더면 원본 목록에 남는다", () => {
    expect(sources("mv /tmp /x")).toEqual(["/tmp"]);
    expect(destinations("mv /tmp /x")).toEqual(["/x"]);
    expect(sources("mv -t /x /tmp")).toEqual(["/tmp"]);
    expect(destinations("mv -t /x /tmp")).toEqual(["/x"]);
    expect(sources('mv "${TMPDIR}" /x')).toEqual(["/z"]);
    expect(destinations('mv "${TMPDIR}" /x')).toEqual(["/x"]);
  });

  it("PM-23 RT-14 목적지를 확정할 수 없으면 지금처럼 전부 원본이다", () => {
    for (const command of ["mv -T /h/x /tmp", 'mv /h/x /tmp "$X"', "mv /h/x $(echo /tmp)", "xargs mv /h/x /tmp"]) {
      expect(sources(command), command).toEqual(all(command));
      expect(destinations(command), command).toEqual([]);
    }
  });

  it("PM-23 RT-14b 다른 동사·감싼 mv·여러 조각", () => {
    expect(sources("rm -rf /tmp")).toEqual(["/tmp"]);
    expect(destinations("rm -rf /tmp")).toEqual([]);
    for (const command of ["nohup mv /h/x /tmp", "if true; then mv /h/x /tmp; fi", "sudo mv /h/x /tmp"]) {
      expect(sources(command), command).toEqual(["/h/x"]);
      expect(destinations(command), command).toEqual(["/tmp"]);
    }
    expect(sources("mv /h/a /tmp; rm -rf /tmp")).toEqual(["/h/a", "/tmp"]);
  });

  it("PM-23 RT-15 기본 출력은 그대로 — 원본과 목적지의 합집합", () => {
    for (const command of [
      "mv /h/x /tmp",
      "mv -t /tmp /h/x",
      "mv /tmp /x",
      'mv "${TMPDIR}" /x',
      "mv -T /h/x /tmp",
      "nohup mv /h/x /tmp",
    ]) {
      expect(new Set(all(command)), command).toEqual(new Set([...sources(command), ...destinations(command)]));
    }
    expect(all("mv /h/x /tmp")).toContain("/tmp");
  });
});

describe("listRemovalTargets — 중괄호 갈래를 펼쳐 읽는다 (T-1717)", () => {
  const H = { homeDir: "/h", tmpDir: "/z" };
  const FLAGS = [{}, { entryOnly: true }, { followingOnly: true }, { sourcesOnly: true }, { destinationsOnly: true }];
  const same = (braced: string, written: string): void => {
    for (const flags of FLAGS) {
      expect(listRemovalTargets(braced, { ...H, ...flags }), `${braced} ${JSON.stringify(flags)}`).toEqual(
        listRemovalTargets(written, { ...H, ...flags }),
      );
    }
  };

  it("PM-23 R1 T-1717 rm 의 갈래는 펼쳐 쓴 명령과 같다", () => {
    same("rm -rf {/tmp/a,/tmp/b}", "rm -rf /tmp/a /tmp/b");
    expect(listRemovalTargets("rm -rf {/tmp/a,/tmp/b}", H)).toEqual(["/tmp/a", "/tmp/b"]);
  });

  it("PM-23 R2 T-1717 구역 폴더 자체가 갈래 안에 있어도 목록에 든다", () => {
    same("rm -rf {/tmp,x}", "rm -rf /tmp x");
    expect(listRemovalTargets("rm -rf {/tmp,x}", H)).toContain("/tmp");
  });

  it("PM-23 R3 T-1717 mv 의 원본·목적지도 펼쳐 쓴 명령과 같다", () => {
    same("mv {a,/tmp/b}", "mv a /tmp/b");
    same("mv -t {/tmp/d,x}", "mv -t /tmp/d x");
    same("sudo rm -r {/tmp/l/,/tmp/m}", "sudo rm -r /tmp/l/ /tmp/m");
  });

  it("PM-23 R4 T-1717 rmdir·find", () => {
    same("rmdir {/tmp/a,b}", "rmdir /tmp/a b");
    same("find {/tmp/a,b} -delete", "find /tmp/a b -delete");
  });

  it("PM-23 R5 T-1717 상한을 넘으면 던지지 않고 펼치지 않은 읽기와 같다", () => {
    expect(listRemovalTargets(`rm /tmp/q${"{a,b}".repeat(9)}`, H)).toEqual(["/tmp/q"]);
  });

  it("PM-23 R6 T-1717 따옴표 안 중괄호는 펼치지 않는다", () => {
    expect(listRemovalTargets("rm '{/tmp,x}'", H)).not.toContain("/tmp");
  });

  it("PM-23 R7 T-1717 expandedOnly 는 펼쳐서만 나오는 경로 — 따옴표 안 프로그램 텍스트는 들지 않는다", () => {
    const only = (command: string): string[] => listRemovalTargets(command, { ...H, expandedOnly: true });
    expect(only("rm -rf {/tmp,/opt/a}")).toEqual(["/tmp", "/opt/a"]);
    expect(only("rm -rf /tmp/a")).toEqual([]);
    expect(only('bash -c "rm -r /opt/l/"')).toEqual([]);
    expect(only(`rm /tmp/q${"{a,b}".repeat(9)}`)).toEqual([]);
  });
});

/** T-1826 — `tee` in the write-syntax guess now comes from the shell vocabulary; the word boundary stays. */
describe("T-1826 TEE 읽기 추정의 tee 경계", () => {
  const mode = (command: string) => guessBashMode(command, READONLY_COMMANDS);
  it("T-1826 TEE-5 파이프 뒤 tee 는 쓰기", () => {
    expect(mode("echo x | tee out.txt")).toBe("write");
    expect(mode("cat a.txt | tee -a /tmp/b")).toBe("write");
  });
  it.each([
    ["cat teeth.txt", "read"],
    ["cat mytee.txt", "read"],
    ["ls tee-dir", "write"],
    ["cat a.tee", "write"],
  ] as const)("T-1826 TEE-6 %s → %s (변경 전과 같다)", (command, expected) => {
    expect(mode(command)).toBe(expected);
  });
});

/** run 20261207_t1909-awk-range §5 P·W — awk 프로그램 낱말은 경로가 아니고, 쓰기 판정은 그대로다 (T-1909). */
describe("T-1909 listLiteralPaths — awk 프로그램 피연산자", () => {
  const params = { homeDir: "/h" };
  const paths = (command: string) => listLiteralPaths(command, params);

  it("T-1909 P-1 TC-HARN-11 ② 의 명령 — 정규식 낱말이 목록에 없다", () => {
    expect(paths("awk '/^## 관리 명령/,/^## 상시/' 03-gateway.md")).toEqual([]);
  });

  it.each(["awk '/^##/,/^###/' docs/x.md", "awk '/^## a/' docs/x.md"])("T-1909 P-2 %j → 경로 없음", (command) => {
    expect(paths(command)).toEqual([]);
  });

  it("T-1909 P-3 파일 피연산자는 그대로 읽는다", () => {
    expect(paths("awk '/re/' /outside/f.md")).toEqual(["/outside/f.md"]);
  });

  it("T-1909 P-4 리다이렉트 피연산자는 프로그램이 아니다", () => {
    expect(paths("awk '/re/' < /outside/in")).toEqual(["/outside/in"]);
  });

  it("T-1909 P-5 쓰기 리다이렉트도 그대로 읽는다", () => {
    expect(paths("awk '/re/' /f > /outside/out")).toEqual(["/f", "/outside/out"]);
  });

  it("T-1909 P-6 프로그램 파일 옵션이면 위치 인자가 모두 파일이다", () => {
    expect(paths("awk -f /outside/p.awk /outside/d")).toEqual(["/outside/p.awk", "/outside/d"]);
  });

  it.each([
    ["awk -F: '/re/' /etc/x", ["/etc/x"]],
    ["awk -v x=1 '/re/' /f", ["/f"]],
  ] as const)("T-1909 P-7 값 옵션 뒤 %j", (command, expected) => {
    expect(paths(command)).toEqual(expected);
  });

  it("T-1909 P-8 표에 없는 옵션이면 바뀌기 전처럼 읽는다", () => {
    expect(paths("awk -W lint '/re/' /f")).toEqual(["/re", "/f"]);
  });

  it.each(["sudo awk '/re/' /f", "timeout 5 awk '/re/' /f"])("T-1909 P-9 래퍼 뒤 %j", (command) => {
    expect(paths(command)).toEqual(["/f"]);
  });

  it.each([
    ["cat /a | awk '/re/'", ["/a"]],
    ["awk '/re/' /f; cat /g", ["/f", "/g"]],
  ] as const)("T-1909 P-10 이은 명령 %j", (command, expected) => {
    expect(paths(command)).toEqual(expected);
  });

  it("T-1909 P-11 봉인 경로 피연산자는 그대로 읽는다", () => {
    expect(paths("awk '/re/' ~/.ssh/id_rsa")).toEqual(["/h/.ssh/id_rsa"]);
  });

  it.each([
    ["cat '/etc/x'", ["/etc/x"]],
    ["grep -n '/foo/' x.md", ["/foo"]],
  ] as const)("T-1909 P-12 따옴표 낱말 일반은 빠지지 않는다 %j", (command, expected) => {
    expect(paths(command)).toEqual(expected);
  });
});

describe("T-1909 쓰기 추정·쓰기 대상 불변", () => {
  const params = { homeDir: "/h" };
  const writes = (command: string) => [
    ...listWriteTargets(command, params),
    ...listOperandWriteTargets(command, params),
  ];

  it.each([
    "awk '/^## 관리 명령/,/^## 상시/' 03-gateway.md",
    "awk '/re/' /outside/f.md",
    "awk -F: '/re/' /etc/x",
    "awk -v x=1 '/re/' /f",
  ])("T-1909 W-1 %j 는 여전히 쓰기로 추정된다", (command) => {
    expect(guessBashMode(command, READONLY_COMMANDS)).toBe("write");
  });

  it("T-1909 W-2 프로그램 안의 쓰기는 여전히 쓰기 추정, 쓰기 대상은 없다(L1)", () => {
    const command = `awk '{print > "/etc/x"}' f`;
    expect(guessBashMode(command, READONLY_COMMANDS)).toBe("write");
    expect(writes(command)).toEqual([]);
  });

  it("T-1909 W-3 awk 뒤 리다이렉트는 쓰기 대상이다", () => {
    expect(writes("awk '/re/' f > /outside/out")).toEqual(["/outside/out"]);
  });

  it("T-1909 W-4 sed -i 의 피연산자 쓰기 대상은 그대로다", () => {
    expect(writes("sed -i '/a/d' /f")).toEqual(["/f"]);
  });

  it("T-1909 W-5 grep 은 여전히 읽기로 추정된다", () => {
    expect(guessBashMode("grep -n '/foo/' x.md", READONLY_COMMANDS)).toBe("read");
  });
});

describe("listRemovalTargets — 다시 읽어도 같은 글인 낱말에서 끝난다 (T-2303)", () => {
  const params = { homeDir: "/h" };
  const FLAGS = [{}, { entryOnly: true }, { followingOnly: true }, { sourcesOnly: true }, { destinationsOnly: true }];
  const targets = (command: string) => listRemovalTargets(command, params);

  it.each([
    ['rm "${x:-a b}"', "rm $X"],
    ["rm ${a b}", "rm $X"],
    ["rm ${x:-/a b}", "rm $X"],
    ['rm "${a b"', "rm $X"],
    ["mv ${x:-/a b} /opt/k", "mv $X /opt/k"],
    ["mv /opt/k ${x:-/a b}", "mv /opt/k $X"],
  ])("A1 %j 는 던지지 않고 %j 와 같다", (command, variable) => {
    for (const flags of FLAGS) {
      expect(listRemovalTargets(command, { ...params, ...flags })).toEqual(
        listRemovalTargets(variable, { ...params, ...flags }),
      );
    }
    expect(targets(command)).not.toContain("/a");
  });

  it.each([
    "rm ${a b} /opt/k",
    "rm /opt/k ${a b}",
    'rm "p ${x:-/a b} q" /opt/k',
    "rm ${a b}; rm /opt/k",
    "bash -c 'rm ${a b} /opt/k'",
  ])("A2 %j — 옆 대상은 남는다", (command) => {
    expect(targets(command)).toEqual(["/opt/k"]);
  });

  it("A2 중괄호 갈래 옆의 대상도 남는다", () => {
    expect(targets("rm {${a b},/opt/k}")).toContain("/opt/k");
  });

  it("A3 다시 읽어 나오던 대상은 그대로다", () => {
    expect(targets('rm "/opt/a b"')).toEqual(["/opt/a b", "/opt/a"]);
    expect(targets(`bash -c "bash -c 'rm /opt/k'"`)).toContain("/opt/k");
    expect(targets("bash -c 'rm -rf /tmp'")).toContain("/tmp");
  });

  it("A4 여러 모양을 이어도, 깊이 겹쳐도, 되풀이해도 끝난다", () => {
    const parts = [
      "${a b}", '"${x:-a b}"', "'${a b}'", "${x:-${y:-a b}}", '"${a b} ${c d}"', "$(echo a b)", "`echo a b`",
      "$((1 + 2))", '"${a b', "a\\ b",
    ];
    const words = [...parts, ...parts.flatMap((a) => parts.map((b) => a + b))];
    const nested = "${x:-".repeat(50) + "a b" + "}".repeat(50);
    const commands = [
      ...words.flatMap((word) => [`rm ${word}`, `mv ${word} /opt/k`, `bash -c 'rm ${word}'`]),
      `rm ${nested}`,
      `rm ${'"${x:-a b}" '.repeat(200)}`,
    ];
    for (const command of commands) expect(Array.isArray(targets(command)), command).toBe(true);
  });
});
