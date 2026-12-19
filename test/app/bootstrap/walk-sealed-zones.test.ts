/**
 * 상위 폴더 검색과 봉인 구역 (PM-06, T-2059) — 실제 조립(세션 실행기 → 정책 엔진 → 승인 창 → 도구)으로 본다.
 *
 * 읽기 판정은 시작 폴더 하나만 본다. 홈처럼 봉인 구역을 품은 폴더는 승인하면 열리고 bypass 면 묻지도 않으므로,
 * 걷는 쪽이 봉인 구역을 스스로 빼지 않으면 그 안의 이름과 내용이 나온다. 홈과 파일은 모두 가짜다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";
import { makeAssembledSession, OWNER } from "../../helpers/assembled-session.js";
import { makeTempDir, cleanupDir } from "../../helpers/temp-dir.js";

const CRON: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };
const TOOLS = [
  ["glob", "**/*"],
  ["grep", "NEEDLE"],
] as const;

/** 홈 기준 경로 → 봉인이라 어떤 검색에도 나오면 안 되는 파일. */
const SEALED = [
  ".ssh/id_fake",
  ".netrc",
  ".sponge/config/config.yaml",
  ".sponge/state/sessions.json",
  ".sponge/state/projects/beta/transcripts/talk.jsonl",
  ".sponge/projects/beta/notes.md",
  "blocked/private.txt",
];
/** 봉인이 아니라 검색에 나와야 하는 파일 — 뒤의 셋은 봉인 안에서 다시 열린 곳이다. */
const OPEN = [
  "Documents/plan.md",
  ".sponge/projects/main/todo-list.md",
  ".sponge/shared/beta/report.md",
  ".sponge/shared/skills/greet/SKILL.md",
];

let tmp: string;
let home: string;

beforeEach(() => {
  tmp = fs.realpathSync.native(makeTempDir("sponge-walk-sealed-"));
  home = path.join(tmp, "home");
  for (const rel of [...SEALED, ...OPEN]) {
    fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
    fs.writeFileSync(path.join(home, rel), `NEEDLE ${rel}\n`, "utf-8");
  }
});
afterEach(() => cleanupDir(tmp));

const makeSession = (options: Parameters<typeof makeAssembledSession>[1] = {}) => makeAssembledSession(home, options);

const at = (rel: string): string => path.join(home, rel);
const leaked = (text: string): string[] => SEALED.filter((rel) => text.includes(at(rel)) || text.includes(`NEEDLE ${rel}`));
/** 열린 파일이 각각 몇 번 나왔나 — 모두 1이어야 한다. */
const openCounts = (text: string): number[] => OPEN.map((rel) => text.split(at(rel)).length - 1);
const EACH_ONCE = OPEN.map(() => 1);

describe("PM-06 봉인 구역을 품은 폴더를 검색한다 (T-2059)", () => {
  it.each(["once", "session"] as const)("PM-06 C1 홈을 %s 로 승인해도 grep 은 봉인 파일의 내용을 내지 않는다", async (answer) => {
    const session = makeSession({ answer });
    const text = await session.call("grep", { pattern: "NEEDLE", path: home });
    expect(session.asked()).toBe(1);
    expect(leaked(text)).toEqual([]);
    for (const rel of OPEN) expect(text.split(`NEEDLE ${rel}`)).toHaveLength(2);
  });

  it("PM-06 C2 홈을 승인해도 glob 은 봉인 파일의 이름을 내지 않는다", async () => {
    const session = makeSession();
    const text = await session.call("glob", { pattern: "**/*", path: home });
    expect(session.asked()).toBe(1);
    expect(leaked(text)).toEqual([]);
    expect(openCounts(text)).toEqual(EACH_ONCE);
  });

  it.each(TOOLS)("PM-06 C3 bypass 에서 묻지 않고 도는 %s 도 봉인 파일을 내지 않는다", async (tool, pattern) => {
    const session = makeSession({ bypass: true });
    const text = await session.call(tool, { pattern, path: home });
    expect(session.asked()).toBe(0);
    expect(leaked(text)).toEqual([]);
    expect(openCounts(text)).toEqual(EACH_ONCE);
  });

  it("PM-06 C4 폴더를 패턴에 적은 glob 도 같다", async () => {
    const text = await makeSession({ bypass: true }).call("glob", { pattern: `${home}/**/*` });
    expect(leaked(text)).toEqual([]);
    expect(text).toContain(at("Documents/plan.md"));
  });

  it.each(TOOLS.flatMap(([tool, pattern]) => [[tool, pattern, false] as const, [tool, pattern, true] as const]))(
    "PM-06 C5 봉인 폴더를 바로 준 %s(%s, bypass %s)는 창 없이 거부된다",
    async (tool, pattern, bypass) => {
      const session = makeSession({ bypass });
      const text = await session.call(tool, { pattern, path: at(".ssh") });
      expect(session.asked()).toBe(0);
      expect(text).toContain("DENIED by tool policy");
      expect(leaked(text)).toEqual([]);
    },
  );

  it("PM-06 C6 claudecode 의 길(MCP)로 부른 grep 도 봉인 파일을 내지 않는다", async () => {
    const text = await makeSession({ bypass: true }).callByMcp("grep", { pattern: "NEEDLE", path: home });
    expect(leaked(text)).toEqual([]);
    expect(openCounts(text)).toEqual(EACH_ONCE);
  });

  it.each(TOOLS)("PM-06 C10 홈을 가리키는 링크로 시작한 %s 도 같다", async (tool, pattern) => {
    const link = path.join(tmp, "link-to-home");
    fs.symlinkSync(home, link);
    const text = await makeSession({ bypass: true }).call(tool, { pattern, path: link });
    expect(leaked(text)).toEqual([]);
    expect(openCounts(text)).toEqual(EACH_ONCE);
  });

  it.each(TOOLS)("PM-06 C11 대소문자를 다르게 적은 시작 폴더로도 %s 는 봉인 파일을 내지 않는다", async (tool, pattern) => {
    const upper = path.join(tmp, "HOME");
    const text = await makeSession({ bypass: true }).call(tool, { pattern, path: upper });
    for (const rel of SEALED) expect(text.toLowerCase()).not.toContain(`/home/${rel}`.toLowerCase());
    // 대소문자를 가리는 파일시스템(리눅스)에는 그 폴더가 없어 빈 결과다.
    if (fs.existsSync(upper)) expect(openCounts(text)).toEqual(EACH_ONCE);
  });
});

describe("봉인이 아닌 검색은 그대로다 (T-2059)", () => {
  it("PM-07 C7 세션으로 승인한 폴더는 다른 검색 도구에서도 묻지 않고 된다", async () => {
    const session = makeSession({ answer: "session" });
    await session.call("grep", { pattern: "NEEDLE", path: home });
    const text = await session.call("glob", { pattern: "**/*", path: home });
    expect(session.asked()).toBe(1);
    expect(openCounts(text)).toEqual(EACH_ONCE);
  });

  it("PM-18 C8 같은 세션에서 신뢰가 바뀌면 걷기도 그 신뢰의 경계를 따른다", async () => {
    fs.writeFileSync(at(".sponge/shared/USER.md"), "NEEDLE profile\n", "utf-8");
    const session = makeSession();
    const input = { pattern: "NEEDLE", path: at(".sponge/shared") };
    const asOwner = await session.call("grep", input, OWNER);
    const asCron = await session.call("grep", input, CRON);
    expect(session.asked()).toBe(0);
    expect(asOwner).toContain("NEEDLE profile");
    expect(asCron).not.toContain("NEEDLE profile");
    for (const text of [asOwner, asCron]) expect(text).toContain("NEEDLE .sponge/shared/beta/report.md");
  });

  it("PM-18 C9 다른 프로젝트의 공유 폴더는 소유자에게만, 다른 프로젝트의 집은 누구에게도 열리지 않는다", async () => {
    const session = makeSession();
    const shared = { pattern: "NEEDLE", path: at(".sponge/shared/beta") };
    expect(await session.call("grep", shared, OWNER)).toContain("NEEDLE .sponge/shared/beta/report.md");
    const third = await session.call("grep", shared, THIRD);
    expect(third).toContain("DENIED by tool policy");
    expect(third).not.toContain("NEEDLE .sponge");
    const other = await session.call("grep", { pattern: "NEEDLE", path: at(".sponge/projects/beta") }, OWNER);
    expect(other).toContain("DENIED by tool policy");
    expect(leaked(other)).toEqual([]);
    expect(session.asked()).toBe(0);
  });
});
