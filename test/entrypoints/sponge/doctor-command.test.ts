/**
 * T-1201 — `sponge doctor`: 격리 데이터 폴더에서 예약 지시문·SKILL.md·memory.md 의 옛 도구 이름을 모두 보고하고,
 * 깨끗하면 "문제 없음" 한 줄·종료코드 0, 걸림이나 읽지 못한 파일이 있으면 종료코드 1.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { CATALOGS } from "../../../src/contracts/copy/catalogs.js";
import { runDoctorCommand } from "../../../src/entrypoints/sponge/commands/doctor.js";
import { spongeText } from "../../../src/entrypoints/sponge/sponge-text.js";
import { gatewayText } from "../../../src/entrypoints/gateway/gateway-text.js";
import type { NewerFormatFiles } from "../../../src/platform/config/newer-format-files.js";
import type { NewerFormatFile } from "../../../src/platform/config/persisted-format-scan.js";
import { readUserTextSources } from "../../../src/platform/doctor/user-text-sources.js";
import { readConfigEntryIssues } from "../../../src/platform/config/wizard-config-store.js";
import { describeCorruptReason } from "../../../src/platform/config/config-file.js";
import { HANGUL } from "../../helpers/copy-leaves.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import {
  createProjects,
  writeBrokenConfig,
  writeBrokenCron,
  writeConfigCron,
  writeCronJobs,
  writeHomeFile,
  writeSharedSkillFile,
} from "../../helpers/doctor-fixture.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

let dataDir: string;
beforeEach(() => {
  dataDir = makeTempDir("sponge-doctor-cmd-");
});
afterEach(() => cleanupDir(dataDir));

function run(locale: "ko" | "en" = "ko"): { code: number; out: string } {
  let out = "";
  const code = runDoctorCommand({
    dataDir,
    scan: (dir) => readUserTextSources(dir, locale),
    text: spongeText(locale).doctor,
    stdout: (text) => {
      out += text;
    },
  });
  return { code, out };
}

function seedThreePlaces(): void {
  createProjects(dataDir, ["crawl"]);
  writeCronJobs(dataDir, "crawl", [{ name: "morning crawl", message: "collect news\nrun it with skill_run" }]);
  writeHomeFile(dataDir, "crawl", "skills/news/SKILL.md", "---\nname: news\n---\n\nCall skill_run to start.\n");
  writeHomeFile(dataDir, "crawl", "memory.md", "# memory\n- prefer skill_run\n");
}

describe("T-1201 runDoctorCommand", () => {
  it("C11 세 곳 모두 보고 — 예약은 잡 이름, 파일은 경로와 줄 번호, 대신 쓸 방법까지; 종료코드 1", () => {
    seedThreePlaces();
    const { code, out } = run("ko");
    const hits = out.split("\n").filter((l) => l.includes("skill_run →"));
    expect(hits).toHaveLength(3);
    const replacement = CATALOGS.ko.sponge.doctor.replacements.skill_run;
    for (const line of hits) {
      expect(line).toContain("crawl");
      expect(line).toContain(replacement);
    }
    expect(hits.find((l) => l.includes("morning crawl"))).toContain("2번째 줄");
    expect(hits.find((l) => l.includes(path.join("skills", "news", "SKILL.md")))).toContain("5번째 줄");
    expect(hits.find((l) => l.includes("memory.md"))).toContain("2번째 줄");
    expect(out).not.toContain(CATALOGS.ko.sponge.doctor.clean);
    expect(code).toBe(1);
  });

  it("C12 읽지 못한 파일만 있어도 문제 없음이라 하지 않고 종료코드 1", () => {
    createProjects(dataDir, ["crawl"]);
    writeBrokenCron(dataDir, "crawl");
    const { code, out } = run("ko");
    expect(out).not.toContain(CATALOGS.ko.sponge.doctor.clean);
    expect(out).toContain("❌ crawl");
    expect(out).toContain("cron.json");
    expect(code).toBe(1);
  });

  it("C13 깨끗한 폴더(프로젝트 있음·없음) — 문제 없음 한 줄, 종료코드 0", () => {
    const empty = run("ko");
    expect(empty.code).toBe(0);
    expect(empty.out.split(CATALOGS.ko.sponge.doctor.clean)).toHaveLength(2);

    createProjects(dataDir, ["plain"]);
    writeHomeFile(dataDir, "plain", "memory.md", "# memory\nnothing old\n");
    const clean = run("ko");
    expect(clean.code).toBe(0);
    expect(clean.out).toContain(CATALOGS.ko.sponge.doctor.clean);
    expect(clean.out).not.toContain("→");
  });

  it("C15 영어 설정이면 영어 카탈로그 문구로, 한글 없이", () => {
    seedThreePlaces();
    const { out } = run("en");
    expect(out).toContain(CATALOGS.en.sponge.doctor.replacements.skill_run);
    expect(out).toContain("line 2");
    expect(HANGUL.test(out)).toBe(false);
  });

  it("C11d 실제 진입점(bin/sponge.js doctor)을 격리 SPONGE_DATA_DIR 로 — 같은 세 줄, 종료코드 1", () => {
    seedThreePlaces();
    const result = spawnSync(process.execPath, [path.join(REPO_ROOT, "bin", "sponge.js"), "doctor"], {
      env: { ...process.env, SPONGE_DATA_DIR: dataDir },
      encoding: "utf-8",
      timeout: 60_000,
    });
    expect(result.status, result.stderr).toBe(1);
    const hits = result.stdout.split("\n").filter((l) => l.includes("skill_run →"));
    expect(hits).toHaveLength(3);
    expect(hits.some((l) => l.includes("morning crawl"))).toBe(true);
  }, 60_000);
});

function seedShared(): void {
  writeSharedSkillFile(dataDir, "news/SKILL.md", "a\nb\nc\nd\nuse skill_run\n");
  writeConfigCron(dataDir, { jobs: [{ id: "j1", name: "morning", message: "collect\nskill_run it" }] });
}

describe("T-1202 runDoctorCommand — 공용", () => {
  const sharedWord = CATALOGS.ko.sponge.doctor.shared;

  it("D1 공용 스킬·설정 예약의 걸림을 공용 문구로 보고한다; 종료코드 1", () => {
    seedShared();
    const { code, out } = run("ko");
    const hits = out.split("\n").filter((l) => l.includes("skill_run →"));
    expect(hits).toHaveLength(2);
    for (const line of hits) {
      expect(line).toContain(sharedWord);
      expect(line).toContain(CATALOGS.ko.sponge.doctor.replacements.skill_run);
    }
    expect(hits.find((l) => l.includes(path.join("news", "SKILL.md")))).toContain("5번째 줄");
    expect(hits.find((l) => l.includes("morning"))).toContain("2번째 줄");
    expect(out).not.toContain(CATALOGS.ko.sponge.doctor.clean);
    expect(code).toBe(1);
  });

  it("D2 프로젝트 걸림과 함께 — 공용 줄에는 프로젝트 이름이 붙지 않는다", () => {
    seedThreePlaces();
    seedShared();
    const hits = run("ko").out.split("\n").filter((l) => l.includes("skill_run →"));
    expect(hits).toHaveLength(5);
    expect(hits.filter((l) => l.startsWith("⚠️  crawl"))).toHaveLength(3);
    const sharedLines = hits.filter((l) => l.includes(sharedWord));
    expect(sharedLines).toHaveLength(2);
    for (const line of sharedLines) expect(line).not.toContain("crawl");
  });

  it("D3 깨진 설정만 있어도 문제 없음이라 하지 않고 공용 문구로 알린다", () => {
    writeBrokenConfig(dataDir);
    const { code, out } = run("ko");
    expect(out).not.toContain(CATALOGS.ko.sponge.doctor.clean);
    expect(out).toContain(`❌ ${sharedWord}`);
    expect(out).toContain("sponge.config.json");
    expect(code).toBe(1);
  });

  it("D4 옛 이름 없는 공용 출처는 문제 없음, 종료코드 0", () => {
    writeSharedSkillFile(dataDir, "news/SKILL.md", "all fine\n");
    writeConfigCron(dataDir, { jobs: [{ id: "j1", message: "collect" }] });
    const { code, out } = run("ko");
    expect(code).toBe(0);
    expect(out.split(CATALOGS.ko.sponge.doctor.clean)).toHaveLength(2);
  });

  it("D5 레지스트리를 못 읽으면 기존처럼 - 로 표기하고 공용 문구는 쓰지 않는다", () => {
    createProjects(dataDir, ["a"]);
    writeFileSync(dataLayout(dataDir).projectRegistryFile, "{ broken");
    const { code, out } = run("ko");
    expect(out).toContain("❌ -");
    expect(out).not.toContain(sharedWord);
    expect(code).toBe(1);
  });

  it("D6 영어 설정이면 영어 공용 문구로, 한글 없이", () => {
    seedShared();
    const { out } = run("en");
    expect(out).toContain(CATALOGS.en.sponge.doctor.shared);
    expect(HANGUL.test(out)).toBe(false);
  });

  it("D7 실제 진입점(bin/sponge.js doctor) — 공용 두 줄, 종료코드 1", () => {
    seedShared();
    const result = spawnSync(process.execPath, [path.join(REPO_ROOT, "bin", "sponge.js"), "doctor"], {
      env: { ...process.env, SPONGE_DATA_DIR: dataDir },
      encoding: "utf-8",
      timeout: 60_000,
    });
    expect(result.status, result.stderr).toBe(1);
    const hits = result.stdout.split("\n").filter((l) => l.includes("skill_run →"));
    expect(hits).toHaveLength(2);
    expect(hits.some((l) => l.includes("morning"))).toBe(true);
  }, 60_000);
});

describe("T-1520 doctor — 프로젝트 목록을 못 읽으면 무엇이 멈췄는지 말한다", () => {
  const stoppedLine = (locale: "ko" | "en") =>
    CATALOGS[locale].sponge.doctor.registryUnreadable.replace("{{path}}", dataLayout(dataDir).projectRegistryFile);

  it("T-1520 D3 깨진 레지스트리 — 기존 읽지 못함 줄과 결과 줄이 둘 다, 종료코드 1 — ko·en", () => {
    createProjects(dataDir, ["a"]);
    writeFileSync(dataLayout(dataDir).projectRegistryFile, "{ broken");
    for (const locale of ["ko", "en"] as const) {
      const { code, out } = run(locale);
      expect(out).toContain("❌ -");
      expect(out).toContain(stoppedLine(locale));
      expect(code).toBe(1);
    }
  });

  it("T-1520 D4 정상 레지스트리·다른 문제 없음 — 결과 줄 없음, 종료코드 0", () => {
    createProjects(dataDir, ["a"]);
    const { code, out } = run("ko");
    expect(out).not.toContain(stoppedLine("ko"));
    expect(code).toBe(0);
  });
});

describe("T-1760 doctor — 형식 때문에 읽기 전용인 파일", () => {
  function runWith(newerFormat: NewerFormatFiles, locale: "ko" | "en" = "ko"): { code: number; out: string } {
    let out = "";
    const code = runDoctorCommand({
      dataDir,
      scan: (dir) => readUserTextSources(dir, locale),
      text: spongeText(locale).doctor,
      stdout: (text) => {
        out += text;
      },
      newerFormat,
    });
    return { code, out };
  }
  const file = (kind: "version" | "fields" | "older"): NewerFormatFile => ({
    path: `/s/${kind}.json`,
    name: `${kind}.json`,
    newer: kind === "fields" ? { kind, paths: ["/x"] } : { kind, found: 3, known: 2 },
  });
  const scanFailed = (locale: "ko" | "en"): string =>
    spongeText(locale).doctor.unreadable("-", dataLayout(dataDir).stateDir, "no access");

  it.each(["version", "fields", "older"] as const)(
    "T-1760 DR-1 %s 파일 하나면 채널의 기동 알림과 같은 문장, 종료코드 1 — ko·en",
    (kind) => {
      for (const locale of ["ko", "en"] as const) {
        const { code, out } = runWith({ files: [file(kind)] }, locale);
        expect(out.split(gatewayText(locale).newerFormatFiles([file(kind)]))).toHaveLength(2);
        expect(out).not.toContain(spongeText(locale).doctor.clean);
        expect(code).toBe(1);
        if (locale === "en") expect(HANGUL.test(out)).toBe(false);
      }
    },
  );

  it("T-1760 DR-2 없거나 주입하지 않으면 문제 없음 한 번, 종료코드 0", () => {
    for (const result of [runWith({ files: [] }), run("ko")]) {
      expect(result.out.split(spongeText("ko").doctor.clean)).toHaveLength(2);
      expect(result.code).toBe(0);
    }
  });

  it("T-1760 DR-3·DR-4 훑지 못하면 읽지 못했습니다 줄과 종료코드 1 — 이미 안 파일이 있으면 그 문장도", () => {
    for (const locale of ["ko", "en"] as const) {
      const failed = runWith({ files: [], scanError: new Error("no access") }, locale);
      expect(failed.out).toContain(scanFailed(locale));
      expect(failed.out).not.toContain(spongeText(locale).doctor.clean);
      expect(failed.code).toBe(1);

      const both = runWith({ files: [file("version")], scanError: new Error("no access") }, locale);
      expect(both.out).toContain(scanFailed(locale));
      expect(both.out).toContain(gatewayText(locale).newerFormatFiles([file("version")]));
      expect(both.code).toBe(1);
    }
  });

  it("T-1760 DR-5 실제 진입점(bin/sponge.js doctor) — 설정·상태 파일을 각각 알리고 바이트를 바꾸지 않는다; 정상이면 0", () => {
    createProjects(dataDir, ["a"]);
    const { configFile } = dataLayout(dataDir);
    const { cronFile } = dataLayout(dataDir).projectState("a");
    const cases = [
      { config: 2, cron: 2, named: configFile },
      { config: 1, cron: 9, named: cronFile },
      { config: 1, cron: 2, named: undefined },
    ];
    for (const { config, cron, named } of cases) {
      for (const [target, content] of [
        [configFile, JSON.stringify({ version: config, language: "ko" })],
        [cronFile, JSON.stringify({ version: cron, jobs: [] })],
      ] as const) {
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, content);
      }
      const before = [readFileSync(configFile, "utf-8"), readFileSync(cronFile, "utf-8")];
      const result = spawnSync(process.execPath, [path.join(REPO_ROOT, "bin", "sponge.js"), "doctor"], {
        env: { ...process.env, SPONGE_DATA_DIR: dataDir },
        encoding: "utf-8",
        timeout: 60_000,
      });
      expect(result.status, result.stdout + result.stderr).toBe(named === undefined ? 0 : 1);
      if (named !== undefined) {
        expect(result.stdout).toContain(named);
        expect(result.stdout).not.toContain(CATALOGS.ko.sponge.doctor.clean.trim());
      }
      expect([readFileSync(configFile, "utf-8"), readFileSync(cronFile, "utf-8")]).toEqual(before);
    }
  }, 120_000);
});

describe("T-1523 doctor 의 설정 엔트리 점검", () => {
  const configFile = () => dataLayout(dataDir).configFile;
  const writeConfig = (config: unknown) => {
    mkdirSync(path.dirname(configFile()), { recursive: true });
    writeFileSync(configFile(), JSON.stringify(config));
  };
  async function runWithConfig(config: unknown | undefined, locale: "ko" | "en" = "ko"): Promise<{ code: number; out: string }> {
    if (config !== undefined) writeConfig(config);
    const issues = await readConfigEntryIssues(configFile());
    let out = "";
    const code = runDoctorCommand({
      dataDir,
      scan: (dir) => readUserTextSources(dir, locale),
      text: spongeText(locale).doctor,
      stdout: (text) => {
        out += text;
      },
      configIssues: { file: configFile(), issues },
    });
    return { code, out };
  }
  const configLines = (out: string) => out.split("\n").filter((l) => l.includes("providers.") || l.includes("channels."));

  it("T-1523 D1 apiKey:12345 — providers.openai.apiKey 를 가리키는 줄, 종료코드 1", async () => {
    const { code, out } = await runWithConfig({ providers: { openai: { apiKey: 12345 } } });
    expect(configLines(out)).toHaveLength(1);
    expect(configLines(out)[0]).toContain("providers.openai.apiKey");
    expect(out).not.toContain(CATALOGS.ko.sponge.doctor.clean);
    expect(code).toBe(1);
  });

  it("T-1523 D2 깨끗한 설정 — 설정 줄 없음, 종료코드 0", async () => {
    const { code, out } = await runWithConfig({ providers: { anthropic: { apiKey: "k" } }, channels: { cli: { enabled: true } } });
    expect(configLines(out)).toHaveLength(0);
    expect(out).toContain(CATALOGS.ko.sponge.doctor.clean);
    expect(code).toBe(0);
  });

  it("T-1523 D3 영어 설정이면 영어 문구로, 한글 없이", async () => {
    const { out } = await runWithConfig({ providers: { openai: { apiKey: 12345 } } }, "en");
    expect(configLines(out)[0]).toContain("wrong value type");
    expect(HANGUL.test(out)).toBe(false);
  });

  it("T-1523 D4 틀린 값 안의 비밀 문자열은 출력에 없다", async () => {
    const { out } = await runWithConfig({ providers: { openai: { apiKey: ["sk-SECRET-1523"] } } });
    expect(configLines(out)).toHaveLength(1);
    expect(out).not.toContain("sk-SECRET-1523");
  });

  it("T-1523 D5 설정 파일이 없으면 설정 줄 없음, 종료코드 0", async () => {
    const { code, out } = await runWithConfig(undefined);
    expect(configLines(out)).toHaveLength(0);
    expect(code).toBe(0);
  });

  it("T-1523 D6 실제 진입점(bin/sponge.js doctor) — 설정 줄이 있고 종료코드 1", () => {
    writeConfig({ providers: { openai: { apiKey: 12345 } } });
    const result = spawnSync(process.execPath, [path.join(REPO_ROOT, "bin", "sponge.js"), "doctor"], {
      env: { ...process.env, SPONGE_DATA_DIR: dataDir },
      encoding: "utf-8",
      timeout: 60_000,
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain("providers.openai.apiKey");
  }, 60_000);
});

describe("T-1711 doctor — 객체가 아닌 설정·깨진 설정", () => {
  const configFile = () => dataLayout(dataDir).configFile;
  const writeRaw = (body: string) => {
    mkdirSync(path.dirname(configFile()), { recursive: true });
    writeFileSync(configFile(), body, { mode: 0o600 });
  };
  const configLines = (out: string) => out.split("\n").filter((l) => l.includes("sponge.config.json"));
  /** The whole command the way the entrypoint wires it: the scan and the config entry check together. */
  async function doctor(locale: "ko" | "en" = "ko"): Promise<{ code: number; out: string }> {
    const issues = await readConfigEntryIssues(configFile());
    let out = "";
    const code = runDoctorCommand({
      dataDir,
      scan: (dir) => readUserTextSources(dir, locale),
      text: spongeText(locale).doctor,
      stdout: (text) => {
        out += text;
      },
      configIssues: { file: configFile(), issues },
    });
    return { code, out };
  }

  it("T-1711 C1 설정이 [] 이면 문법 오류와 같은 읽지 못함 줄 하나, 문제 없음 없음, 종료코드 1", async () => {
    writeRaw("[]");
    const { code, out } = await doctor();
    const line = CATALOGS.ko.sponge.doctor.unreadable
      .replace("{{project}}", CATALOGS.ko.sponge.doctor.shared)
      .replace("{{location}}", path.relative(dataDir, configFile()))
      .replace("{{reason}}", describeCorruptReason({ kind: "not-object" }, "ko"))
      .trimEnd();
    expect(configLines(out)).toEqual([line]);
    expect(out).not.toContain(CATALOGS.ko.sponge.doctor.clean);
    expect(code).toBe(1);
  });

  it("T-1711 C2 깨진 설정 속 키 조각은 출력에 없다", async () => {
    writeRaw('{"apiKey": sk-LEAKCHECK123');
    const { code, out } = await doctor();
    expect(configLines(out)).toHaveLength(1);
    expect(out).not.toContain("LEAKCHECK");
    expect(out).not.toContain("sk-");
    expect(code).toBe(1);
  });

  it.skipIf(process.getuid?.() === 0)("T-2329 D3 설정을 열지 못하면 줄 하나, 문제 없음 없음, 종료코드 1", async () => {
    writeRaw("{}");
    chmodSync(configFile(), 0o000);
    const { code, out } = await doctor();
    expect(configLines(out)).toHaveLength(1);
    expect(out).not.toContain(CATALOGS.ko.sponge.doctor.clean);
    expect(code).toBe(1);
  });

  it("T-1711 C3 실제 진입점(bin/sponge.js doctor) — 설정 [] 이면 설정 경로 줄과 종료코드 1", () => {
    writeRaw("[]");
    const result = spawnSync(process.execPath, [path.join(REPO_ROOT, "bin", "sponge.js"), "doctor"], {
      env: { ...process.env, SPONGE_DATA_DIR: dataDir },
      encoding: "utf-8",
      timeout: 60_000,
    });
    expect(result.status, result.stderr).toBe(1);
    expect(configLines(result.stdout)).toHaveLength(1);
    expect(result.stdout).not.toContain(CATALOGS.ko.sponge.doctor.clean);
    expect(result.stdout).not.toContain(CATALOGS.en.sponge.doctor.clean);
  }, 60_000);

  it("T-1711 C4 이유 문장은 설정 언어를 따른다", async () => {
    writeRaw("[]");
    const en = await doctor("en");
    const ko = await doctor("ko");
    expect(en.out).toContain(describeCorruptReason({ kind: "not-object" }, "en"));
    expect(HANGUL.test(en.out)).toBe(false);
    expect(ko.out).toContain(describeCorruptReason({ kind: "not-object" }, "ko"));
  });
});

describe("T-046 doctor 의 브라우저 줄 (design D13)", () => {
  function runWith(browser: Parameters<typeof runDoctorCommand>[0]["browser"]): { code: number; out: string } {
    let out = "";
    const code = runDoctorCommand({
      dataDir,
      scan: (dir) => readUserTextSources(dir, "ko"),
      text: spongeText("ko").doctor,
      stdout: (text) => {
        out += text;
      },
      ...(browser ? { browser } : {}),
    });
    return { code, out };
  }

  it("Chrome 이 있으면 경로를 보이고, 없거나 화면이 없으면 이유를 보인다 — 종료 코드는 그대로", () => {
    const base = runWith(undefined);
    const found = runWith({ ok: true, chromePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" });
    const missing = runWith({ ok: false, reason: "no-chrome" });
    const headless = runWith({ ok: false, reason: "no-display" });
    expect(found.out).toContain("/Applications/Google Chrome.app");
    expect(missing.out).toContain(CATALOGS.ko.sponge.doctor.browserReasons["no-chrome"]);
    expect(headless.out).toContain(CATALOGS.ko.sponge.doctor.browserReasons["no-display"]);
    expect(base.out).not.toContain("Chrome");
    expect([found.code, missing.code, headless.code]).toEqual([base.code, base.code, base.code]);
  });
});

describe("T-1824 runDoctorCommand — 실행 중인 Gateway 의 상태판", () => {
  const REGISTRY = { id: "projectRegistry", text: "  ⚠ 상태판: 프로젝트 목록" };
  const NEWER = { id: "newerFormat", text: "  ⚠ 상태판: 새 형식 파일" };
  const SESSION = { id: "sessionStore", text: "  ⚠ 상태판: 세션 파일 쓰기 실패 2회" };

  function runWith(
    gatewayNotices: readonly { id: string; text: string }[] | "unreachable",
    locale: "ko" | "en" = "ko",
  ): { code: number; out: string } {
    let out = "";
    const code = runDoctorCommand({
      dataDir,
      scan: (dir) => readUserTextSources(dir, locale),
      text: spongeText(locale).doctor,
      stdout: (text) => {
        out += text;
      },
      gatewayNotices,
    });
    return { code, out };
  }

  it("SN-L5 doctor 가 스스로 읽는 항목(프로젝트 목록·새 형식)은 빼고 나머지를 한 번씩 내며 찾음(종료 1)이다", () => {
    const { code, out } = runWith([REGISTRY, NEWER, SESSION]);
    expect(out).not.toContain(REGISTRY.text);
    expect(out).not.toContain(NEWER.text);
    expect(out.split(SESSION.text)).toHaveLength(2);
    expect(out).toContain(CATALOGS.ko.sponge.doctor.gatewayNotices.trim());
    expect(out).not.toContain(CATALOGS.ko.sponge.doctor.clean.trim());
    expect(code).toBe(1);
  });

  it("SN-L6 Gateway 에 묻지 못하면 정보 한 줄 — 종료 코드는 다른 검사가 정한다 (깨끗하면 0) — ko·en", () => {
    for (const locale of ["ko", "en"] as const) {
      const { code, out } = runWith("unreachable", locale);
      expect(out).toContain(CATALOGS[locale].sponge.doctor.gatewayUnreachable.trim());
      expect(out).toContain(CATALOGS[locale].sponge.doctor.clean.trim());
      expect(code).toBe(0);
      if (locale === "en") expect(out).not.toMatch(HANGUL);
    }
  });

  it("SN-L7 notices 공급이 없으면 출력·종료 코드가 지금과 같다", () => {
    const before = run();
    const { code, out } = runWith([]);
    expect(out).toBe(before.out);
    expect(code).toBe(before.code);
  });

  it("SN-L8 notices 가 doctor 가 스스로 읽는 항목뿐이면 Gateway 줄이 없고 종료 코드는 자체 검사가 정한다", () => {
    const { code, out } = runWith([REGISTRY, NEWER]);
    expect(out).not.toContain(CATALOGS.ko.sponge.doctor.gatewayNotices.trim());
    expect(out).toContain(CATALOGS.ko.sponge.doctor.clean.trim());
    expect(code).toBe(0);
  });
});

