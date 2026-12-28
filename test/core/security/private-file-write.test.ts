/**
 * 개인층 파일이 명령의 쓰기 대상으로 보이는가 (T-199, design §5 케이스 A).
 * 예약 세션의 거부 이유를 읽기/쓰기로 가를 때만 쓰는 순수 판정이다.
 */
import { describe, expect, it } from "vitest";
import { privateFileLooksWritten, touchesPrivateFileMutation } from "../../../src/core/security/private-file-write.js";

const P = "/home/u/.sponge/projects/acme";
const M = `${P}/memory.md`;
const T = `${P}/todo.md`;

describe("privateFileLooksWritten — 개인층 파일이 쓰기 대상으로 보이는가 (T-199)", () => {
  it.each([
    ["A1 읽고 다른 곳에 씀", `cat ${M} > /tmp/x`],
    ["A2 grep 결과를 다른 곳에", `grep x ${M} > out.txt`],
    ["A3 tee 대상이 개인층 아님", `cat ${M} | tee /tmp/x`],
    ["A4 -i 없는 sed", `sed s/a/b/ ${M} > /tmp/x`],
    ["A5 다른 조각의 literal 대상", `cat ${M}; echo x > /tmp/y`],
    ["A6 && 로 갈라진 변경 명령", `cat ${M} && cp a.txt b.txt`],
    ["A25 개인층 없음", "ls -la"],
    ["A26 일일 기록 읽기", `cat ${P}/memory/2026-10-17.md > /tmp/x`],
  ])("%s → false", (_label, command) => {
    expect(privateFileLooksWritten(command)).toBe(false);
  });

  it.each([
    ["A7 >> 대상", `echo x >> ${M}`],
    ["A8 > 대상", `echo x > ${T}`],
    ["A9 tee 대상", `echo x | tee -a ${M}`],
    ["A10 다른 곳을 읽어 개인층에", `cat /tmp/x > ${M}`],
    ["A11 mv", `mv ${M} ${P}/old.md`],
    ["A12 cp", `cp ${M} /tmp/x`],
    ["A13 rm", `rm ${T}`],
    ["A14 sed -i", `sed -i s/a/b/ ${M}`],
    ["A15 sed -i.bak", `sed -i.bak s/a/b/ ${M}`],
    ["A16 truncate", `truncate -s0 ${M}`],
    ["A17 dd", `dd if=/dev/null of=${M}`],
    ["A18 install", `install ${M} /tmp/x`],
    ["A19 변수 대상", `f=${M}; echo x > $f`],
    ["A20 변수 대상(따옴표)", `cat ${M} > "$OUT"`],
    ["A21 치환 대상", `cat ${M} > $(echo /tmp/x)`],
    ["A22 명령 치환", `echo $(cat ${M}) > /tmp/x`],
    ["A23 백틱 치환", `echo \`cat ${M}\` > /tmp/x`],
    ["A24 부분 셸", `(cat ${M}) > /tmp/x`],
    ["A26 일일 기록 쓰기", `echo x >> ${P}/memory/2026-10-17.md`],
    ["A27 경로 붙은 rm", `/bin/rm ${M}`],
    ["A27 command 래퍼", `command rm ${M}`],
    ["A27 xargs 로 넘김", `echo ${M} | xargs rm`],
    ["A27 xargs + 읽기 리다이렉트", `xargs rm < ${M}`],
  ])("%s → true", (_label, command) => {
    expect(privateFileLooksWritten(command)).toBe(true);
  });
});

describe("privateFileLooksWritten — `>&파일` (T-777 §5 T777-PF1~PF3)", () => {
  it.each([
    ["PM-15 T777-PF1 `>&` 대상", `echo x >&${M}`],
    ["PM-15 T777-PF1 띄어 쓴 `>& ` 대상", `echo x >& ${M}`],
    ["PM-15 T777-PF1 `1>&` 대상", `echo x 1>&${M}`],
    ["PM-15 T777-PF2 비리터럴 `>&` 대상", `cat ${M} >&$x`],
  ])("%s → true", (_label, command) => {
    expect(privateFileLooksWritten(command)).toBe(true);
  });

  it.each([
    ["T777-PF3 읽고 stderr 로", `cat ${M} >&2`],
    ["T777-PF3 읽고 stderr 를 stdout 으로", `cat ${M} 2>&1`],
  ])("%s → false", (_label, command) => {
    expect(privateFileLooksWritten(command)).toBe(false);
  });
});

describe("privateFileLooksWritten — `<>파일` (T-797 §5 T797-PF1~PF3)", () => {
  it.each([
    ["PM-15 T797-PF1 `<>` 대상", `echo x <>${M}`],
    ["PM-15 T797-PF1 띄어 쓴 `<> ` 대상", `echo x <> ${M}`],
    ["PM-15 T797-PF1 `1<>` 대상", `echo x 1<>${M}`],
    ["PM-15 T797-PF1 `cat <>` 대상", `cat <>${M}`],
    ["PM-15 T797-PF2 비리터럴 `<>` 대상", `cat ${M} <>$x`],
  ])("%s → true", (_label, command) => {
    expect(privateFileLooksWritten(command)).toBe(true);
  });

  it.each([
    ["T797-PF3 `<` 로 읽기", `cat <${M}`],
    ["T797-PF3 읽고 `<&0`", `cat ${M} <&0`],
  ])("%s → false", (_label, command) => {
    expect(privateFileLooksWritten(command)).toBe(false);
  });
});

describe("T-1277 표기 변형 — `projects//alpha`·`projects/./alpha` 도 개인층으로", () => {
  it("PF-1 리다이렉트 대상", () => {
    expect(privateFileLooksWritten("echo x > /home/u/.sponge/projects//alpha/memory.md")).toBe(true);
  });

  it("PF-2 tee 대상", () => {
    expect(privateFileLooksWritten("cat a | tee ~/.sponge/projects/./alpha/todo.md")).toBe(true);
  });

  it.each([
    "sed -i s/a/b/ ~/.sponge/projects//alpha/memory.md",
    "rm ~/.sponge/projects/./alpha/memory//2026-07-06.md",
  ])("PF-3 변경 판정: %s", (command) => {
    expect(touchesPrivateFileMutation(command)).toBe(true);
  });

  it("PF-N1 읽기만 — 쓰기 대상은 아니다", () => {
    expect(privateFileLooksWritten("cat ~/.sponge/projects//alpha/memory.md > /tmp/x")).toBe(false);
  });
});

describe("T-1622 curl 의 출력 옵션 — 개인층 쓰기", () => {
  it("T-1622 B14 curl -o 로 개인층 파일을 쓰면 쓰기로 읽는다", () => {
    const command = "curl -o projects/p/memory.md https://x";
    expect(touchesPrivateFileMutation(command)).toBe(true);
    expect(privateFileLooksWritten(command)).toBe(true);
  });

  it("T-1622 B14 --output= 로 써도 같다", () => {
    expect(touchesPrivateFileMutation("curl --output=projects/p/memory.md https://x")).toBe(true);
  });

  it("T-1622 B15 URL 에 개인층 이름이 있어도 출력 옵션이 없으면 쓰기가 아니다", () => {
    const command = "curl https://x/projects/p/memory.md";
    expect(touchesPrivateFileMutation(command)).toBe(false);
    expect(privateFileLooksWritten(command)).toBe(false);
  });
});

describe("T-1676·T-1677 wget·find -delete — 개인층 쓰기", () => {
  it("T-1677 F2 find -delete 로 개인층 파일을 지우면 변경이고 쓰기로 읽는다", () => {
    const command = "find projects/p/memory.md -delete";
    expect(touchesPrivateFileMutation(command)).toBe(true);
    expect(privateFileLooksWritten(command)).toBe(true);
  });

  it("T-1677 F5 find -exec grep 은 개인층 변경이 아니다", () => {
    expect(touchesPrivateFileMutation("find projects/p/memory.md -exec grep x {} +")).toBe(false);
  });

  it("T-1676 W3 wget -O 로 개인층 파일을 쓰면 쓰기로 읽는다", () => {
    const command = "wget -O projects/p/memory.md https://x";
    expect(touchesPrivateFileMutation(command)).toBe(true);
    expect(privateFileLooksWritten(command)).toBe(true);
  });

  it("T-1676 W5 개인층 파일 이름이 없으면 wget 도 쓰기 사유가 아니다", () => {
    expect(privateFileLooksWritten("wget https://x")).toBe(false);
  });

  it("T-1676 curl -D 로 개인층 파일을 쓰면 쓰기로 읽는다", () => {
    const command = "curl -D projects/p/memory.md https://x";
    expect(touchesPrivateFileMutation(command)).toBe(true);
    expect(privateFileLooksWritten(command)).toBe(true);
  });
});

/** 숨긴 쓰기 옵션 (T-1691) — 개인층 거부 이유도 변경 신호와 같은 술어로 쓰기를 읽는다. */
describe("T-1691 숨긴 쓰기 옵션 — 개인층 쓰기", () => {
  it.each([
    ["PF-H1", `find ${M} -[d]elete`],
    ["PF-H2", `find ${M} $OPT`],
    ["PF-H2", `find ${M} "$OPT"`],
    ["PF-H3 중괄호", `find ${M} -{delete,y}`],
    ["PF-H4", `sed -[i] s/a/b/ ${M}`],
    ["PF-H4", `sed $FLAG s/a/b/ ${M}`],
    ["PF-H5", `curl -[o] ${M} https://x`],
    ["PF-H5", `curl $O ${M} https://x`],
  ])("T-1691 %s %j → 변경이고 쓰기로 읽는다", (_id, command) => {
    expect(touchesPrivateFileMutation(command)).toBe(true);
    expect(privateFileLooksWritten(command)).toBe(true);
  });

  it("T-1691 PF-H6 파이프라인 안에서도 쓰기로 읽는다", () => {
    expect(privateFileLooksWritten(`find ${M} -[d]elete | head`)).toBe(true);
  });

  it.each([`find ${M} -name '*.md'`, `sed -n p ${M} > /tmp/x`, `cat ${M}; ls $X`, `cat ${M}; find /tmp -[d]elete`])(
    "T-1691 PF-HN %j → 쓰기로 읽지 않는다",
    (command) => {
      expect(privateFileLooksWritten(command)).toBe(false);
    },
  );

  it("T-1691 PF-X1 대본의 $ 도 쓰는 옵션일 수 있다고 본다 — 받아들인 과대 판정(D4)", () => {
    expect(privateFileLooksWritten(`sed -n '$p' ${M}`)).toBe(true);
  });
});

describe("T-1696·T-1705·T-1706 옵션 값·긴 이름·중괄호 — 개인층 쓰기 이유", () => {
  it("T-1696 C1 curl -o <개인층 파일> 은 리다이렉트로 같은 파일에 쓸 때와 같은 쓰기 이유", () => {
    expect(privateFileLooksWritten(`curl -o ${M} https://x`)).toBe(true);
    expect(privateFileLooksWritten(`curl -o ${M} https://x`)).toBe(privateFileLooksWritten(`curl https://x > ${M}`));
  });

  it.each([`sed --in-place s/a/b/ ${M}`, `sed --in-place=.bak s/a/b/ ${M}`, `sed --in s/a/b/ ${M}`])(
    "T-1705 S1~S3 sed 긴 이름 제자리 편집은 sed -i 와 같은 쓰기 이유 — %j",
    (command) => {
      expect(privateFileLooksWritten(command)).toBe(true);
      expect(touchesPrivateFileMutation(command)).toBe(true);
    },
  );

  it("T-1706 B1 find {-delete,} 는 쓰기 이유", () => {
    expect(privateFileLooksWritten(`find ${M} {-delete,}`)).toBe(true);
    expect(privateFileLooksWritten(`find ${M} {-delete,}`)).toBe(privateFileLooksWritten(`find ${M} -delete`));
  });
});

describe("T-1826 TEE 개인 레이어 사유의 tee 읽기", () => {
  it("T-1826 TEE-7 tee 대상만 쓰기 사유 — 파이프 앞에서 읽은 개인 파일은 쓰기 사유가 아니다(거부 자체는 된다)", () => {
    expect(privateFileLooksWritten("sudo tee ~/.sponge/projects/alpha/memory.md")).toBe(true);
    expect(privateFileLooksWritten("cat ~/.sponge/projects/alpha/memory.md | tee /tmp/x")).toBe(false);
    expect(touchesPrivateFileMutation("cat ~/.sponge/projects/alpha/memory.md | tee /tmp/x")).toBe(true);
  });
  it("T-1826 TEE-8 cp 는 파이프 단위 변경 명령으로 남는다", () => {
    expect(touchesPrivateFileMutation("cat ~/.sponge/projects/alpha/memory.md | cp a b")).toBe(true);
  });
});

describe("T-2298 피연산자 읽기를 옮겨도 개인층 사유는 그대로", () => {
  it.each([
    ["PRV-1 대시 낱말을 빼지 않는다", `tee --output-error=${M} /tmp/x`, true],
    ["PRV-1 래퍼 뒤에서도", `env tee --output-error=${M} /tmp/x`, true],
    ["PRV-2 경로 표기", `/usr/bin/tee ${M}`, true],
    ["PRV-2 뒤쪽 피연산자", `env tee /tmp/x ${M}`, true],
    ["PRV-3 입력으로 읽기만", `env tee /tmp/x < ${M}`, false],
    ["PRV-3 tee 가 아닌 명령", `cat --output-error=${M} /tmp/x`, false],
  ])("%s", (_label, command, expected) => {
    expect(privateFileLooksWritten(command)).toBe(expected);
  });
});
