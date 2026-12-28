/**
 * T-1201 — `sponge doctor` 가 보는 사용자 글: 예약 지시문·활성 프로젝트 스킬·memory.md. 읽기만 하고, 지난 기록·
 * 점 폴더·레지스트리 밖 폴더는 보지 않으며, 읽지 못한 파일은 건너뛰지 않고 알린다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { describeCorruptReason, readConfigFile } from "../../../src/platform/config/config-file.js";
import { findJsonSyntaxPosition } from "../../../src/core/text/json-syntax-error.js";
import { BROKEN_JSON_WITH_MARK, JSON_MARK, withQuotingJsonParser } from "../../helpers/broken-json.js";
import { HANGUL } from "../../helpers/copy-leaves.js";
import { readUserTextSources } from "../../../src/platform/doctor/user-text-sources.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import {
  createProjects,
  fileFingerprint,
  writeBrokenConfig,
  writeBrokenCron,
  writeConfigCron,
  writeCronJobs,
  writeHomeFile,
  writeSharedSkillFile,
} from "../../helpers/doctor-fixture.js";

let dataDir: string;
beforeEach(() => {
  dataDir = makeTempDir("sponge-doctor-");
});
afterEach(() => cleanupDir(dataDir));

const paths = (scan: ReturnType<typeof readUserTextSources>) =>
  scan.sources.map((s) => (s.location.kind === "file" ? s.location.path : `cron:${s.location.jobName}`));

describe("T-1201 readUserTextSources", () => {
  it("C8 읽기만 한다 — 전후 파일이 같고 깨진 cron.json 은 제자리, B 는 unreadable", () => {
    createProjects(dataDir, ["a", "b"]);
    writeCronJobs(dataDir, "a", [{ name: "daily crawl", message: "use skill_run" }]);
    writeHomeFile(dataDir, "a", "skills/crawl/SKILL.md", "---\nname: crawl\n---\nskill_run it\n");
    const broken = writeBrokenCron(dataDir, "b");
    const before = fileFingerprint(dataDir);

    const scan = readUserTextSources(dataDir, "ko");

    expect(fileFingerprint(dataDir)).toEqual(before);
    expect(fs.readFileSync(broken, "utf-8")).toBe("{ not json");
    expect(fs.readdirSync(path.dirname(broken)).some((f) => f.includes("corrupt"))).toBe(false);
    expect(scan.unreadable).toHaveLength(1);
    expect(scan.unreadable[0]).toMatchObject({ project: "b", path: path.relative(dataDir, broken) });
    expect(paths(scan)).toEqual(expect.arrayContaining(["cron:daily crawl", path.join("projects", "a", "skills", "crawl", "SKILL.md")]));
    expect(scan.sources.find((s) => s.location.kind === "cron-job")?.text).toBe("use skill_run");
  });

  it("C9 지난 기록(일일 기록·요약·증류·세션 기록)은 보지 않는다", () => {
    createProjects(dataDir, ["a"]);
    for (const rel of ["memory/logs/2026-11-10.md", "memory/summary/2026-11-10.md", "memory/distill/2026-11-10.md"]) {
      writeHomeFile(dataDir, "a", rel, "skill_run");
    }
    const transcripts = dataLayout(dataDir).projectState("a").transcriptsDir;
    fs.mkdirSync(transcripts, { recursive: true });
    fs.writeFileSync(path.join(transcripts, "s1.jsonl"), '{"text":"skill_run"}\n');

    const found = paths(readUserTextSources(dataDir, "ko"));
    expect(found.filter((p) => /memory[/\\](logs|summary|distill)|sessions/.test(p))).toEqual([]);
  });

  it("C10 점 폴더(.pending·.trash)의 스킬은 보지 않고 활성 스킬은 본다", () => {
    createProjects(dataDir, ["a"]);
    writeHomeFile(dataDir, "a", "skills/.pending/x/SKILL.md", "skill_run");
    writeHomeFile(dataDir, "a", "skills/.trash/y/SKILL.md", "skill_run");
    writeHomeFile(dataDir, "a", "skills/ok/SKILL.md", "skill_run");

    const skills = paths(readUserTextSources(dataDir, "ko")).filter((p) => p.includes("skills"));
    expect(skills).toEqual([path.join("projects", "a", "skills", "ok", "SKILL.md")]);
  });

  it("C10b 레지스트리에 없는 폴더는 보지 않는다", () => {
    createProjects(dataDir, ["a"]);
    fs.mkdirSync(path.join(dataLayout(dataDir).projectsDir, "ghost"), { recursive: true });
    fs.writeFileSync(path.join(dataLayout(dataDir).projectsDir, "ghost", "memory.md"), "skill_run");

    const scan = readUserTextSources(dataDir, "ko");
    expect(scan.sources.map((s) => s.project)).not.toContain("ghost");
  });

  it("C10c 예약·스킬이 없는 프로젝트는 오류 없이 memory.md 만, 없으면 빈 결과", () => {
    createProjects(dataDir, ["a"]);
    fs.rmSync(path.join(dataLayout(dataDir).projectHome("a"), "memory.md"), { force: true });
    const scan = readUserTextSources(dataDir, "ko");
    expect(scan.unreadable).toEqual([]);
    expect(scan.sources).toEqual([]);
    expect(readUserTextSources(makeEmpty(), "ko")).toEqual({ sources: [], unreadable: [] });
  });

  it("memory.md 를 본다", () => {
    createProjects(dataDir, ["a"]);
    writeHomeFile(dataDir, "a", "memory.md", "# memory\nskill_run\n");
    expect(paths(readUserTextSources(dataDir, "ko"))).toContain(path.join("projects", "a", "memory.md"));
  });

  it("깨진 레지스트리는 빈 결과가 아니라 unreadable 로 알린다", () => {
    const file = dataLayout(dataDir).projectRegistryFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ broken");
    const scan = readUserTextSources(dataDir, "ko");
    expect(scan.unreadable).toEqual([expect.objectContaining({ project: undefined, path: path.relative(dataDir, file) })]);
  });
});

describe("T-1711 readUserTextSources — 설정 본문 판정은 Gateway·감사와 같다", () => {
  const writeRaw = (body: string): string => {
    const file = dataLayout(dataDir).configFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    return file;
  };
  const expectUnreadable = (file: string, locale: "ko" | "en", reason: string): void => {
    expect(readUserTextSources(dataDir, locale)).toEqual({
      sources: [],
      unreadable: [{ project: undefined, shared: true, path: path.relative(dataDir, file), reason }],
    });
  };

  it.each(["[]", "null", "1", '"x"'])("T-1711 U1 %s 는 객체가 아니라 shared unreadable", (body) => {
    const file = writeRaw(body);
    for (const locale of ["ko", "en"] as const) {
      expectUnreadable(file, locale, describeCorruptReason({ kind: "not-object" }, locale));
    }
  });

  it.each(["ko", "en"] as const)("T-1711 U2 %s — 문법 오류 이유는 위치만 말하고 파일 내용을 싣지 않는다", async (locale) => {
    const file = writeRaw('{"apiKey": sk-LEAKCHECK123');
    const judged = await readConfigFile(file);
    if (judged.kind !== "corrupt") throw new Error(`expected corrupt, got ${judged.kind}`);
    expect(judged.reason.kind).toBe("syntax");
    expectUnreadable(file, locale, describeCorruptReason(judged.reason, locale));
    expect(JSON.stringify(readUserTextSources(dataDir, locale))).not.toContain("LEAKCHECK");
  });

  it.skipIf(process.getuid?.() === 0).each(["ko", "en"] as const)(
    "T-2329 D1 %s — 열지 못한 설정의 이유는 감사와 같은 판정·문장이다",
    async (locale) => {
      // A key-shaped value, joined here so the source holds no literal that looks like a secret.
      const key = ["sk", "LEAKCHECK123"].join("-");
      const file = writeRaw(JSON.stringify({ apiKey: key }));
      expect(fs.readFileSync(file, "utf-8")).toContain(key);
      fs.chmodSync(file, 0o000);
      const judged = await readConfigFile(file);
      if (judged.kind !== "corrupt") throw new Error(`expected corrupt, got ${judged.kind}`);
      expect(judged.reason.kind).toBe("refused");
      expectUnreadable(file, locale, describeCorruptReason(judged.reason, locale));
      expect(JSON.stringify(readUserTextSources(dataDir, locale))).not.toContain("LEAKCHECK");
    },
  );

  it("T-2329 D2 설정이 없으면 알릴 것이 없고, 그 자리가 폴더면 이유에 EISDIR 이 있다", () => {
    expect(readUserTextSources(dataDir, "ko")).toEqual({ sources: [], unreadable: [] });
    fs.mkdirSync(dataLayout(dataDir).configFile, { recursive: true });
    const { unreadable } = readUserTextSources(dataDir, "ko");
    expect(unreadable).toEqual([expect.objectContaining({ shared: true, reason: expect.stringContaining("EISDIR") })]);
  });

  it("T-1711 U3 객체가 아닌 설정도 읽기만 한다", () => {
    const file = writeRaw("[]");
    const before = fileFingerprint(dataDir);
    readUserTextSources(dataDir, "ko");
    expect(fileFingerprint(dataDir)).toEqual(before);
    expect(fs.readFileSync(file, "utf-8")).toBe("[]");
  });

  it("T-1711 U4 객체인 설정의 예약 지시문은 그대로 모은다", () => {
    writeConfigCron(dataDir, { jobs: [{ id: "j1", name: "morning", message: "use skill_run" }] });
    expect(readUserTextSources(dataDir, "ko")).toEqual({
      sources: [{ project: undefined, location: { kind: "cron-job", jobName: "morning" }, text: "use skill_run" }],
      unreadable: [],
    });
  });
});

describe("T-1202 readUserTextSources — 공용 출처", () => {
  const shared = (scan: ReturnType<typeof readUserTextSources>) => scan.sources.filter((s) => s.project === undefined);

  it("S1 읽기만 한다 — 전후 파일이 같고 깨진 설정은 바이트 그대로", () => {
    createProjects(dataDir, ["a"]);
    writeSharedSkillFile(dataDir, "crawl/SKILL.md", "skill_run");
    writeConfigCron(dataDir, { jobs: [{ id: "j1", name: "m", message: "skill_run" }, { id: "j2", message: "x" }] });
    let before = fileFingerprint(dataDir);
    const ok = readUserTextSources(dataDir, "ko");
    expect(fileFingerprint(dataDir)).toEqual(before);
    expect(ok.unreadable).toEqual([]);

    const broken = writeBrokenConfig(dataDir);
    before = fileFingerprint(dataDir);
    readUserTextSources(dataDir, "ko");
    expect(fileFingerprint(dataDir)).toEqual(before);
    expect(fs.readFileSync(broken, "utf-8")).toBe("{ not json");
    expect(fs.readdirSync(path.dirname(broken)).some((f) => f.includes("corrupt"))).toBe(false);
  });

  it("S2 공용 스킬을 모으고 SKILL.md 없는 폴더는 조용히 넘어간다", () => {
    writeSharedSkillFile(dataDir, "news/SKILL.md", "use skill_run\n");
    fs.mkdirSync(path.join(dataLayout(dataDir).userSkillsDir, "empty"), { recursive: true });
    const scan = readUserTextSources(dataDir, "ko");
    expect(scan.unreadable).toEqual([]);
    expect(shared(scan)).toEqual([
      { project: undefined, location: { kind: "file", path: path.join("shared", "skills", "news", "SKILL.md") }, text: "use skill_run\n" },
    ]);
  });

  it("S2b 공용 스킬의 점 폴더는 보지 않는다", () => {
    writeSharedSkillFile(dataDir, ".trash/old/SKILL.md", "skill_run");
    writeSharedSkillFile(dataDir, ".x/SKILL.md", "skill_run");
    expect(readUserTextSources(dataDir, "ko").sources).toEqual([]);
  });

  it("S3 설정 예약 — 이름이 있으면 이름, 없으면 id", () => {
    writeConfigCron(dataDir, { jobs: [{ id: "j1", name: "morning", message: "use skill_run" }, { id: "j2", message: "plain" }] });
    const found = shared(readUserTextSources(dataDir, "ko"));
    expect(found.map((s) => s.location)).toEqual([
      { kind: "cron-job", jobName: "morning" },
      { kind: "cron-job", jobName: "j2" },
    ]);
    expect(found[0]?.text).toBe("use skill_run");
  });

  it("S3b message 가 문자열이 아니거나 cron·jobs 모양이 다르면 조용히 건너뛴다", () => {
    writeConfigCron(dataDir, { jobs: [{ id: "a", message: 3 }, { id: "b" }, "x"] });
    expect(readUserTextSources(dataDir, "ko")).toEqual({ sources: [], unreadable: [] });
    writeConfigCron(dataDir, { jobs: "nope" });
    expect(readUserTextSources(dataDir, "ko")).toEqual({ sources: [], unreadable: [] });
    fs.writeFileSync(dataLayout(dataDir).configFile, '{"language":"ko"}');
    expect(readUserTextSources(dataDir, "ko")).toEqual({ sources: [], unreadable: [] });
  });

  it("S3c 스케줄러가 통째로 무시하는 cron 블록(enabled 가 문자열)은 doctor 도 건너뛴다 (T-1547)", () => {
    writeConfigCron(dataDir, { enabled: "false", jobs: [{ id: "j1", message: "use skill_run" }] });
    expect(readUserTextSources(dataDir, "ko")).toEqual({ sources: [], unreadable: [] });
  });

  it("S4 설정 파일·공용 스킬 폴더가 없으면 빈 결과", () => {
    expect(readUserTextSources(dataDir, "ko")).toEqual({ sources: [], unreadable: [] });
  });

  it("S5 깨진 설정은 shared unreadable", () => {
    const file = writeBrokenConfig(dataDir);
    const scan = readUserTextSources(dataDir, "ko");
    expect(scan.sources).toEqual([]);
    expect(scan.unreadable).toEqual([expect.objectContaining({ project: undefined, shared: true, path: path.relative(dataDir, file) })]);
  });

  it("S5b 설정 경로가 디렉터리여도 죽지 않고 shared unreadable", () => {
    fs.mkdirSync(dataLayout(dataDir).configFile, { recursive: true });
    const scan = readUserTextSources(dataDir, "ko");
    expect(scan.unreadable).toHaveLength(1);
    expect(scan.unreadable[0]?.shared).toBe(true);
  });

  it("S6 레지스트리가 깨져도 공용 출처는 읽고, 레지스트리 unreadable 은 shared 가 아니다", () => {
    writeSharedSkillFile(dataDir, "news/SKILL.md", "skill_run");
    writeConfigCron(dataDir, { jobs: [{ id: "j1", message: "skill_run" }] });
    const registry = dataLayout(dataDir).projectRegistryFile;
    fs.mkdirSync(path.dirname(registry), { recursive: true });
    fs.writeFileSync(registry, "{ broken");
    const scan = readUserTextSources(dataDir, "ko");
    expect(shared(scan)).toHaveLength(2);
    expect(scan.unreadable).toHaveLength(1);
    expect(scan.unreadable[0]?.path).toBe(path.relative(dataDir, registry));
    expect(scan.unreadable[0]?.shared).toBeUndefined();
  });

  it("T-1520 D1 레지스트리가 깨지면 registryUnreadable 이 참이고 기존 unreadable 항목(프로젝트 없음)도 그대로다", () => {
    const registry = dataLayout(dataDir).projectRegistryFile;
    fs.mkdirSync(path.dirname(registry), { recursive: true });
    fs.writeFileSync(registry, "{ broken");
    const scan = readUserTextSources(dataDir, "ko");
    expect(scan.registryUnreadable).toBe(true);
    expect(scan.unreadable).toHaveLength(1);
    expect(scan.unreadable[0]?.project).toBeUndefined();
    expect(scan.unreadable[0]?.path).toBe(path.relative(dataDir, registry));
  });

  /** 레지스트리를 열 수 없어도 공용 출처는 읽고, 레지스트리는 unreadable 로 알린다. */
  function expectRegistryReportedUnreadable(registry: string): void {
    const scan = readUserTextSources(dataDir, "ko");
    expect(scan.registryUnreadable).toBe(true);
    expect(shared(scan)).toHaveLength(1);
    expect(scan.sources).toHaveLength(1);
    expect(scan.unreadable).toHaveLength(1);
    expect(scan.unreadable[0]?.path).toBe(path.relative(dataDir, registry));
    expect(scan.unreadable[0]?.shared).toBeUndefined();
  }

  it("T-1566 레지스트리 자리에 폴더가 있어도 던지지 않고 registryUnreadable 이 참이다", () => {
    writeSharedSkillFile(dataDir, "news/SKILL.md", "skill_run");
    const registry = dataLayout(dataDir).projectRegistryFile;
    fs.mkdirSync(registry, { recursive: true });
    expectRegistryReportedUnreadable(registry);
  });

  it.skipIf(process.getuid?.() === 0)("T-1566 레지스트리 읽기 권한이 없어도 던지지 않고 registryUnreadable 이 참이다", () => {
    writeSharedSkillFile(dataDir, "news/SKILL.md", "skill_run");
    createProjects(dataDir, ["a"]);
    const registry = dataLayout(dataDir).projectRegistryFile;
    fs.chmodSync(registry, 0o000);
    try {
      expectRegistryReportedUnreadable(registry);
    } finally {
      fs.chmodSync(registry, 0o600);
    }
  });

  it("T-1520 D2 레지스트리가 정상이거나 없으면 registryUnreadable 이 참이 아니다(칸 없음)", () => {
    expect("registryUnreadable" in readUserTextSources(dataDir, "ko")).toBe(false);
    createProjects(dataDir, ["a"]);
    expect("registryUnreadable" in readUserTextSources(dataDir, "ko")).toBe(false);
  });

  it("S7 프로젝트 출처는 그대로 project 이름을 가진다", () => {
    createProjects(dataDir, ["a"]);
    writeCronJobs(dataDir, "a", [{ name: "daily crawl", message: "skill_run" }]);
    writeSharedSkillFile(dataDir, "news/SKILL.md", "skill_run");
    const scan = readUserTextSources(dataDir, "ko");
    expect(scan.sources.find((s) => s.location.kind === "cron-job")?.project).toBe("a");
    expect(shared(scan)).toHaveLength(1);
  });
});

const extraDirs: string[] = [];
function makeEmpty(): string {
  const dir = makeTempDir("sponge-doctor-empty-");
  extraDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of extraDirs.splice(0)) cleanupDir(dir);
});

describe("T-1725 readUserTextSources — 깨진 cron.json 의 이유는 위치만", () => {
  describe.each(["ko", "en"] as const)("%s", (locale) => {
    it.each(BROKEN_JSON_WITH_MARK)("T-1725 설정 줄과 같은 문장이고 파일 내용이 없다 — %s", (_name, content) => {
      createProjects(dataDir, ["a"]);
      const file = writeBrokenCron(dataDir, "a");
      fs.writeFileSync(file, content);
      const scan = withQuotingJsonParser(() => readUserTextSources(dataDir, locale));
      const reason = describeCorruptReason({ kind: "syntax", ...findJsonSyntaxPosition(content) }, locale);
      expect(scan.unreadable).toStrictEqual([{ project: "a", path: path.relative(dataDir, file), reason }]);
      expect(reason).toMatch(/\d+.*\d+/);
      expect(HANGUL.test(reason)).toBe(locale === "ko");
      expect(JSON.stringify(scan)).not.toContain(JSON_MARK);
      expect(fs.readFileSync(file, "utf-8")).toBe(content);
    });
  });
});
