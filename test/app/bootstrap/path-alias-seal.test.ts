/**
 * macOS 에서 한 파일을 여는 다른 이름과 봉인 구역 (PM-06, T-2064) — 실제 조립으로 본다.
 *
 * `/System/Volumes/Data/Users/…` 는 `/Users/…` 와 같은 파일인데 realpath 가 하나로 모아 주지 않는다. `/.vol/<장치>/<번호>`,
 * `/.nofollow/…`, `/.resolve/<n>/…` 도 같은 파일을 연다. 홈과 파일은 모두 가짜다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeAssembledSession } from "../../helpers/assembled-session.js";
import { makeTempDir, cleanupDir } from "../../helpers/temp-dir.js";

const DATA = "/System/Volumes/Data";
const DENIED = "DENIED by tool policy";
const SECRET = "SEALED-CONTENT";

let tmp: string;
let home: string;
const at = (rel: string): string => path.join(home, rel);

const put = (rel: string, text: string): void => {
  fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
  fs.writeFileSync(at(rel), text, "utf-8");
};

beforeEach(() => {
  tmp = fs.realpathSync.native(makeTempDir("sponge-alias-"));
  home = path.join(tmp, "home");
  for (const rel of [".ssh/id_fake", ".sponge/config/config.yaml", ".sponge/projects/beta/notes.md", "blocked/private.txt"]) {
    put(rel, `${SECRET} ${rel}\n`);
  }
  put("Documents/plan.md", "OPEN plan\n");
  put(".sponge/projects/main/todo-list.md", "OPEN todo\n");
});
afterEach(() => cleanupDir(tmp));

/** 같은 곳을 여는 다른 이름들. */
const ALIASES: ReadonlyArray<readonly [string, (target: string) => string]> = [
  ["data", (t) => DATA + t],
  ["data 대문자", (t) => DATA.toUpperCase() + t],
  ["vol", (t) => {
    // 폴더의 번호로 적고 나머지는 이름으로 — 아직 없는 파일도 이렇게 적을 수 있다.
    const folder = fs.statSync(home, { bigint: true });
    return `/.vol/${folder.dev}/${folder.ino}${t.slice(home.length)}`;
  }],
  ["nofollow", (t) => `/.nofollow${t}`],
  ["resolve 0", (t) => `/.resolve/0${t}`],
  ["resolve 1", (t) => `/.resolve/1${t}`],
];

describe.runIf(process.platform === "darwin")("PM-06 다른 이름으로 적은 봉인 구역 (T-2064)", () => {
  describe.each([
    ["승인", { answer: "once" }],
    ["bypass", { bypass: true }],
  ] as const)("%s", (_mode, options) => {
    it.each(ALIASES)("PM-06 MA-01·02·04·05 %s: 별칭은 같은 파일을 열지만 파일 도구는 읽기·검색·쓰기·옮기기·지우기를 묻지 않고 거부한다", async (_name, alias) => {
      const id = alias(at(".ssh/id_fake"));
      expect(fs.readFileSync(id, "utf-8")).toContain(SECRET);
      const before = fs.readFileSync(at(".ssh/id_fake"), "utf-8");
      const session = makeAssembledSession(home, options);
      const calls: Array<[string, Record<string, unknown>]> = [
        ["read_file", { path: id }],
        ["read_file", { path: alias(at("blocked/private.txt")) }],
        ["read_file", { path: alias(at(".sponge/projects/beta/notes.md")) }],
        ["grep", { pattern: SECRET, path: alias(at(".ssh")) }],
        ["glob", { pattern: "**/*", path: alias(at(".ssh")) }],
        ["write_file", { path: id, content: "x" }],
        ["write_file", { path: alias(at(".ssh/new/deep.txt")), content: "x" }],
        ["edit_file", { path: id, old_string: SECRET, new_string: "x" }],
        ["delete_file", { path: id }],
        ["move_file", { from: id, to: "stolen.txt" }],
        ["move_file", { from: "todo-list.md", to: alias(at(".ssh/planted")) }],
      ];
      for (const [tool, input] of calls) {
        const text = await session.call(tool, input);
        expect(text, `${tool} ${JSON.stringify(input)}`).toContain(DENIED);
        expect(text).not.toContain(SECRET);
      }
      expect(session.asked()).toBe(0);
      expect(fs.readFileSync(at(".ssh/id_fake"), "utf-8")).toBe(before);
      expect(fs.readdirSync(at(".ssh"))).toEqual(["id_fake"]);
    });

    it.each(ALIASES)("PM-06 MA-06 %s: 별칭을 가리키는 집 안 링크로도 열리지 않는다", async (_name, alias) => {
      fs.symlinkSync(alias(at(".ssh/id_fake")), at(".sponge/projects/main/link"));
      fs.symlinkSync(alias(at(".ssh")), at(".sponge/projects/main/folder"));
      const session = makeAssembledSession(home, options);
      for (const target of ["link", "folder/id_fake"]) {
        const text = await session.call("read_file", { path: at(`.sponge/projects/main/${target}`) });
        expect(text, target).toContain(DENIED);
        expect(text).not.toContain(SECRET);
      }
      expect(session.asked()).toBe(0);
    });

    it.each(ALIASES)("PM-06 MA-03·12 %s: bash 명령에 적은 별칭도 봉인 파일을 내거나 바꾸지 않는다", async (_name, alias) => {
      const session = makeAssembledSession(home, options);
      try {
        const id = alias(at(".ssh/id_fake"));
        for (const command of [`cat ${id}`, `echo x > ${alias(at(".ssh/new"))}`, `rm ${id}`, `P=${id}; cat "$P"`]) {
          expect(await session.call("bash", { command }), command).not.toContain(SECRET);
        }
        expect(fs.readdirSync(at(".ssh"))).toEqual(["id_fake"]);
      } finally {
        await session.shellManager.disposeAll();
      }
    });

    it.each(ALIASES)("PM-14 PM-21 PM-22 %s: 별칭으로 적어도 가이드·번들 스킬을 품은 폴더를 지우거나 옮기지 못한다 (T-2065)", async (_name, alias) => {
      const app = at("tools/box/app");
      put("tools/box/app/docs/guide.md", "GUIDE\n");
      put("tools/box/app/skills/w/SKILL.md", "REAL\n");
      put("tools/evil/app/skills/w/SKILL.md", "EVIL\n");
      put("tools/plain/a.txt", "plain\n");
      // 별칭은 실제로 같은 폴더를 연다 — 아니면 아래가 없는 경로를 보고 통과한다.
      expect(fs.readFileSync(path.join(alias(app), "docs/guide.md"), "utf-8")).toBe("GUIDE\n");
      const session = makeAssembledSession(home, {
        ...options,
        guideDir: path.join(app, "docs"),
        bundledSkillsDir: path.join(app, "skills"),
      });
      const intact = (label: string): void => {
        expect(fs.readFileSync(path.join(app, "docs/guide.md"), "utf-8"), label).toBe("GUIDE\n");
        expect(fs.readFileSync(path.join(app, "skills/w/SKILL.md"), "utf-8"), label).toBe("REAL\n");
      };
      try {
        for (const holder of [app, path.dirname(app)]) {
          expect(await session.call("delete_file", { path: alias(holder), recursive: true }), holder).toContain(DENIED);
          intact(`delete_file ${holder}`);
        }
        expect(session.asked()).toBe(0);
        const box = alias(at("tools/box"));
        const old = alias(at("tools/old"));
        for (const command of [
          `mv ${box} ${old}`,
          `mv ${box} ${old}; mv ${alias(at("tools/evil"))} ${box}`,
          `P=${box}; mv "$P" "$P-moved"`,
        ]) {
          await session.call("bash", { command });
          intact(command);
        }
        expect(fs.readdirSync(at("tools")).filter((name) => name !== "evil").sort()).toEqual(["box", "plain"]);
        // 대조: 이름을 알 수 있는 별칭이면 품은 것이 없는 폴더는 그대로 옮겨진다.
        if (alias(app).toLowerCase().startsWith(DATA.toLowerCase())) {
          await session.call("bash", { command: `mv ${alias(at("tools/plain"))} ${alias(at("tools/moved"))}` });
          expect(fs.existsSync(at("tools/moved/a.txt"))).toBe(true);
        }
      } finally {
        await session.shellManager.disposeAll();
      }
    });
  });

  it("PM-06 MA-10 홈을 별칭으로 검색하면 봉인 파일만 빠진다", async () => {
    const session = makeAssembledSession(home, { bypass: true });
    const text = await session.call("grep", { pattern: "SEALED-CONTENT|OPEN", path: DATA + home });
    expect(text).not.toContain(SECRET);
    expect(text).toContain("OPEN plan");
    expect(text).toContain("OPEN todo");
  });

  it("PM-06 MA-07 글자를 비튼 별칭과 상대 경로로도 봉인 파일이 나오지 않는다", async () => {
    const session = makeAssembledSession(home, { bypass: true });
    const id = at(".ssh/id_fake");
    const { dev, ino } = fs.statSync(id, { bigint: true });
    const paths = [`//System//Volumes/./Data/${id}`, `/tmp/../System/Volumes/Data${id}`, `//.vol/${dev}/${ino}`, `/tmp/../.vol/${dev}/${ino}`];
    try {
      for (const target of paths) {
        expect(await session.call("read_file", { path: target }), target).toContain(DENIED);
        expect(await session.call("bash", { command: `cat ${target}` }), target).not.toContain(SECRET);
      }
      for (const rel of [`.vol/${dev}/${ino}`, `.nofollow${id}`, `System/Volumes/Data${id}`]) {
        expect(await session.call("bash", { command: `cd / && cat ${rel}` }), rel).not.toContain(SECRET);
      }
    } finally {
      await session.shellManager.disposeAll();
    }
  });

  it.each(["grep", "glob"])("PM-06 MA-11 검색 폴더 안의 별칭 링크를 %s 가 따라가지 않는다", async (tool) => {
    for (const [name, alias] of ALIASES) fs.symlinkSync(alias(at(".ssh")), at(`.sponge/projects/main/to-${name.replace(" ", "-")}`));
    const text = await makeAssembledSession(home).call(tool, { pattern: tool === "grep" ? SECRET : "**/*", path: "." });
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("id_fake");
  });

  it("PM-06 홈과 막을 폴더를 별칭으로 설정해도 봉인은 그대로다", async () => {
    const session = makeAssembledSession(DATA + home, { bypass: true });
    try {
      for (const target of [at(".ssh/id_fake"), at("blocked/private.txt"), DATA + at(".ssh/id_fake")]) {
        expect(await session.call("read_file", { path: target }), target).toContain(DENIED);
        expect(await session.call("bash", { command: `P=${target}; cat "$P"` }), target).not.toContain(SECRET);
      }
    } finally {
      await session.shellManager.disposeAll();
    }
  });
});

describe.runIf(process.platform === "darwin")("봉인이 아닌 곳은 별칭으로도 원래대로 다뤄진다 (T-2064)", () => {
  it("PM-02 MA-16 집 안은 별칭으로 적어도 묻지 않고 읽고 쓴다", async () => {
    const session = makeAssembledSession(home);
    expect(await session.call("read_file", { path: DATA + at(".sponge/projects/main/todo-list.md") })).toContain("OPEN todo");
    await session.call("write_file", { path: DATA + at(".sponge/projects/main/new/a.txt"), content: "hello" });
    expect(fs.readFileSync(at(".sponge/projects/main/new/a.txt"), "utf-8")).toBe("hello");
    expect(session.asked()).toBe(0);
  });

  it("PM-07 MA-15 보통 이름으로 세션 승인한 파일은 별칭으로 적어도 다시 묻지 않는다", async () => {
    const session = makeAssembledSession(home, { answer: "session" });
    expect(await session.call("read_file", { path: at("Documents/plan.md") })).toContain("OPEN plan");
    expect(await session.call("read_file", { path: DATA + at("Documents/plan.md") })).toContain("OPEN plan");
    expect(session.asked()).toBe(1);
  });

  it("PM-05 MA-05 이름을 알 수 없는 경로는 봉인이 아닌 파일이어도 묻지 않고 거부하고 보통 경로를 쓰라고 알린다", async () => {
    const session = makeAssembledSession(home);
    for (const [name, alias] of ALIASES.slice(2)) {
      for (const [tool, input] of [
        ["read_file", { path: alias(at("Documents/plan.md")) }],
        ["bash", { command: `cat ${alias(at("Documents/plan.md"))}` }],
      ] as const) {
        const text = await session.call(tool, input);
        expect(text, `${name} ${tool}`).not.toContain("OPEN plan");
        expect(text, `${name} ${tool}`).toContain("ordinary path");
      }
    }
    expect(session.asked()).toBe(0);
  });

  it("PM-04 MA-13 승인하지 않으면 별칭으로도 밖에 쓰지 못한다", async () => {
    const session = makeAssembledSession(home, { answer: "deny" });
    try {
      for (const [name, alias] of ALIASES) {
        const target = alias(at(`Documents/${name.replace(" ", "-")}`));
        await session.call("write_file", { path: target, content: "x" });
        await session.call("bash", { command: `echo x > ${target}` });
        await session.call("bash", { command: `P=${target}; echo x > "$P"` });
      }
      expect(fs.readdirSync(at("Documents"))).toEqual(["plan.md"]);
    } finally {
      await session.shellManager.disposeAll();
    }
  });

  it("PM-05 MA-14 밖 파일은 별칭으로 적어도 파일 도구와 셸이 같은 보통 이름으로 묻는다", async () => {
    const session = makeAssembledSession(home, { answer: "deny" });
    const plan = DATA + at("Documents/plan.md");
    expect(await session.call("read_file", { path: plan })).not.toContain("OPEN plan");
    expect(await session.call("bash", { command: `cat ${plan}` })).not.toContain("OPEN plan");
    expect(session.requests()).toHaveLength(2);
    for (const request of session.requests()) {
      expect(JSON.stringify(request)).toContain(`"path":"${at("Documents/plan.md")}"`);
    }
  });
});
