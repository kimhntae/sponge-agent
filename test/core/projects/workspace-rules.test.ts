import { describe, expect, it } from "vitest";
import {
  classifySkeletonRemoval,
  isCaseVariantTopLevelWrite,
  isStrayTopLevelWrite,
  newStrayTopLevelFiles,
  renderStrayFileNotice,
} from "../../../src/core/projects/workspace-rules.js";

const home = "/home/u/.sponge/projects/daily";

describe("WM-03 집 바로 아래의 파일 쓰기 판정", () => {
  it.each([
    [`${home}/notes.md`],
    [`${home}/project.json`],
    [`${home}/CLAUDE.md`],
    [`${home}/a/../b.md`],
  ])("T-K3-1 WM-03 %s 는 바로 아래의 파일이라 거부 대상이다", (target) => {
    expect(isStrayTopLevelWrite(target, home)).toBe(true);
  });

  it.each([
    [`${home}/주식/notes.md`],
    [`${home}/new-folder/a.md`],
    [`${home}/./주식/a.md`],
    [`${home}/PROJECT.md`],
    [`${home}/STRUCTURE.md`],
    [`${home}/todo.md`],
    [`${home}/memory.md`],
    [`${home}/.gitignore`],
    [`${home}/.claude/settings.json`],
    [`${home}/memory/2026-10-11.md`],
    [`${home}/skills/.pending/x/SKILL.md`],
    ["/tmp/x.md"],
    ["/home/u/.sponge/projects/x.md"],
    // 승인받은 밖의 폴더가 우연히 같은 모양이어도 이 판정의 대상이 아니다 — 집의 실제 경로로만 본다.
    ["/home/u/projects/foo/a.txt"],
  ])("T-K3-3 WM-03 %s 는 대상이 아니다", (target) => {
    expect(isStrayTopLevelWrite(target, home)).toBe(false);
  });
});

describe("WM-03 셸이 바로 아래에 만든 파일 알림", () => {
  it("T-K3-12 새로 생긴 파일만 알린다 — sponge의 파일과 점 파일은 뺀다", () => {
    expect(
      newStrayTopLevelFiles(["PROJECT.md", "old.md"], ["PROJECT.md", "old.md", "stray.md", ".tmp", "STRUCTURE.md"]),
    ).toEqual(["stray.md"]);
  });

  it("T-K3-14 전부터 있던 파일·지워진 파일은 알리지 않는다", () => {
    expect(newStrayTopLevelFiles(["stray.md"], ["stray.md"])).toEqual([]);
    expect(newStrayTopLevelFiles(["stray.md"], [])).toEqual([]);
  });

  it("알림 문장에 파일 이름과 해야 할 일이 있다", () => {
    const notice = renderStrayFileNotice(["stray.md"]);
    expect(notice).toContain("stray.md");
    expect(notice).toContain("STRUCTURE.md");
  });
});

describe("WM-03 셸의 뼈대 이동·삭제 판정", () => {
  it.each([
    ["mv memory/2026-10-01.md memory/archive/", "daily-log"],
    ["rm memory/2026-10-01.md", "daily-log"],
    ["rm -f memory/2026-10-01.md", "daily-log"],
    ["rm -rf memory", "daily-log"],
    ["rmdir memory/archive", "daily-log"],
    ["mv ./memory/2026-10-01.md /tmp/", "daily-log"],
    [`mv ${home}/memory/x.md /tmp/`, "daily-log"],
    ["mv ~/.sponge/projects/daily/memory/x.md /tmp/", "daily-log"],
    ["mv 초안.md memory/", "daily-log"],
    ["unlink memory.md", "reserved"],
    ["mv PROJECT.md a", "reserved"],
    ["mv STRUCTURE.md 구조.md", "reserved"],
    ["rm todo.md", "reserved"],
    ["rm memory.md", "reserved"],
    ["mv skills/foo skills/bar", "reserved"],
    ["rm -r skills/foo", "reserved"],
    ["ls && mv todo.md x", "reserved"],
    ["mv todo.md x ; echo done", "reserved"],
    ["cat list | xargs rm todo.md", "reserved"],
    ["/bin/mv todo.md /tmp", "reserved"],
    ['mv "todo.md" x', "reserved"],
    ["cd memory && mv 2026-10-01.md archive/", "daily-log"],
    ["F=memory/a.md; rm $F", "daily-log"],
    ["mv memory/logs/2026-10-17.md memory/archive/", "daily-log"],
    ["rm -rf memory/logs", "daily-log"],
    ["rm memory/summary/2026-10-17.md", "daily-log"],
    ["mv memory/summary/2026-10-17.md /tmp/", "daily-log"],
  ])("T-K4-1 WM-03 거부: %s", (command, kind) => {
    expect(classifySkeletonRemoval(command, home)).toBe(kind);
  });

  it.each([
    ["cat memory/2026-10-01.md"],
    ["ls memory/"],
    ["ls -la"],
    ["grep x memory.md"],
    ["grep rm memory.md"],
    ["head todo.md"],
    ["wc -l PROJECT.md STRUCTURE.md"],
    ["mv 주식/memory.md 주식/memory.old.md"],
    ["rm 주식/todo.md"],
    ["mv a.txt 주식/PROJECT.md.bak"],
    ["mv 주식/a.md 주식/b.md"],
    ["rm 주식/tmp.txt"],
    ["rm -rf node_modules"],
    ["rm todo.md.bak"],
    ["mkdir -p 리서치 && mv 주식/초안.md 리서치/"],
    ["echo x >> memory/2026-10-01.md"],
    ["sed -i s/a/b/ todo.md"],
    ["cp memory.md 주식/backup.md"],
    ["echo '| 리서치/ | 조사 | |' >> STRUCTURE.md"],
    ["find 주식 -name '*.tmp' -exec rm {} +"],
    ["python3 scripts/summarize.py memory/2026-10-01.md"],
    ["rm /home/u/projects/foo/skills.txt"],
  ])("T-K4-5 WM-03 허용: %s", (command) => {
    expect(classifySkeletonRemoval(command, home)).toBeNull();
  });

  // T-698 전에는 허용이던 행 — 따옴표 안 셸 텍스트를 다시 읽어(`sh -c "rm memory.md"` 와 구별할 수 없다) 더 엄격해졌다.
  it.each([
    ['echo "mv memory/x"', "daily-log"],
    ['git commit -m "rm memory.md 정리"', "reserved"],
  ])("T-698 WM-03 따옴표 안의 이동·삭제 명령도 거부: %s", (command, kind) => {
    expect(classifySkeletonRemoval(command, home)).toBe(kind);
  });

  // 알려진 한계 — 명령 문자열에 경로가 드러나지 않으면 못 잡는다(명세 WM-03 "알려진 한계").
  // 통과한다는 사실을 고정해 둔다: 나중에 설명 없이 달라지면 이 테스트가 알린다.
  it.each([
    // 영속 셸이라 앞선 호출에서 `cd memory` 한 뒤의 명령에는 뼈대 경로가 없다.
    ["mv 2026-10-01.md archive/"],
    ["rm mem*/a.md"],
    ["git rm todo.md"],
    ["find memory -name '*.md' -delete"],
  ])(
    "T-K4-11 알려진 한계 — 잡지 못한다: %s",
    (command) => {
      expect(classifySkeletonRemoval(command, home)).toBeNull();
    },
  );

  it("집 경로를 모르는 조립에서도 상대 경로·배치 모양의 절대 경로는 잡는다", () => {
    expect(classifySkeletonRemoval("rm todo.md")).toBe("reserved");
    expect(classifySkeletonRemoval("mv /data/projects/daily/memory/a.md /tmp")).toBe("daily-log");
  });
});

describe("WM-03 관리 파일 이름의 대소문자 변형 판정", () => {
  it.each([
    ["C1", `${home}/structure.md`],
    ["C2", `${home}/Structure.md`],
    ["C3", `${home}/STRUCTURE.MD`],
    ["C4", `${home}/project.md`],
    ["C5", `${home}/Todo.md`],
    ["C5", `${home}/TODO.md`],
    ["C6", `${home}/MEMORY.md`],
    ["C6", `${home}/Memory.md`],
  ])("%s WM-03 %s 는 관리 파일의 대소문자 변형이다 — 거부 대상(stray)이기도 하다", (_id, target) => {
    expect(isCaseVariantTopLevelWrite(target, home)).toBe(true);
    expect(isStrayTopLevelWrite(target, home)).toBe(true);
  });

  it.each([
    ["C7", `${home}/STRUCTURE.md`],
    ["C7", `${home}/PROJECT.md`],
    ["C7", `${home}/todo.md`],
    ["C7", `${home}/memory.md`],
    ["C8", `${home}/.Structure.md`],
    ["C8", `${home}/.gitignore`],
    ["C9", `${home}/notes.md`],
    ["C9", `${home}/foo.txt`],
    ["C10", `${home}/docs/structure.md`],
    ["C10", `${home}/memory/Memory.md`],
    ["C11", "/tmp/structure.md"],
    ["C11", "/home/u/.sponge/projects/other/structure.md"],
    ["C12", `${home}/structure.md.bak`],
    ["C12", `${home}/my-structure.md`],
  ])("%s WM-03 %s 는 변형이 아니다", (_id, target) => {
    expect(isCaseVariantTopLevelWrite(target, home)).toBe(false);
  });
});

describe("WM-03 셸의 보관 폴더 이동·삭제 판정 (run 20261014_project-structure-review §5 C3·C4·C7)", () => {
  it.each([
    "mv archive old",
    "rm -rf archive",
    "rmdir archive",
    "mv ./archive/ x",
    "mv archive/ old/",
    "rm -r ./archive",
    `rm -rf ${home}/archive`,
    `mv ${home}/archive ${home}/old`,
    "cd . && rm -rf archive",
  ])("WM-03 C3 보관 폴더는 옮기거나 지울 수 없다 — %s", (command) => {
    expect(classifySkeletonRemoval(command, home)).toBe("reserved");
  });

  it.each([
    "mv archive/2026-10-19/a.txt docs/a.txt",
    "rm notes/archive.md",
    "mv my-archive x",
    "rm -rf docs/archive",
    "mv archive/2026-10-19/docs docs-restored",
    "ls archive",
    "cp -r archive backup",
    "mv archive.zip docs/",
    "mv old.txt archive/",
  ])("C4 보관된 파일을 꺼내는 길과 이름이 비슷한 경로는 막지 않는다 — %s", (command) => {
    expect(classifySkeletonRemoval(command, home)).toBeNull();
  });

  it("C7 대소문자만 다른 Archive 의 판정은 기존 뼈대 폴더(skills)의 대소문자 판정과 같다", () => {
    expect(classifySkeletonRemoval("rm -rf Archive", home)).toBe(classifySkeletonRemoval("rm -rf Skills", home));
    expect(classifySkeletonRemoval("mv ARCHIVE x", home)).toBe(classifySkeletonRemoval("mv SKILLS x", home));
  });
});

describe("WM-03·WM-04 셸의 보관 폴더 안 파일 삭제 판정 (run 20261016_archive-delete-guard §5 AD-S)", () => {
  it.each([
    "rm archive/2026-10-19/a.txt",
    "rm ./archive/2026-10-19/a.txt",
    `rm ${home}/archive/2026-10-19/a.txt`,
    "rmdir archive/2026-10-19",
    "unlink archive/2026-10-19/a.txt",
  ])("WM-04 AD-S1~S3 보관된 파일의 삭제는 거부된다 — %s", (command) => {
    expect(classifySkeletonRemoval(command, home)).toBe("archive-content");
  });

  it.each([
    "rm archive/2026-10-19/a.txt",
    "rmdir archive/2026-10-19",
    "unlink archive/2026-10-19/a.txt",
    "rm /x/.sponge/projects/p/archive/2026-10-19/a.txt",
  ])("WM-04 AD-S4 집 경로를 모르는 조립에서도 상대·배치 모양 절대 경로는 잡는다 — %s", (command) => {
    expect(classifySkeletonRemoval(command)).toBe("archive-content");
  });

  it.each(["rm archive", "rm archive/", "rm ./archive"])("WM-03 AD-S6 보관 폴더 자신의 옵션 없는 삭제도 거부된다 — %s", (command) => {
    expect(classifySkeletonRemoval(command, home)).toBe("reserved");
  });

  it.each([
    "mv archive/2026-10-19/a.txt docs/a.txt",
    "mv archive/2026-10-19/docs docs-restored",
    "mv ./archive/2026-10-19/a.txt .",
  ])("AD-S7 꺼내기는 반드시 통과한다 — %s", (command) => {
    expect(classifySkeletonRemoval(command, home)).toBeNull();
  });

  it.each([
    "mv old.txt archive/",
    "mv archive/2026-10-19/a.txt archive/2026-10-20/a.txt",
    "ls archive",
    "cat archive/2026-10-19/a.txt",
    "cp -r archive backup",
    "echo x >> archive/2026-10-19/a.txt",
  ])("WM-03 AD-S8 넣기·안에서 이동·읽기·내용 수정은 막지 않는다 — %s", (command) => {
    expect(classifySkeletonRemoval(command, home)).toBeNull();
  });

  it.each([
    "rm notes/archive.md",
    "rm docs/archive/a.md",
    "rm archive2/a.md",
    "rm my-archive/a.md",
    "rm archive.zip",
    "rm -rf docs/archive",
  ])("AD-S9 이름만 비슷한 경로는 막지 않는다 — %s", (command) => {
    expect(classifySkeletonRemoval(command, home)).toBeNull();
  });

  it("AD-S10 memory/ 아래 어느 하위 폴더의 파일도 daily-log 로 남는다", () => {
    expect(classifySkeletonRemoval("rm memory/archive/2026-01-01.md", home)).toBe("daily-log");
  });

  it.each([
    "mv memory/distill/2026-10-18-090507.md docs/",
    "rm memory/distill/2026-10-18-090507.md",
    "mv memory/distill old",
    "mv memory/logs/2026-10-17.md docs/",
  ])("WM-03 소유자 셸도 memory/distill/·memory/logs/ 를 옮기거나 지우지 못한다 — %s", (command) => {
    expect(classifySkeletonRemoval(command, home)).toBe("daily-log");
  });

  it("WM-03 AD-S11 cd 로 보관 폴더에 들어가 지우는 명령은 이번 변경 전부터 reserved 다 — 풀리면 안 된다", () => {
    expect(classifySkeletonRemoval("cd archive && rm 2026-10-19/a.txt", home)).toBe("reserved");
  });

  it("WM-04 AD-S12 cd 로 보관 안쪽 폴더에 들어가 지우는 명령도 거부된다", () => {
    expect(classifySkeletonRemoval("cd archive/2026-10-19 && rm a.txt", home)).toBe("archive-content");
  });

  it("AD-S13 (한계 고정) 앞선 호출의 cd 뒤 명령에 보관 경로가 없으면 못 잡는다 — WM-03 알려진 한계", () => {
    expect(classifySkeletonRemoval("rm 2026-10-19/a.txt", home)).toBeNull();
  });

  it.each([
    "mv archive/2026-10-19/a.txt docs/ && rm tmp.txt",
    "rm tmp.txt && ls archive/2026-10-19",
  ])("AD-S14 (과잉 일치 고정) 삭제 명령과 보관 안쪽 경로가 한 명령에 함께 있으면 거부된다 — 안전한 방향 — %s", (command) => {
    expect(classifySkeletonRemoval(command, home)).toBe("archive-content");
  });

  it("WM-04 AD-S15 대소문자만 다른 Archive 도 셸에서는 기존 토큰 정규식처럼 대소문자를 무시한다 (D6)", () => {
    expect(classifySkeletonRemoval("rm Archive/2026-10-19/a.txt", home)).toBe("archive-content");
  });
});

describe("WM-03 T-1277 표기 변형도 뼈대 이동·삭제로 판정", () => {
  it.each([
    ["rm memory//2026-10-01.md", "daily-log"],
    ["mv ./memory//logs/x.md /tmp/", "daily-log"],
    ["rm .//memory.md", "reserved"],
    ["rm ././todo.md", "reserved"],
    ["mv /home/u/.sponge/projects//daily/memory/x.md /tmp/", "daily-log"],
    ["mv ~/.sponge/projects/./daily/memory/x.md /tmp/", "daily-log"],
    [`mv ${home}//PROJECT.md a`, "reserved"],
    ["rm -r skills/./foo", "reserved"],
    ["mv skills//foo skills/bar", "reserved"],
  ])("WR-1~7 거부: %s", (command, kind) => {
    expect(classifySkeletonRemoval(command, home)).toBe(kind);
  });

  it("WR-8 집을 모를 때도", () => {
    expect(classifySkeletonRemoval("mv /data/projects//daily/memory/a.md /tmp")).toBe("daily-log");
    expect(classifySkeletonRemoval("rm .//todo.md")).toBe("reserved");
  });

  it.each(["rm memoryx//a.md", "rm notes//todo.md.bak"])("WR-N1 무관 이름: %s", (command) => {
    expect(classifySkeletonRemoval(command, home)).toBeNull();
  });
});

describe("T-1431 classifySkeletonRemoval — 이 집의 held 이름은 뼈대가 아니다", () => {
  const held = ["STRUCTURE.md"];

  it("S1 held 를 빈 목록으로 넘기면 held 미지정과 같은 답", () => {
    for (const command of ["rm STRUCTURE.md", "mv memory/2026-10-01.md old/", "rm todo.md", `rm ${home}/PROJECT.md`, "rm projects/x/memory", "ls"]) {
      expect(classifySkeletonRemoval(command, home, [])).toBe(classifySkeletonRemoval(command, home));
    }
  });
  it("S2 WM-03 PM-02 held 이름의 셸 이동·삭제는 뼈대 거부가 아니다", () => {
    for (const command of ["mv STRUCTURE.md notes/", "rm -r STRUCTURE.md", `mv ${home}/STRUCTURE.md x`, "rm STRUCTURE.md/a.md", "rm Structure.md"]) {
      expect(classifySkeletonRemoval(command, home, held)).toBeNull();
    }
  });
  it("S3 held 를 넘겨도 held 아닌 뼈대는 지금 분류 그대로", () => {
    expect(classifySkeletonRemoval("mv PROJECT.md x", home, held)).toBe("reserved");
    expect(classifySkeletonRemoval("mv memory/2026-10-01.md old/", home, held)).toBe("daily-log");
    expect(classifySkeletonRemoval("rm STRUCTURE.md todo.md", home, held)).toBe("reserved");
  });
  it("S4 다른 프로젝트의 절대 형식은 그대로 거부", () => {
    expect(classifySkeletonRemoval("rm projects/q/STRUCTURE.md", home, held)).toBe("reserved");
    expect(classifySkeletonRemoval("rm ~/.sponge/projects/q/STRUCTURE.md", home, held)).toBe("reserved");
  });
  it("S5 자기 이름이라도 projects/<x>/ 형식은 모르면 막는다", () => {
    expect(classifySkeletonRemoval("rm projects/daily/STRUCTURE.md", home, held)).toBe("reserved");
  });
});

describe("WM-03 T-1738 셸 중괄호 갈래 안의 뼈대 이동·삭제 판정", () => {
  it.each([
    ["B1", "rm -rf {x,memory}", "rm -rf x memory", "daily-log"],
    ["B2", "mv {memory,y} /tmp", "mv memory y /tmp", "daily-log"],
    ["B3", "rm -rf ./{memory,a}", "rm -rf ./memory ./a", "daily-log"],
    ["B4", "rm {x,memory}/2026-10-01.md", "rm x/2026-10-01.md memory/2026-10-01.md", "daily-log"],
    ["B5", "rm {todo,x}.md", "rm todo.md x.md", "reserved"],
    ["B6", "mv {PROJECT,a}.md b", "mv PROJECT.md a.md b", "reserved"],
    ["B7", "rm -rf {a,{b,memory}}", "rm -rf a b memory", "daily-log"],
    ["B8", "ls && rm -rf {x,skills}", "ls && rm -rf x skills", "reserved"],
    ["B9", "rmdir {a,memory/archive}", "rmdir a memory/archive", "daily-log"],
  ] as const)("%s 갈래 안의 뼈대 이름 `%s` 는 손으로 펼친 글과 같이 거부된다", (_id, braced, expanded, kind) => {
    expect(classifySkeletonRemoval(braced, home)).toBe(kind);
    expect(classifySkeletonRemoval(braced, home)).toBe(classifySkeletonRemoval(expanded, home));
  });

  it("E1 스펙의 예 `rm -rf ./{daily,a}` 는 손으로 펼친 글과 같은 판정이다 — daily 는 뼈대 이름이 아니다", () => {
    expect(classifySkeletonRemoval("rm -rf ./{daily,a}", home)).toBe(classifySkeletonRemoval("rm -rf ./daily ./a", home));
    expect(classifySkeletonRemoval("rm -rf ./{daily,a}", home)).toBeNull();
  });

  it.each([
    ["A1", "rm -rf {a,b}"],
    ["A2", "rm -rf node_modules/{a,b}"],
    ["A3", "mv {a,b}.txt 주식/"],
    ["A4", "rm 주식/{todo,x}.md"],
    ["A5", "cat {memory,todo}.md"],
    ["A6", "echo x >> {memory/2026-10-01.md,y}"],
  ])("%s 갈래가 뼈대 밖만 가리키거나 삭제·이동이 아닌 `%s` 는 지금처럼 통과한다", (_id, command) => {
    expect(classifySkeletonRemoval(command, home)).toBeNull();
  });

  it("A7 held 이름은 펼친 글에서도 뼈대가 아니다", () => {
    const held = ["STRUCTURE.md"];
    for (const command of ["rm -r {STRUCTURE,zz}.md", "mv {STRUCTURE.md,zz} notes/"]) {
      expect(classifySkeletonRemoval(command, home, held)).toBeNull();
      expect(classifySkeletonRemoval(command, home)).toBe("reserved");
    }
  });

  it("C1 C2 원래 글의 판정이 있으면 그 판정이 먼저다", () => {
    expect(classifySkeletonRemoval("rm todo.md {x,memory}", home)).toBe("reserved");
    expect(classifySkeletonRemoval("rm memory/a.md {todo,x}.md", home)).toBe("daily-log");
  });

  it("C3 같은 입력은 같은 판정이다", () => {
    for (const command of ["rm -rf {x,memory}", "rm todo.md {x,memory}"]) {
      expect(classifySkeletonRemoval(command, home)).toBe(classifySkeletonRemoval(command, home));
    }
  });

  it("D1 한계 고정 — 펼침 상한을 넘으면 원래 글만 읽는다", () => {
    expect(classifySkeletonRemoval(`rm -rf ${"{a,b}".repeat(9)}{x,memory}`, home)).toBeNull();
  });

  it("D2 상한을 넘어도 원래 글이 잡는 뼈대는 그대로 거부된다", () => {
    expect(classifySkeletonRemoval(`rm -rf memory ${"{a,b}".repeat(9)}`, home)).toBe("daily-log");
  });

  it("D3 D4 순서 표현은 펼치지 않는다 — 원래 글의 판정 그대로", () => {
    expect(classifySkeletonRemoval("rm -rf {a..c}", home)).toBeNull();
    expect(classifySkeletonRemoval("rm -rf memory {a..c}", home)).toBe("daily-log");
  });

  it("D5 집을 모르는 조립에서도 같은 순서다", () => {
    expect(classifySkeletonRemoval("rm {todo,x}.md")).toBe("reserved");
  });
});
