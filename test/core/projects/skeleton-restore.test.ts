import { describe, expect, it } from "vitest";
import {
  planSkeletonRestore,
  renderSkeletonRestoredNotice,
  skeletonRestoreScope,
  takeOutFiles,
  type DeclaredMove,
  type RestorePointEntry,
  type SkeletonAfterState,
  type SkeletonEntryKind,
  type SkeletonFileStamp,
  type SkeletonRestorePlan,
} from "../../../src/core/projects/skeleton-restore.js";
import { RESERVED_ENTRIES } from "../../../src/core/projects/file-contracts.js";
import { PERSONAL_LAYER_ENTRIES } from "../../../src/core/projects/personal-layer.js";
import { fillTemplate } from "../../../src/core/text/template.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";

/**
 * 명령 뒤 뼈대 확인의 판정(T-1741) — 지점 목록과 명령 뒤 관찰만 보고 되돌릴 것을 정한다. 명령 글은 입력에 없다.
 */
const SCOPE = skeletonRestoreScope([]);

function after(gone: readonly string[], homeExists = true): SkeletonAfterState {
  const goneSet = new Set(gone);
  return {
    homeExists,
    kind: (p) => (goneSet.has(p) ? undefined : p.endsWith(".md") ? "file" : "dir"),
    stamp: () => undefined,
  };
}

/** 경로마다 관찰한 종류를 따로 주는 상태(T-1769) — 주지 않은 경로는 `after` 처럼 제자리에 있다. */
function seen(
  kinds: Record<string, SkeletonEntryKind | undefined>,
  stamps: Record<string, SkeletonFileStamp> = {},
): SkeletonAfterState {
  const rest = after([]);
  return { ...rest, kind: (p) => (p in kinds ? kinds[p] : rest.kind(p)), stamp: (p) => stamps[p] };
}

const file = (path: string): RestorePointEntry => ({ path, kind: "file" });
const dir = (path: string): RestorePointEntry => ({ path, kind: "dir" });

describe("skeleton-restore 판정", () => {
  it("C1 아무것도 없어지지 않았으면 빈 계획", () => {
    const entries = [file("memory.md"), dir("memory"), file("memory/logs/a.md"), dir("archive"), file("archive/x.md")];
    expect(planSkeletonRestore(entries, after([]), SCOPE)).toEqual({ folders: [], files: [] });
  });

  it("C2 맨 위 관리 파일 하나가 없어지면 그 파일만", () => {
    const entries = [file("memory.md"), file("todo.md")];
    expect(planSkeletonRestore(entries, after(["todo.md"]), SCOPE)).toEqual({ folders: [], files: ["todo.md"] });
  });

  it("C3 archive 안 파일이 없어졌으면 옮긴 것이어도 되돌린다 (D61)", () => {
    const entries = [dir("archive"), file("archive/a.md")];
    expect(planSkeletonRestore(entries, after(["archive/a.md"]), SCOPE).files).toEqual(["archive/a.md"]);
  });

  it("C4 archive 안 파일을 지우면 되돌린다", () => {
    const entries = [dir("archive"), file("archive/a.md")];
    expect(planSkeletonRestore(entries, after(["archive/a.md"]), SCOPE).files).toEqual(["archive/a.md"]);
  });

  it("C5 사본으로 잡힌 archive 안 파일도 없어지면 되돌린다", () => {
    const entries = [dir("archive"), file("archive/a.md")];
    expect(planSkeletonRestore(entries, after(["archive/a.md"]), SCOPE).files).toEqual(["archive/a.md"]);
  });

  it("C6 일일 로그와 부모 폴더가 함께 없어지면 폴더가 먼저, 파일이 뒤", () => {
    const entries = [dir("memory"), dir("memory/logs"), file("memory/logs/2026-11-01.md")];
    const plan = planSkeletonRestore(entries, after(["memory", "memory/logs", "memory/logs/2026-11-01.md"]), SCOPE);
    expect(plan.folders).toEqual(["memory", "memory/logs"]);
    expect(plan.files).toEqual(["memory/logs/2026-11-01.md"]);
  });

  it("C7 skills 는 폴더만 — 그 아래 파일은 범위에 없다", () => {
    expect(SCOPE.folders.find((f) => f.name === "skills")?.contents).toBe("none");
    const entries = [dir("skills"), file("skills/x/SKILL.md")];
    const plan = planSkeletonRestore(entries, after(["skills", "skills/x/SKILL.md"]), SCOPE);
    expect(plan).toEqual({ folders: ["skills"], files: [] });
  });

  it("C8 사용자가 든 이름은 범위에도 되돌릴 목록에도 없다", () => {
    const scope = skeletonRestoreScope(["STRUCTURE.md", "archive"]);
    expect(scope.files).not.toContain("STRUCTURE.md");
    expect(scope.folders.map((f) => f.name)).not.toContain("archive");
    // 지점이 scope 로 잡으므로 held 항목은 지점 목록에 없다 — 목록에 없는 것은 되돌리지 않는다.
    expect(planSkeletonRestore([file("memory.md")], after(["STRUCTURE.md"]), scope)).toEqual({ folders: [], files: [] });
  });

  it("C9 archive 안 폴더가 폴더째 꺼내지면 폴더와 그 안의 파일을 되돌린다 (D61)", () => {
    const entries = [dir("archive"), dir("archive/2026-10"), file("archive/2026-10/b.md")];
    const plan = planSkeletonRestore(entries, after(["archive/2026-10", "archive/2026-10/b.md"]), SCOPE);
    expect(plan).toEqual({ folders: ["archive/2026-10"], files: ["archive/2026-10/b.md"] });
  });

  it("C10 archive 안에서 없어진 폴더는 빈 것도 되돌린다 (D61)", () => {
    const entries = [dir("archive"), dir("archive/2026-10"), file("archive/2026-10/b.md"), dir("archive/2026-09")];
    const plan = planSkeletonRestore(
      entries,
      after(["archive/2026-10", "archive/2026-10/b.md", "archive/2026-09"]),
      SCOPE,
    );
    expect(plan).toEqual({ folders: ["archive/2026-09", "archive/2026-10"], files: ["archive/2026-10/b.md"] });
  });

  it("MF-1 archive 의 빈 폴더는 부모부터 되돌리고, 폴더만 지키는 skills 아래는 넓어지지 않는다", () => {
    const entries = [dir("archive"), dir("archive/empty/sub"), dir("archive/empty"), dir("skills"), dir("skills/s")];
    const plan = planSkeletonRestore(entries, after(["archive/empty", "archive/empty/sub", "skills/s"]), SCOPE);
    expect(plan).toEqual({ folders: ["archive/empty", "archive/empty/sub"], files: [] });
  });

  it("C11 집 자체가 없으면 빈 계획", () => {
    const entries = [file("memory.md"), dir("memory")];
    expect(planSkeletonRestore(entries, after(["memory.md", "memory"], false), SCOPE)).toEqual({ folders: [], files: [] });
  });

  it("C12 알림은 문구 카탈로그로 한 줄, 아무것도 없으면 빈 문자열", () => {
    const copy = MODEL_COPY.results.skeletonRestoredNotice;
    const line = renderSkeletonRestoredNotice(["memory.md", "memory/logs/a.md"], ["todo.md"]);
    expect(line).toBe(
      fillTemplate(copy.notice, {
        parts: `${fillTemplate(copy.restored, { names: "memory.md, memory/logs/a.md" })}; ${fillTemplate(copy.failed, { names: "todo.md" })}`,
      }),
    );
    expect(line).not.toContain("\n");
    expect(renderSkeletonRestoredNotice([], [])).toBe("");
    const many = renderSkeletonRestoredNotice(["n1.md", "n2.md", "n3.md", "n4.md", "n5.md", "n6.md", "n7.md"], []);
    expect(many).toContain(fillTemplate(copy.more, { count: 2 }));
    expect(many).not.toContain("n6.md");
  });

  it("C13 범위는 RESERVED_ENTRIES·PERSONAL_LAYER_ENTRIES 에서 나온다", () => {
    const names = [...SCOPE.files, ...SCOPE.folders.map((f) => f.name)].sort();
    expect(names).toEqual(RESERVED_ENTRIES.map((e) => e.name).sort());
    for (const entry of PERSONAL_LAYER_ENTRIES.filter((e) => e.kind === "dir")) {
      expect(SCOPE.folders.find((f) => f.name === entry.name)?.contents).toBe("kept");
    }
    for (const entry of RESERVED_ENTRIES.filter((e) => e.movableContents)) {
      expect(SCOPE.folders.find((f) => f.name === entry.name)?.contents).toBe("movable");
    }
  });
});

describe("skeleton-restore 판정 — 종류와 바뀐 내용 (T-1769)", () => {
  it("C14 파일·폴더 자리가 링크면 걷고 되돌린다", () => {
    const filePlan = planSkeletonRestore([file("memory.md")], seen({ "memory.md": "link" }), SCOPE);
    expect(filePlan).toEqual({ folders: [], files: ["memory.md"], links: ["memory.md"] });
    expect(filePlan.blocked).toBeUndefined();
    const dirPlan = planSkeletonRestore([dir("skills")], seen({ skills: "link" }), SCOPE);
    expect(dirPlan).toEqual({ folders: ["skills"], files: [], links: ["skills"] });
    expect(dirPlan.blocked).toBeUndefined();
  });

  it("C15 링크가 된 폴더 아래는 링크 너머에 있어도 없는 것으로 친다", () => {
    const entries = [dir("memory"), dir("memory/logs"), file("memory/logs/a.md")];
    expect(planSkeletonRestore(entries, seen({ memory: "link" }), SCOPE)).toEqual({
      folders: ["memory", "memory/logs"],
      files: ["memory/logs/a.md"],
      links: ["memory"],
    });
    expect(planSkeletonRestore(entries, seen({ "memory/logs": "link" }), SCOPE)).toEqual({
      folders: ["memory/logs"],
      files: ["memory/logs/a.md"],
      links: ["memory/logs"],
    });
  });

  it.each<[RestorePointEntry, SkeletonEntryKind]>([
    [file("memory.md"), "dir"],
    [dir("memory"), "file"],
    [file("memory.md"), "other"],
    [dir("memory"), "other"],
  ])("C16 %o 자리가 %s 면 막힌 것으로만 낸다", (entry, kind) => {
    expect(planSkeletonRestore([entry], seen({ [entry.path]: kind }), SCOPE)).toEqual({
      folders: [],
      files: [],
      blocked: [entry.path],
    });
  });

  it("C17 막힌 폴더의 아래 파일은 따로 세지 않는다", () => {
    const entries = [dir("memory"), ...["a", "b", "c"].map((name) => file(`memory/${name}.md`))];
    expect(planSkeletonRestore(entries, seen({ memory: "file" }), SCOPE)).toEqual({
      folders: [],
      files: [],
      blocked: ["memory"],
    });
  });

  it.each<[string, Record<string, SkeletonEntryKind>, Partial<SkeletonRestorePlan>]>([
    ["자리가 link", { "archive/d/a.md": "link" }, { files: ["archive/d/a.md"], links: ["archive/d/a.md"] }],
    ["자리가 dir", { "archive/d/a.md": "dir" }, { blocked: ["archive/d/a.md"] }],
    ["자리가 other", { "archive/d/a.md": "other" }, { blocked: ["archive/d/a.md"] }],
    ["자리가 file", { "archive/d/a.md": "file" }, {}],
    ["부모가 file", { "archive/d": "file" }, { blocked: ["archive/d"] }],
  ])("C18 없어진 archive 파일은 %s 일 때도 다른 뼈대와 같은 규칙으로 판정한다 (D61)", (_name, kinds, expected) => {
    const entries = [dir("archive"), dir("archive/d"), file("archive/d/a.md")];
    expect(planSkeletonRestore(entries, seen(kinds), SCOPE)).toEqual({ folders: [], files: [], ...expected });
  });

  it("C18 자리가 링크인 archive 파일은 걷고 되돌린다", () => {
    const entries = [dir("archive"), file("archive/a.md")];
    expect(planSkeletonRestore(entries, seen({ "archive/a.md": "link" }), SCOPE)).toEqual({
      folders: [],
      files: ["archive/a.md"],
      links: ["archive/a.md"],
    });
  });

  it("C19 되돌릴 파일 가운데 크기나 수정 시각이 달라진 것만 changed 다", () => {
    const stamp = { size: 4, mtimeMs: 100 };
    const held = (name: string): RestorePointEntry => ({ ...file(`memory/${name}.md`), stamp });
    const entries = [dir("memory"), held("size"), held("mtime"), held("same"), file("memory/copy.md"), held("inplace")];
    const gone = { "memory/size.md": undefined, "memory/mtime.md": undefined, "memory/same.md": undefined, "memory/copy.md": undefined };
    const plan = planSkeletonRestore(
      entries,
      seen(gone, {
        "memory/size.md": { size: 0, mtimeMs: 100 },
        "memory/mtime.md": { size: 4, mtimeMs: 200 },
        "memory/same.md": stamp,
        "memory/copy.md": { size: 0, mtimeMs: 200 },
        "memory/inplace.md": { size: 0, mtimeMs: 200 },
      }),
      SCOPE,
    );
    expect(plan.files).toEqual(["memory/copy.md", "memory/mtime.md", "memory/same.md", "memory/size.md"]);
    expect(plan.changed).toEqual(["memory/mtime.md", "memory/size.md"]);
  });

  it("C20 해당이 없으면 새 목록의 키가 아예 없다", () => {
    const stamp = { size: 4, mtimeMs: 100 };
    const entries = [file("memory.md"), file("todo.md"), dir("archive"), { ...file("archive/a.md"), stamp }];
    for (const gone of [undefined, "todo.md", "archive/a.md"]) {
      const state = seen(gone === undefined ? {} : { [gone]: undefined }, { "archive/a.md": stamp });
      const plan = planSkeletonRestore(entries, state, SCOPE);
      expect(plan.files).toEqual(gone === undefined ? [] : [gone]);
      expect(Object.keys(plan).sort()).toEqual(["files", "folders"]);
    }
  });

  it("C23 takeOutFiles 는 꺼낼 수 있는 폴더 안의 파일만 고른다", () => {
    const files = ["memory.md", "archive/a.md", "archive/2026-10/b.md", "archive2/a.md", "docs/archive/a.md", "memory/logs/a.md"];
    expect(takeOutFiles(files, SCOPE)).toEqual(["archive/a.md", "archive/2026-10/b.md"]);
    expect(takeOutFiles([], SCOPE)).toEqual([]);
    expect(takeOutFiles(files, skeletonRestoreScope(["archive"]))).toEqual([]);
  });

  it("C21 알림의 changed·takeOut 조각은 해당할 때만 — 한 줄, 이름은 조각마다 다섯까지", () => {
    const copy = MODEL_COPY.results.skeletonRestoredNotice;
    const changed = fillTemplate(copy.changed, { names: "memory/a.md" });
    const takeOut = fillTemplate(copy.takeOut, { names: "archive/a.md" });
    const onlyChanged = renderSkeletonRestoredNotice(["x.md"], [], { changed: ["memory/a.md"] });
    expect(onlyChanged).toContain(changed);
    expect(onlyChanged).not.toContain(takeOut);
    const onlyTakeOut = renderSkeletonRestoredNotice(["x.md"], [], { takeOut: ["archive/a.md"] });
    expect(onlyTakeOut).toContain(takeOut);
    expect(onlyTakeOut).not.toContain(changed);
    const both = renderSkeletonRestoredNotice(["x.md"], [], { changed: ["memory/a.md"], takeOut: ["archive/a.md"] });
    expect(both).toContain(changed);
    expect(both).toContain(takeOut);
    expect(both).not.toContain("\n");

    const seven = [1, 2, 3, 4, 5, 6, 7].map((n) => `n${n}.md`);
    const shown = `n1.md, n2.md, n3.md, n4.md, n5.md${fillTemplate(copy.more, { count: 2 })}`;
    const many = renderSkeletonRestoredNotice(["x.md"], [], { changed: seven, takeOut: seven });
    expect(many).toContain(fillTemplate(copy.changed, { names: shown }));
    expect(many).toContain(fillTemplate(copy.takeOut, { names: shown }));
    expect(many).not.toContain("n6.md");

    const plain = renderSkeletonRestoredNotice(["x.md"], []);
    expect(renderSkeletonRestoredNotice(["x.md"], [], { changed: [], takeOut: [] })).toBe(plain);
    expect(plain).not.toContain("no earlier copy");
    expect(plain).not.toContain("the copy you made");
  });

  it("C22 archive 를 되돌린 알림은 사본이 그대로라고 말하고, 내용을 고치라는 말은 archive 밖에만 한다", () => {
    const archived = renderSkeletonRestoredNotice(["archive/a.md"], [], { takeOut: ["archive/a.md"] });
    expect(archived).toContain("the copy you made is still where you put it");
    const other = renderSkeletonRestoredNotice(["memory.md"], []);
    expect(other).not.toContain("the copy you made");
    for (const line of [archived, other]) {
      expect(line).toContain("For entries outside archive/, change their contents instead of moving or deleting them.");
      expect(line.match(/change their contents/gi)).toHaveLength(1);
    }
  });

  it("MG-2 archive 를 되돌린 알림만 move_file 을 안내하고 남은 사본을 먼저 치우라고 말한다", () => {
    const archived = renderSkeletonRestoredNotice(["archive/a.md"], [], { takeOut: ["archive/a.md"] });
    expect(archived).toContain("{{tool:move_file}}");
    expect(archived).toContain("remove that copy first");
    const other = renderSkeletonRestoredNotice(["memory.md"], []);
    expect(other).not.toContain("move_file");
    expect(other).not.toContain("remove that copy first");
  });
});

describe("skeleton-restore 판정 — 명령 중 도구로 꺼낸 것 (T-1776)", () => {
  const out = (path: string, covers: "self" | "tree" = "self"): DeclaredMove => ({ kind: "out", path, covers });
  const into = (path: string): DeclaredMove => ({ kind: "in", path });
  const plan = (entries: readonly RestorePointEntry[], gone: readonly string[], moves?: readonly DeclaredMove[]) =>
    planSkeletonRestore(entries, after(gone), SCOPE, moves);
  /** 지점의 모든 항목이 없어진 것으로 본다. */
  const allGone = (entries: readonly RestorePointEntry[], moves?: readonly DeclaredMove[]) =>
    plan(entries, entries.map((entry) => entry.path), moves);

  it("AT-P1 알린 파일만 빼고 형제는 되돌린다", () => {
    const entries = [dir("archive"), file("archive/a.md"), file("archive/b.md")];
    const moved = plan(entries, ["archive/a.md", "archive/b.md"], [out("archive/a.md")]);
    expect(moved).toEqual({ folders: [], files: ["archive/b.md"] });
  });

  it("AT-P2 알린 파일의 상위 폴더는 빼지 않는다", () => {
    const entries = [dir("archive"), dir("archive/D"), file("archive/D/a.md")];
    expect(plan(entries, ["archive/D", "archive/D/a.md"], [out("archive/D/a.md")])).toEqual({
      folders: ["archive/D"],
      files: [],
    });
  });

  it("AT-P3 옮긴 폴더는 아래 전부를 빼고, 앞부분만 같은 이름은 빼지 않는다", () => {
    const entries = [dir("archive/D"), dir("archive/D/s"), file("archive/D/s/a.md"), dir("archive/D2"), file("archive/D2/b.md")];
    expect(allGone(entries, [out("archive/D", "tree")])).toEqual({
      folders: ["archive/D2"],
      files: ["archive/D2/b.md"],
    });
  });

  it("AT-P4 치운 빈 폴더는 그 안에서 없어진 파일을 덮지 않는다", () => {
    const entries = [dir("archive"), dir("archive/D"), file("archive/D/a.md"), file("archive/D/b.md")];
    const gone = ["archive/D", "archive/D/a.md", "archive/D/b.md"];
    expect(plan(entries, gone, [out("archive/D/a.md"), out("archive/D")]).files).toEqual(["archive/D/b.md"]);
  });

  it.each<[DeclaredMove, RestorePointEntry[]]>([
    [out("archive", "tree"), [dir("archive"), file("archive/a.md")]],
    [out("memory", "tree"), [dir("memory"), dir("memory/logs"), file("memory/logs/x.md")]],
    [out("memory/logs/x.md"), [dir("memory"), dir("memory/logs"), file("memory/logs/x.md")]],
    [out("memory.md"), [file("memory.md")]],
    [out("skills", "tree"), [dir("skills")]],
  ])("WM-03 AT-P5 꺼낼 수 없는 것의 알림은 무시한다 — %o", (move, entries) => {
    const without = allGone(entries);
    expect(without.folders.length + without.files.length).toBeGreaterThan(0);
    expect(allGone(entries, [move])).toEqual(without);
  });

  it("WM-03 AT-P6 다른 폴더 안의 archive 라는 이름은 무시한다", () => {
    const entries = [dir("archive"), file("archive/a.md"), dir("memory"), dir("memory/archive"), file("memory/archive/a.md")];
    const without = allGone(entries);
    expect(without.files).toEqual(["archive/a.md", "memory/archive/a.md"]);
    expect(allGone(entries, [out("docs/archive/a.md"), out("memory/archive", "tree")])).toEqual(without);
  });

  it.each<SkeletonEntryKind>(["link", "dir"])("AT-P7 알린 자리에 %s 가 있어도 되돌리거나 막혔다고 하지 않는다", (kind) => {
    const entries = [dir("archive"), file("archive/a.md"), file("archive/b.md")];
    const state = seen({ "archive/a.md": kind, "archive/b.md": kind });
    const result = planSkeletonRestore(entries, state, SCOPE, [out("archive/a.md")]);
    expect(JSON.stringify(result)).not.toContain("archive/a.md");
    expect(result).toEqual(
      planSkeletonRestore([dir("archive"), file("archive/b.md")], seen({ "archive/b.md": kind }), SCOPE),
    );
  });

  it.each<[string, DeclaredMove[], string[]]>([
    ["나갔다 들어옴", [out("archive/a.md"), into("archive/a.md")], ["archive/a.md"]],
    ["다시 나감", [out("archive/a.md"), into("archive/a.md"), out("archive/a.md")], []],
  ])("AT-P8 마지막 알림이 정한다 — %s", (_name, moves, files) => {
    expect(plan([dir("archive"), file("archive/a.md")], ["archive/a.md"], moves).files).toEqual(files);
  });

  it("AT-P9 폴더로 나간 뒤 들어온 경로와 그 아래만 다시 되돌린다", () => {
    const entries = [dir("archive/D"), dir("archive/D/x"), file("archive/D/x/1.md"), file("archive/D/y.md")];
    const result = allGone(entries, [out("archive/D", "tree"), into("archive/D/x")]);
    expect(result.files).toEqual(["archive/D/x/1.md"]);
  });

  it.each<["NFC" | "NFD", "NFC" | "NFD"]>([
    ["NFD", "NFC"],
    ["NFC", "NFD"],
  ])("AT-P10 지점이 %s, 알림이 %s 여도 같은 경로다", (held, told) => {
    const name = "archive/회의록.md";
    const entries = [dir("archive"), file(name.normalize(held))];
    const gone = [name.normalize(held)];
    expect(name.normalize("NFD")).not.toBe(name.normalize("NFC"));
    expect(plan(entries, gone, [out(name.normalize(told))]).files).toEqual([]);
    expect(plan(entries, gone, [out(name.normalize(held)), into(name.normalize(told))]).files).toEqual(gone);
  });

  it("AT-P11 대소문자가 다르면 다른 경로다", () => {
    expect(plan([dir("archive"), file("archive/A.md")], ["archive/A.md"], [out("archive/a.md")]).files).toEqual([
      "archive/A.md",
    ]);
  });

  it("AT-P12 알림이 없으면 지금과 같다", () => {
    const entries = [dir("archive"), dir("archive/2026-10"), file("archive/2026-10/b.md"), dir("archive/2026-09")];
    const gone = ["archive/2026-10", "archive/2026-10/b.md", "archive/2026-09"];
    const expected = { folders: ["archive/2026-09", "archive/2026-10"], files: ["archive/2026-10/b.md"] };
    expect(plan(entries, gone)).toEqual(expected);
    expect(plan(entries, gone, [])).toEqual(expected);
  });
});
