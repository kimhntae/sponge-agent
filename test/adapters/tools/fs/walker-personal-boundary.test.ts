/**
 * 걷기 도구(grep·glob)와 개인층 (PM-25·PM-15·PM-02) — 시작 폴더가 집 폴더여도 개인 기억 파일은
 * 지금 말하는 소유자에게만 보인다. 하드 링크는 다루지 않는다: 링크를 만드는 길(`ln`)을 커널이 막고
 * 파일 도구에는 링크 기능이 없다(수용한 한계).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createGlobTool } from "../../../../src/adapters/tools/fs/glob-tool.js";
import { createGrepTool } from "../../../../src/adapters/tools/fs/grep-tool.js";
import { createFsTools } from "../../../../src/adapters/tools/fs/index.js";
import { personalLayerExclusion, walkFiles } from "../../../../src/adapters/tools/fs/shared.js";
import { NARROWEST_TRUST, type SessionTrust } from "../../../../src/contracts/projects/context.js";
import { makeTempDir, cleanupDir } from "../../../helpers/temp-dir.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";
import { testPathBoundary } from "../../../helpers/path-boundary.js";

const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const CRON: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };
const signal = new AbortController().signal;

describe("걷기 도구와 개인층", () => {
  let tmp: string;
  let P: string;
  let personal: string[];
  let others: string[];

  beforeEach(() => {
    tmp = makeTempDir("sponge-walker-personal-");
    P = path.join(tmp, "projects", "acme");
    const files: Record<string, string> = {
      "memory.md": "NEEDLE memory",
      "todo.md": "NEEDLE todo",
      "memory/2026-10-18.md": "NEEDLE daily",
      "notes/plan.md": "NEEDLE plan",
      "주식/요약.md": "NEEDLE stock",
    };
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(P, rel)), { recursive: true });
      fs.writeFileSync(path.join(P, rel), body, "utf-8");
    }
    personal = ["memory.md", "todo.md", "memory/2026-10-18.md"].map((r) => fs.realpathSync(path.join(P, r)));
    others = ["notes/plan.md", "주식/요약.md"].map((r) => fs.realpathSync(path.join(P, r)));
    P = fs.realpathSync(P);
  });
  afterEach(() => cleanupDir(tmp));

  const glob = (trust: SessionTrust | undefined, input: object = { pattern: "**/*.md", path: P }) =>
    toolRegistryForTest([createGlobTool({ workingDir: P, getBoundary: () => testPathBoundary(P), ...(trust ? { getTrust: () => trust } : {}) })]).executeTool("glob", input) as Promise<string>;
  const grep = (trust: SessionTrust | undefined, input: object = { pattern: "NEEDLE", path: P }) =>
    toolRegistryForTest([createGrepTool({ workingDir: P, getBoundary: () => testPathBoundary(P), ...(trust ? { getTrust: () => trust } : {}) })]).executeTool("grep", input) as Promise<string>;

  function expectNoPersonal(out: string): void {
    for (const p of personal) expect(out).not.toContain(p);
    for (const w of ["NEEDLE memory", "NEEDLE todo", "NEEDLE daily"]) expect(out).not.toContain(w);
  }

  it("WB-1 exclude 없이 걸으면 다섯 파일이 모두 나온다", async () => {
    const files = await walkFiles({ root: P, maxEntries: 1000, boundary: testPathBoundary(P) });
    expect(files.map((f) => fs.realpathSync(f)).sort()).toEqual([...personal, ...others].sort());
  });

  it("WB-2 exclude 술어가 참인 파일만 빠진다", async () => {
    const files = await walkFiles({ root: P, maxEntries: 1000, boundary: testPathBoundary(P), exclude: (p) => p.endsWith("plan.md") });
    expect(files.some((f) => f.endsWith("plan.md"))).toBe(false);
    expect(files).toHaveLength(4);
  });

  it("WB-3 PM-02 소유자 신뢰면 personalLayerExclusion 은 거르지 않는다", () => {
    expect(personalLayerExclusion(() => OWNER)).toBeUndefined();
  });

  it("WB-4 PM-25 예약·제3자·좌표 없음이면 개인층 세 파일만 거른다", () => {
    for (const getTrust of [() => CRON, () => THIRD, () => NARROWEST_TRUST, undefined]) {
      const exclude = personalLayerExclusion(getTrust);
      expect(exclude).toBeTypeOf("function");
      for (const p of personal) expect(exclude!(p)).toBe(true);
      for (const p of others) expect(exclude!(p)).toBe(false);
    }
  });

  it("PM-25 WB-5 크론의 grep 은 집 폴더를 걸어도 개인층 줄을 돌려주지 않는다", async () => {
    const out = await grep(CRON);
    expectNoPersonal(out);
    expect(out).toContain("NEEDLE plan");
    expect(out).toContain("NEEDLE stock");
  });

  it("PM-25 WB-6 크론의 glob 은 개인층 경로를 목록에 싣지 않는다", async () => {
    const out = await glob(CRON);
    expectNoPersonal(out);
    for (const p of others) expect(out).toContain(p);
  });

  it("PM-15 WB-7 제3자의 grep 은 개인층 줄을 돌려주지 않는다", async () => {
    const out = await grep(THIRD);
    expectNoPersonal(out);
    expect(out).toContain("NEEDLE plan");
    expect(out).toContain("NEEDLE stock");
  });

  it("PM-15 WB-8 제3자의 glob 은 개인층 경로를 목록에 싣지 않는다", async () => {
    const out = await glob(THIRD);
    expectNoPersonal(out);
    for (const p of others) expect(out).toContain(p);
  });

  it("PM-02 WB-9 소유자 대화의 grep 은 다섯 파일을 모두 돌려준다", async () => {
    const out = await grep(OWNER);
    for (const w of ["memory", "todo", "daily", "plan", "stock"]) expect(out).toContain(`NEEDLE ${w}`);
  });

  it("PM-02 WB-10 소유자 대화의 glob 은 다섯 경로를 모두 돌려준다", async () => {
    const out = await glob(OWNER);
    for (const p of [...personal, ...others]) expect(out).toContain(p);
  });

  it("PM-25 WB-5b 크론이 개인층 폴더를 시작점으로 grep 해도 내용이 나오지 않는다", async () => {
    expectNoPersonal(await grep(CRON, { pattern: "NEEDLE", path: path.join(P, "memory") }));
  });

  it("PM-25 WB-6b 크론이 패턴을 개인층 이름으로 좁혀도 경로가 나오지 않는다", async () => {
    expectNoPersonal(await glob(CRON, { pattern: "**/memory*.md", path: P }));
    expectNoPersonal(await glob(CRON, { pattern: "todo.md", path: P }));
  });

  it("WB-11 개인층 파일은 열어 읽은 뒤 버려지지 않고 걷는 도중에 걸러진다", async () => {
    const seen: string[] = [];
    const exclude = personalLayerExclusion(() => CRON)!;
    await walkFiles({
      root: P,
      maxEntries: 1000,
      boundary: testPathBoundary(P),
      exclude: (p) => {
        seen.push(fs.realpathSync(p));
        return exclude(p);
      },
    });
    for (const p of personal) expect(seen).toContain(p);
    expectNoPersonal(await grep(CRON));
  });

  it("PM-25 WB-12 getTrust 없이 조립하면 개인층을 뺀다 (fail-closed)", async () => {
    const registry = toolRegistryForTest(createFsTools({ workingDir: P, getBoundary: () => testPathBoundary(P) }));
    const out = (await registry.executeTool("glob", { pattern: "**/*.md", path: P }, signal)) as string;
    expectNoPersonal(out);
    for (const p of others) expect(out).toContain(p);
  });

  it("WB-13 getTrust 는 grep·glob 둘 다에 전달된다", async () => {
    const cron = toolRegistryForTest(createFsTools({ workingDir: P, getBoundary: () => testPathBoundary(P), getTrust: () => CRON }));
    expectNoPersonal((await cron.executeTool("grep", { pattern: "NEEDLE", path: P }, signal)) as string);
    expectNoPersonal((await cron.executeTool("glob", { pattern: "**/*.md", path: P }, signal)) as string);
    const owner = toolRegistryForTest(createFsTools({ workingDir: P, getBoundary: () => testPathBoundary(P), getTrust: () => OWNER }));
    expect((await owner.executeTool("grep", { pattern: "NEEDLE", path: P }, signal)) as string).toContain("NEEDLE memory");
    expect((await owner.executeTool("glob", { pattern: "**/*.md", path: P }, signal)) as string).toContain(personal[0]!);
  });

  it("WB-14 신뢰는 호출마다 읽는다 — 같은 레지스트리에서 소유자였다가 예약이 되면 개인층이 빠진다", async () => {
    let current: SessionTrust = OWNER;
    const registry = toolRegistryForTest(createFsTools({ workingDir: P, getBoundary: () => testPathBoundary(P), getTrust: () => current }));
    const input = { pattern: "**/*.md", path: P };
    expect((await registry.executeTool("glob", input, signal)) as string).toContain(personal[0]!);
    current = CRON;
    expect((await registry.executeTool("glob", input, signal)) as string).not.toContain(personal[0]!);
  });
});
