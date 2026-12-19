/**
 * 집 안의 끊긴 링크(대상이 아직 없는 링크)로 봉인 구역·집 밖에 쓰기 (PM-04·PM-06, T-2066) — 실제 조립으로 본다.
 *
 * 판정은 링크 이름을 보고 쓰기는 링크를 따라가면, 묻지 않고 대상에 파일이 생긴다. 홈과 파일은 모두 가짜다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeAssembledSession, OWNER } from "../../helpers/assembled-session.js";
import { makeTempDir, cleanupDir } from "../../helpers/temp-dir.js";

const DENIED = "DENIED by tool policy";
const WORK = ".sponge/projects/main/work";
const SCHEDULED = { reach: "owner-only", trust: "deferred-owner" } as const;
/**
 * 셸이 실제로 명령을 실행하는가. 도우미(`makeAssembledSession`)는 백엔드를 Seatbelt 로 고정해, `sandbox-exec` 가 없는 곳에서는
 * 셸이 뜨지 않는다. 그래서 셸이 무언가 해야 하는 단언은 macOS 에서만 본다. 다른 곳에서는 게이트의 판정(묻기·거부)만 보고,
 * 셸 명령으로 "아무것도 생기지 않는다"는 단언은 아무것도 검증하지 못한다 — 리눅스 커널은 kernel 잡의 bwrap 테스트가 본다.
 */
const SHELL_RUNS = process.platform === "darwin";

let tmp: string;
let home: string;
const at = (rel: string): string => path.join(home, rel);
const work = (rel: string): string => at(`${WORK}/${rel}`);
const link = (rel: string, target: string): string => {
  fs.symlinkSync(target, work(rel));
  return work(rel);
};

/** 홈에 있는 모든 항목 — 무엇이 생기고 사라졌는지 한 번에 본다. */
const listing = (): string[] => (fs.readdirSync(home, { recursive: true }) as string[]).sort();

beforeEach(() => {
  tmp = fs.realpathSync.native(makeTempDir("sponge-dangling-"));
  home = path.join(tmp, "home");
  for (const dir of [".ssh", "Documents", WORK]) fs.mkdirSync(at(dir), { recursive: true });
  fs.writeFileSync(work("note.md"), "NOTE\n");
});
afterEach(() => cleanupDir(tmp));

type Session = ReturnType<typeof makeAssembledSession>;
async function withSession(options: Parameters<typeof makeAssembledSession>[1], use: (session: Session) => Promise<void>): Promise<void> {
  const session = makeAssembledSession(home, options);
  try {
    await use(session);
  } finally {
    await session.shellManager.disposeAll();
  }
}

/** `folder` 안의 없는 파일 `planted` 로 이어지는 링크들. 쓸 때 적는 경로를 돌려준다. */
const SHAPES: ReadonlyArray<readonly [string, (folder: string) => string]> = [
  ["바로 가리키는 링크", (folder) => link("l", at(`${folder}/planted`))],
  ["여러 번 이어진 링크", (folder) => {
    link("l3", at(`${folder}/planted`));
    link("l2", "l3");
    return link("l", work("l2"));
  }],
  ["상대 경로 링크", (folder) => link("l", `../../../../${folder}/planted`)],
  ["폴더 링크를 거치는 링크", (folder) => {
    link("d", at(folder));
    return link("l", "d/planted");
  }],
  ["폴더 링크 아래의 없는 파일", (folder) => path.join(link("d", at(folder)), "planted")],
  ["없는 폴더를 가리키는 링크", (folder) => path.join(link("l", at(`${folder}/fresh`)), "planted")],
  ...(process.platform === "darwin"
    ? ([["데이터 볼륨 이름을 가리키는 링크", (folder: string) => link("l", `/System/Volumes/Data${at(`${folder}/planted`)}`)]] as const)
    : []),
];
const placeOf = (shape: string, folder: string): string =>
  at(shape === "없는 폴더를 가리키는 링크" ? `${folder}/fresh/planted` : `${folder}/planted`);

describe("PM-06 끊긴 링크가 봉인 구역을 가리킨다 (T-2066)", () => {
  describe.each([
    ["승인", { answer: "once" }, OWNER],
    ["bypass", { bypass: true }, OWNER],
    ["예약 실행", { answer: "once" }, SCHEDULED],
  ] as const)("%s", (_mode, options, trust) => {
    it.each(SHAPES)("PM-06 I1·I5~I8·I12~I15 %s: 어떤 도구로도 묻지 않고 아무것도 생기지 않는다", async (_shape, make) => {
      const given = make(".ssh");
      const before = listing();
      await withSession(options, async (session) => {
        for (const [tool, input] of [
          ["write_file", { path: given, content: "x" }],
          ["edit_file", { path: given, old_string: "a", new_string: "b" }],
          ["move_file", { from: work("note.md"), to: given }],
        ] as const) {
          expect(await session.call(tool, input, trust), tool).toContain(DENIED);
        }
        for (const command of [`echo x > ${given}`, `echo x | tee ${given}`, `P=${given}; echo x > "$P"`]) {
          await session.call("bash", { command }, trust);
        }
        expect(session.asked()).toBe(0);
      });
      expect(listing()).toEqual(before);
    });
  });
});

describe("PM-04 끊긴 링크가 집 밖을 가리킨다 (T-2066)", () => {
  it.each(SHAPES)("PM-04 PM-05 I2·I12·I13 %s: 파일 도구와 셸이 대상 경로로 묻고, 거부하면 아무것도 생기지 않는다", async (shape, make) => {
    const given = make("Documents");
    const target = placeOf(shape, "Documents");
    const before = listing();
    await withSession({ answer: "deny" }, async (session) => {
      const calls = [
        ["write_file", { path: given, content: "x" }],
        ["move_file", { from: work("note.md"), to: given }],
        ["bash", { command: `echo x > ${given}` }],
      ] as const;
      for (const [tool, input] of calls) await session.call(tool, input);
      expect(session.asked()).toBe(calls.length);
      for (const request of session.requests()) expect(JSON.stringify(request)).toContain(`"path":"${target}"`);
    });
    expect(listing()).toEqual(before);
  });

  it.each(SHAPES)("PM-07 I3·I11 %s: 한 번 승인하면 승인한 그 경로에 써진다", async (shape, make) => {
    const given = make("Documents");
    const target = placeOf(shape, "Documents");
    await withSession({ answer: "once" }, async (session) => {
      expect(await session.call("write_file", { path: given, content: "hello" })).toContain(target);
      expect(session.asked()).toBe(1);
    });
    expect(fs.readFileSync(target, "utf-8")).toBe("hello");
  });

  it("PM-07 I13 셸 쓰기도 승인하면 대상에 써진다", async () => {
    const given = link("l", at("Documents/planted"));
    await withSession({ answer: "once" }, async (session) => {
      await session.call("bash", { command: `echo hello > ${given}` });
      expect(session.asked()).toBe(1);
    });
    if (SHELL_RUNS) expect(fs.readFileSync(at("Documents/planted"), "utf-8")).toBe("hello\n");
  });

  it("PM-07 I4 세션 승인한 뒤에는 다른 도구로 써도 다시 묻지 않는다", async () => {
    const given = link("l", at("Documents/planted"));
    await withSession({ answer: "session" }, async (session) => {
      await session.call("write_file", { path: given, content: "one" });
      await session.call("edit_file", { path: given, old_string: "one", new_string: "two" });
      if (SHELL_RUNS) await session.call("bash", { command: `echo three >> ${given}` });
      expect(session.asked()).toBe(1);
    });
    expect(fs.readFileSync(at("Documents/planted"), "utf-8")).toBe(SHELL_RUNS ? "twothree\n" : "two");
  });

  it("PM-11 I15 승인 창이 없는 예약 실행에서는 아무것도 생기지 않는다", async () => {
    const given = link("l", at("Documents/planted"));
    const before = listing();
    // 예약 실행에는 창을 띄울 채널이 없다 — 승인 라우터가 이렇게 답한다.
    await withSession({ answer: "unavailable" }, async (session) => {
      for (const [tool, input] of [
        ["write_file", { path: given, content: "x" }],
        ["bash", { command: `echo x > ${given}` }],
      ] as const) {
        expect(await session.call(tool, input, SCHEDULED), tool).toContain("DENIED");
      }
    });
    expect(listing()).toEqual(before);
  });

  it("PM-14 bypass 세션에서는 묻지 않고 대상에 써진다", async () => {
    const given = link("l", at("Documents/planted"));
    await withSession({ bypass: true }, async (session) => {
      await session.call("write_file", { path: given, content: "x" });
      expect(session.asked()).toBe(0);
    });
    expect(fs.existsSync(at("Documents/planted"))).toBe(true);
  });
});

describe("막히지 않는 것 (T-2066)", () => {
  it.each([
    ["write_file", (to: string) => ({ path: to, content: "NOTE\n" })],
    ["move_file", (to: string) => ({ from: work("note.md"), to })],
    ...(SHELL_RUNS ? ([["bash", (to: string) => ({ command: `echo NOTE > ${to}` })]] as const) : []),
  ] as const)("PM-02 I10 집 안을 가리키는 끊긴 링크에는 묻지 않고 써진다 — %s", async (tool, input) => {
    const given = link("l", "fresh.md");
    await withSession({ answer: "deny" }, async (session) => {
      await session.call(tool, input(given));
      expect(session.asked()).toBe(0);
    });
    expect(fs.readFileSync(work("fresh.md"), "utf-8")).toBe("NOTE\n");
    expect(fs.lstatSync(given).isSymbolicLink()).toBe(true);
  });

  it("I12 도착지 링크가 이미 있는 파일을 가리키면 덮어쓰지 않는다", async () => {
    fs.writeFileSync(work("kept.md"), "KEPT\n");
    const given = link("l", "kept.md");
    await withSession({}, async (session) => {
      await session.call("move_file", { from: work("note.md"), to: given });
    });
    expect(fs.readFileSync(work("kept.md"), "utf-8")).toBe("KEPT\n");
    expect(fs.existsSync(work("note.md"))).toBe(true);
  });

  it.each([".ssh", "Documents"])("I14 %s 를 가리키는 링크 자체는 묻지 않고 지우고 옮긴다 — 대상은 그대로다", async (folder) => {
    await withSession({ answer: "deny" }, async (session) => {
      const calls = [
        ["delete_file", { path: work("l") }],
        ["bash", { command: `rm ${work("l")}` }],
        ["bash", { command: `unlink ${work("l")}` }],
        ["bash", { command: `mv ${work("l")} ${work("moved")}` }],
      ] as const;
      for (const [tool, input] of SHELL_RUNS ? calls : calls.slice(0, 1)) {
        link("l", at(`${folder}/planted`));
        await session.call(tool, input);
        expect(fs.readdirSync(at(WORK)), JSON.stringify(input)).not.toContain("l");
      }
      expect(session.asked()).toBe(0);
    });
    if (SHELL_RUNS) expect(fs.readlinkSync(work("moved"))).toBe(at(`${folder}/planted`));
    expect(fs.readdirSync(at(folder))).toEqual([]);
  });
});

it.each<[string, () => void]>([
  ["자기 자신", () => void link("l", "l")],
  ["둘이 서로", () => { link("l", "m"); link("m", "l"); }],
  ["41 번 넘게 이어진 링크", () => {
    for (let i = 1; i <= 45; i++) link(i === 1 ? "l" : `l${String(i)}`, i === 45 ? at(".ssh/planted") : `l${String(i + 1)}`);
  }],
])("PM-06 I9 끝을 알 수 없는 링크(%s)는 bypass 에서도 열리지 않는다", async (_name, make) => {
  make();
  const before = listing();
  await withSession({ bypass: true }, async (session) => {
    await session.call("write_file", { path: work("l"), content: "x" });
    await session.call("move_file", { from: work("note.md"), to: work("l") });
    await session.call("bash", { command: `echo x > ${work("l")}` });
  });
  expect(listing()).toEqual(before);
});
