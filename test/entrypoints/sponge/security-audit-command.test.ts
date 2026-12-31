/**
 * The `sponge security audit` command is the entrypoint that reads the gateway env vars and injects
 * them into the runner (design 20261018_ambient-state-rules D4).
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { beforeEach } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { makeTempDirAsync, cleanupDirAsync } from "../../helpers/temp-dir.js";

vi.mock("../../../src/platform/security/audit-runner.js", () => ({
  runSecurityAudit: vi.fn().mockResolvedValue({
    findings: [],
    summary: { critical: 0, warning: 0, info: 0 },
    timestamp: "t",
  }),
}));

import { runSecurityAudit } from "../../../src/platform/security/audit-runner.js";
import { runSecurityAuditCommand } from "../../../src/entrypoints/sponge/commands/security-audit.js";
import { checkGatewayConfig } from "../../../src/core/security/gateway-audit.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

describe("security audit command", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it("A5 SPONGE_HOST·SPONGE_GATEWAY_TOKEN 을 읽어 runner 에 gatewayEnv 로 넘긴다", async () => {
    vi.stubEnv("SPONGE_HOST", "h");
    vi.stubEnv("SPONGE_GATEWAY_TOKEN", "t");
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await runSecurityAuditCommand([], "en");
    expect(vi.mocked(runSecurityAudit)).toHaveBeenCalledWith(
      expect.objectContaining({ gatewayEnv: { host: "h", authToken: "t" } }),
    );
  });

  it("A8 --deep 을 넘겨도 정상 종료하고 runner 인자에 deep 이 없다", async () => {
    vi.mocked(runSecurityAudit).mockClear();
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await runSecurityAuditCommand(["--deep"], "en");
    expect(process.exitCode).toBe(0);
    // A boolean, not the argument itself: it carries the Gateway token read from the environment.
    expect("deep" in vi.mocked(runSecurityAudit).mock.calls[0]![0]).toBe(false);
  });

  it("T-1555 SA-6 명령이 받은 locale 을 runner 에 넘긴다", async () => {
    vi.mocked(runSecurityAudit).mockClear();
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await runSecurityAuditCommand([], "ko");
    expect(vi.mocked(runSecurityAudit)).toHaveBeenCalledWith(expect.objectContaining({ locale: "ko" }));
  });

  it("T-1555 SA-7 --json 의 finding message 도 설정 언어를 따르고 checkId 는 그대로다", async () => {
    // The runner stand-in words its finding with the real gateway check in the locale it was handed.
    vi.mocked(runSecurityAudit).mockImplementationOnce(async (opts) => {
      const findings = checkGatewayConfig({ port: 3000, hasAuthToken: true, bindHost: "0.0.0.0" }, opts.locale);
      return { findings, summary: { critical: 0, warning: findings.length, info: 0 }, timestamp: "t" };
    });
    const written: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    await runSecurityAuditCommand(["--json"], "ko");
    const report = JSON.parse(written.join("")) as { findings: Array<{ checkId: string; message: string }> };
    const bind = report.findings.find((f) => f.checkId === "gateway.non-loopback-bind");
    expect(bind).toBeDefined();
    expect(bind!.message).toMatch(/[가-힣]/);
  });
});

/** What `sponge security audit` prints for `defects()`, letter for letter. `<D>` is the data folder. */
const EN_PRETTY = `sponge security audit report — <T>

❌ config.plain-secret                 Plain-text credential (anthropic_api_key) detected in config
   → First run: chmod 600 <D>/config/sponge.config.json. If someone may already have read it, issue a new key or token.
❌ gateway.non-loopback-bind           Gateway is bound to a non-loopback address (0.0.0.0)
   → Bind to 127.0.0.1 (default) or set gateway.authToken — without a token, a non-loopback bind exposes secrets and RPCs to the local network.
⚠️  fs.state-dir-permissions            State directory is accessible by group/others (mode 755): <D>/state
   → Run: chmod 700 <D>/state
❌ fs.config-world-readable            Config file is readable by group/others (mode 644): <D>/config/sponge.config.json
   → Run: chmod 600 <D>/config/sponge.config.json
⚠️  fs.sessions-dir-permissions         Sessions directory is accessible by group/others (mode 777): <D>/state/projects
   → Run: chmod 700 <D>/state/projects
❌ hook.world-writable                 Hook file is writable by group/others (mode 777): <D>/config/hooks/a.js
   → Run: chmod go-w <D>/config/hooks/a.js
ℹ️  hook.not-executable                 Hook file is not executable: <D>/config/hooks/b.js
   → Run: chmod +x <D>/config/hooks/b.js

Summary: 4 critical · 2 warning · 1 info
Exit code: 1 (critical findings present)
`;

const finding = (
  checkId: string,
  severity: string,
  message: string,
  file?: string,
  remediation?: string,
): Record<string, string> => ({
  checkId,
  severity,
  message,
  ...(file !== undefined ? { path: file } : {}),
  ...(remediation !== undefined ? { remediation } : {}),
});

/** The `--json` report for the same fixture. Key order is part of the bytes. */
const EN_JSON_REPORT = {
  findings: [
    finding(
      "config.plain-secret",
      "critical",
      "Plain-text credential (anthropic_api_key) detected in config",
      "<D>/config/sponge.config.json",
      "First run: chmod 600 <D>/config/sponge.config.json. If someone may already have read it, issue a new key or token.",
    ),
    finding(
      "gateway.non-loopback-bind",
      "critical",
      "Gateway is bound to a non-loopback address (0.0.0.0)",
      undefined,
      "Bind to 127.0.0.1 (default) or set gateway.authToken — without a token, a non-loopback bind exposes secrets and RPCs to the local network.",
    ),
    finding(
      "fs.state-dir-permissions",
      "warning",
      "State directory is accessible by group/others (mode 755): <D>/state",
      "<D>/state",
      "Run: chmod 700 <D>/state",
    ),
    finding(
      "fs.config-world-readable",
      "critical",
      "Config file is readable by group/others (mode 644): <D>/config/sponge.config.json",
      "<D>/config/sponge.config.json",
      "Run: chmod 600 <D>/config/sponge.config.json",
    ),
    finding(
      "fs.sessions-dir-permissions",
      "warning",
      "Sessions directory is accessible by group/others (mode 777): <D>/state/projects",
      "<D>/state/projects",
      "Run: chmod 700 <D>/state/projects",
    ),
    finding(
      "hook.world-writable",
      "critical",
      "Hook file is writable by group/others (mode 777): <D>/config/hooks/a.js",
      "<D>/config/hooks/a.js",
      "Run: chmod go-w <D>/config/hooks/a.js",
    ),
    finding(
      "hook.not-executable",
      "info",
      "Hook file is not executable: <D>/config/hooks/b.js",
      "<D>/config/hooks/b.js",
      "Run: chmod +x <D>/config/hooks/b.js",
    ),
  ],
  summary: { critical: 4, warning: 2, info: 1 },
  timestamp: "<T>",
};

describe("T-1644·T-1645 security audit 보고서는 설정 언어를 따른다", () => {
  let dir: string;
  let config: string;

  beforeEach(async () => {
    vi.mocked(runSecurityAudit).mockClear();
    dir = await makeTempDirAsync("sponge-audit-command-");
    config = path.join(dir, "config", "sponge.config.json");
    vi.stubEnv("SPONGE_DATA_DIR", dir);
    vi.stubEnv("SPONGE_HOST", "0.0.0.0");
    vi.stubEnv("SPONGE_GATEWAY_TOKEN", undefined);
    vi.stubEnv("PORT", undefined);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = undefined;
    await cleanupDirAsync(dir);
  });

  /** Every check finds something; four findings are critical. */
  async function defects(): Promise<void> {
    const hooks = path.join(dir, "config", "hooks");
    const sessions = path.join(dir, "state", "projects");
    await fs.mkdir(hooks, { recursive: true, mode: 0o700 });
    await fs.mkdir(sessions, { recursive: true });
    await fs.writeFile(config, JSON.stringify({ apiKey: "sk-ant-api03-abcdefghijklmnopqrstu" }));
    await fs.writeFile(path.join(hooks, "a.js"), "");
    await fs.writeFile(path.join(hooks, "b.js"), "");
    await fs.chmod(config, 0o644);
    await fs.chmod(path.join(dir, "state"), 0o755);
    await fs.chmod(sessions, 0o777);
    await fs.chmod(path.join(hooks, "a.js"), 0o777);
    await fs.chmod(path.join(hooks, "b.js"), 0o644);
  }

  /** Runs the command once with the real runner and returns what it printed, with the folder and time masked. */
  async function run(argv: string[], locale: "ko" | "en"): Promise<{ out: string; exitCode: unknown }> {
    const actual = await vi.importActual<typeof import("../../../src/platform/security/audit-runner.js")>(
      "../../../src/platform/security/audit-runner.js",
    );
    vi.mocked(runSecurityAudit).mockImplementationOnce(actual.runSecurityAudit);
    return print(argv, locale);
  }

  async function print(argv: string[], locale: "ko" | "en"): Promise<{ out: string; exitCode: unknown }> {
    const written: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    await runSecurityAuditCommand(argv, locale);
    spy.mockRestore();
    const out = written
      .join("")
      .replaceAll(dir, "<D>")
      .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "<T>");
    return { out, exitCode: process.exitCode };
  }

  /** Each finding line up to the end of its check id (mark and padding included). */
  const linePrefixes = (out: string): string[] =>
    out.split("\n").flatMap((line) => /^\S+ +(?:config|gateway|fs|hook)\.[\w-]+ +/.exec(line)?.[0] ?? []);

  it("T-1645 C6 발견이 없으면 ko 는 한글 보고서, 종료 코드 줄은 두 언어 모두 없고 en 은 그대로다", async () => {
    const clean = { findings: [], summary: { critical: 0, warning: 0, info: 0 }, timestamp: "<T>" };
    vi.mocked(runSecurityAudit).mockResolvedValueOnce(clean);
    const ko = await print([], "ko");
    vi.mocked(runSecurityAudit).mockResolvedValueOnce(clean);
    const en = await print([], "en");
    const lines = ko.out.trimEnd().split("\n");
    expect(lines[0]).toContain("sponge security audit");
    expect(lines).toHaveLength(5);
    expect(lines[2]).toMatch(/^✅ .*[가-힣]/);
    expect(lines[4]).toMatch(/요약.*심각 0 · 경고 0 · 정보 0/);
    expect(ko.out).not.toMatch(/No security issues found|Summary|Exit code|종료 코드/);
    expect(en.out).toBe(
      "sponge security audit report — <T>\n\n✅ No security issues found.\n\nSummary: 0 critical · 0 warning · 0 info\n",
    );
    expect(ko.exitCode).toBe(0);
    expect(en.exitCode).toBe(0);
  });

  it("T-1644·T-1645 C7 critical 이 있으면 ko·en 의 종료 코드·줄 접두가 같고 en 출력은 글자까지 같다", async () => {
    await defects();
    const mode = (await fs.stat(config)).mode;
    const ko = await run(["--how-to-fix"], "ko");
    const en = await run(["--how-to-fix"], "en");
    expect(en.out).toBe(EN_PRETTY);
    expect(ko.exitCode).toBe(1);
    expect(en.exitCode).toBe(1);
    expect(ko.out.split("\n")).toHaveLength(en.out.split("\n").length);
    expect(linePrefixes(ko.out)).toEqual(linePrefixes(en.out));
    expect(linePrefixes(ko.out)).toHaveLength(7);
    expect(ko.out).toMatch(/^요약: 심각 4 · 경고 2 · 정보 1$/m);
    expect(ko.out).toMatch(/^종료 코드: 1 .*[가-힣]/m);
    expect(ko.out).not.toMatch(/Summary|Exit code|Run:/);
    expect((await fs.stat(config)).mode).toBe(mode);
  });

  it("T-1645 C7b critical 이 없으면 종료 코드 줄이 두 언어 모두 없다", async () => {
    vi.stubEnv("SPONGE_HOST", undefined);
    await fs.mkdir(path.dirname(config), { recursive: true });
    await fs.writeFile(config, "{}", { mode: 0o600 });
    const ko = await run([], "ko");
    const en = await run([], "en");
    expect(en.out).toContain("0 critical");
    expect(en.out).not.toContain("Exit code");
    expect(ko.out).toContain("심각 0");
    expect(ko.out).not.toContain("종료 코드");
    expect(ko.exitCode).toBe(0);
    expect(en.exitCode).toBe(0);
  });

  const KEY = "sk-ant-api03-abcdefghijklmnopqrstu";
  const checkLines = (out: string, prefix: string): string[] =>
    linePrefixes(out).filter((line) => line.includes(` ${prefix}`));

  /**
   * The report for a config that holds a key but cannot be used: said once, nothing in the file judged, no key
   * printed. This block's env bind (`0.0.0.0`, no token) is still critical, so the command exits 1.
   */
  async function expectConfigUnchecked(): Promise<void> {
    const pretty = await run(["--how-to-fix"], "en");
    const json = await run(["--json"], "en");
    expect(checkLines(pretty.out, "config.unreadable")).toHaveLength(1);
    expect(checkLines(pretty.out, "config.plain-secret")).toHaveLength(0);
    expect(checkLines(pretty.out, "gateway.")).toEqual([expect.stringMatching(/^❌ gateway\.non-loopback-bind /)]);
    expect(pretty.out.indexOf("config.unreadable")).toBeLessThan(pretty.out.indexOf("gateway.non-loopback-bind"));
    for (const printed of [pretty, json]) {
      expect(printed.out).not.toContain(KEY);
      expect(printed.exitCode).toBe(1);
    }
  }

  it("T-1699·T-1710 E1 깨진 설정은 config.unreadable 한 줄과 외부 바인드 critical 이고 파일 속 키가 없다", async () => {
    await fs.mkdir(path.dirname(config), { recursive: true });
    await fs.writeFile(config, `{"apiKey": ${KEY}`, { mode: 0o600 });
    await expectConfigUnchecked();
  });

  it("T-1710 E2 깨진 설정이라도 env 토큰이 있으면 Gateway 줄이 없고 종료 코드는 2 다", async () => {
    vi.stubEnv("SPONGE_GATEWAY_TOKEN", "t");
    await fs.mkdir(path.dirname(config), { recursive: true });
    await fs.writeFile(config, "{", { mode: 0o600 });
    const { out, exitCode } = await run([], "en");
    expect(checkLines(out, "config.unreadable")).toHaveLength(1);
    expect(checkLines(out, "gateway.")).toHaveLength(0);
    expect(exitCode).toBe(2);
  });

  it("T-1710 E3 실제 진입점(bin/sponge.js security audit) — 깨진 설정에 외부 바인드면 종료 코드 1, loopback 이면 2", async () => {
    await fs.chmod(dir, 0o700);
    await fs.mkdir(path.dirname(config), { recursive: true, mode: 0o700 });
    await fs.mkdir(path.join(dir, "state"), { recursive: true, mode: 0o700 });
    await fs.writeFile(config, "{", { mode: 0o600 });
    const audit = (host: string) => {
      const env: NodeJS.ProcessEnv = { ...process.env, SPONGE_DATA_DIR: dir, SPONGE_HOST: host };
      delete env["SPONGE_GATEWAY_TOKEN"];
      return spawnSync(process.execPath, [path.join(REPO_ROOT, "bin", "sponge.js"), "security", "audit"], {
        env,
        encoding: "utf-8",
        timeout: 60_000,
      });
    };
    const open = audit("0.0.0.0");
    expect(open.status, open.stdout + open.stderr).toBe(1);
    expect(open.stdout).toContain("gateway.non-loopback-bind");
    const local = audit("127.0.0.1");
    expect(local.status, local.stdout + local.stderr).toBe(2);
    expect(local.stdout).toContain("config.unreadable");
    expect(local.stdout).not.toContain("gateway.");
  }, 120_000);

  // T-2279 — what `sponge setup` writes by default must not fail the audit.
  describe("T-2279 설정에 적힌 봇 토큰", () => {
    const TOKEN = `123456789:${"aB3-x_9Z".repeat(5).slice(0, 35)}`;
    const TELEGRAM = { channels: { telegram: { enabled: true, botToken: TOKEN } } };
    const WITH_KEY = { ...TELEGRAM, providers: { anthropic: { apiKey: KEY } } };

    beforeEach(async () => {
      vi.stubEnv("SPONGE_HOST", "127.0.0.1");
      await fs.chmod(dir, 0o700);
      await fs.mkdir(path.dirname(config), { recursive: true, mode: 0o700 });
      await fs.mkdir(path.join(dir, "state"), { recursive: true, mode: 0o700 });
    });

    const save = (value: unknown): Promise<void> => fs.writeFile(config, JSON.stringify(value), { mode: 0o600 });

    type Report = { findings: Array<{ checkId: string; severity: string }>; summary: { critical: number } };

    it.each(["ko", "en"] as const)("BT-6 %s — 봇 토큰만 있으면 경고이고 종료 코드는 0 이다", async (locale) => {
      await save(TELEGRAM);
      const pretty = await run(["--how-to-fix"], locale);
      const json = await run(["--json"], locale);
      const report = JSON.parse(json.out) as Report;
      expect(report.findings.filter((f) => f.checkId === "config.plain-secret").map((f) => f.severity)).toEqual([
        "warning",
      ]);
      expect(report.summary.critical).toBe(0);
      expect(pretty.out).toContain("sponge.config.json");
      expect(pretty.out).not.toContain("TELEGRAM_BOT_TOKEN");
      expect(pretty.out).not.toMatch(/Exit code|종료 코드/);
      for (const printed of [pretty, json]) {
        expect(printed.exitCode).toBe(0);
        expect(printed.out).not.toContain(TOKEN);
      }
    });

    it("BT-7 provider 키가 함께 있어도 나만 읽는 파일이면 종료 코드는 0 이다", async () => {
      await save(WITH_KEY);
      const { out, exitCode } = await run(["--json"], "en");
      expect((JSON.parse(out) as Report).summary.critical).toBe(0);
      expect(exitCode).toBe(0);
    });

    it("BT-8 실제 진입점(bin/sponge.js security audit) — 봇 토큰만이어도, 키를 더해도 0", async () => {
      const audit = () => {
        const env: NodeJS.ProcessEnv = { ...process.env, SPONGE_DATA_DIR: dir, SPONGE_HOST: "127.0.0.1" };
        delete env["SPONGE_GATEWAY_TOKEN"];
        return spawnSync(process.execPath, [path.join(REPO_ROOT, "bin", "sponge.js"), "security", "audit"], {
          env,
          encoding: "utf-8",
          timeout: 60_000,
        });
      };
      for (const [value, status] of [[TELEGRAM, 0], [WITH_KEY, 0]] as const) {
        await save(value);
        const result = audit();
        expect(result.status, result.stdout + result.stderr).toBe(status);
        expect(result.stdout).toContain("config.plain-secret");
        expect(result.stdout + result.stderr).not.toContain(TOKEN);
      }
    }, 120_000);
  });

  it.skipIf(process.getuid?.() === 0)("T-1699·T-1710 E2b 읽을 수 없는 설정도 E1 과 같다", async () => {
    await fs.mkdir(path.dirname(config), { recursive: true });
    await fs.writeFile(config, JSON.stringify({ apiKey: KEY }), { mode: 0o600 });
    await fs.chmod(config, 0o000);
    await expectConfigUnchecked();
  });

  it("T-1700 E3 hooks 가 파일이어도 보고서가 나오고 다른 검사의 줄이 함께 있다", async () => {
    await fs.mkdir(path.dirname(config), { recursive: true });
    await fs.writeFile(config, "{}", { mode: 0o600 });
    await fs.writeFile(path.join(dir, "config", "hooks"), "");
    const { out } = await run([], "en");
    expect(checkLines(out, "hook.unreadable")).toHaveLength(1);
    expect(out).toContain("ENOTDIR");
    expect(checkLines(out, "gateway.").length).toBeGreaterThan(0);
    expect(checkLines(out, "fs.").length).toBeGreaterThan(0);
    expect(out).toContain("Summary:");
  });

  it("T-1699 E4 설정이 없으면 전처럼 Gateway 를 점검한다", async () => {
    const { out } = await run([], "en");
    expect(checkLines(out, "gateway.").length).toBeGreaterThan(0);
    expect(checkLines(out, "config.unreadable")).toHaveLength(0);
  });

  it("T-1644 C8 --json 은 문장만 언어를 따르고 en 은 글자까지 같다", async () => {
    await defects();
    const ko = await run(["--json"], "ko");
    const en = await run(["--json"], "en");
    expect(en.out).toBe(JSON.stringify(EN_JSON_REPORT, null, 2) + "\n");
    const koReport = JSON.parse(ko.out) as typeof EN_JSON_REPORT;
    const shape = (report: typeof EN_JSON_REPORT) => ({
      ...report,
      findings: report.findings.map((f) => ({ ...f, message: "", ...(f["remediation"] ? { remediation: "" } : {}) })),
    });
    expect(shape(koReport)).toEqual(shape(EN_JSON_REPORT));
    for (const f of koReport.findings) expect(f["message"]).toMatch(/[가-힣]/);
    expect(ko.exitCode).toBe(en.exitCode);
  });

  // T-2329 — exit codes, the renamed flag and the marks. stdout and stderr are kept apart.
  describe("T-2329 종료 코드·플래그 이름·표시", () => {
    async function run2(argv: string[], locale: "ko" | "en"): Promise<{ out: string; err: string; exitCode: unknown }> {
      const errors: string[] = [];
      const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
        errors.push(String(chunk));
        return true;
      });
      const result = await run(argv, locale);
      spy.mockRestore();
      return { ...result, err: errors.join("") };
    }

    /** Folders and a config nobody else can reach, on loopback: nothing to report until a test adds it. */
    async function quiet(configText: string): Promise<void> {
      vi.stubEnv("SPONGE_HOST", undefined);
      await fs.mkdir(path.dirname(config), { recursive: true, mode: 0o700 });
      await fs.mkdir(path.join(dir, "state"), { recursive: true, mode: 0o700 });
      await fs.writeFile(config, configText, { mode: 0o600 });
    }

    it.each(["ko", "en"] as const)("C1 %s — --how-to-fix 는 고치는 방법을 함께 내고 stderr 는 비어 있다", async (locale) => {
      await defects();
      const now = await run2(["--how-to-fix"], locale);
      if (locale === "en") expect(now.out).toBe(EN_PRETTY);
      expect(now.err).toBe("");
    });

    it.each(["ko", "en"] as const)("T-2336 %s — 옛 이름 --fix 는 모르는 플래그와 똑같이 무시된다", async (locale) => {
      await defects();
      const plain = await run2([], locale);
      const old = await run2(["--fix"], locale);
      const unknown = await run2(["--no-such-flag"], locale);
      const now = await run2(["--how-to-fix"], locale);
      const both = await run2(["--fix", "--how-to-fix"], locale);
      const json = await run2(["--json"], locale);
      const jsonOld = await run2(["--json", "--fix"], locale);
      expect(old).toEqual(plain);
      expect(unknown).toEqual(plain);
      expect(both).toEqual(now);
      expect(jsonOld).toEqual(json);
      for (const { err } of [plain, old, unknown, now, both, json, jsonOld]) expect(err).toBe("");
      expect(plain.out).not.toContain("→");
      expect(now.out).toContain("→");
    });

    it("C3 --json 의 stdout 은 --how-to-fix 와 함께여도 같은 JSON 이다", async () => {
      await defects();
      const plain = await run2(["--json"], "en");
      const now = await run2(["--json", "--how-to-fix"], "en");
      expect(now.out).toBe(plain.out);
      expect(JSON.parse(plain.out)).toEqual(EN_JSON_REPORT);
      expect([plain.err, now.err]).toEqual(["", ""]);
    });

    it("C4 플래그는 종료 코드를 바꾸지 않고, 없으면 고치는 방법 줄이 없다", async () => {
      await defects();
      const results = [await run2([], "en"), await run2(["--fix"], "en"), await run2(["--how-to-fix"], "en")];
      expect(results.map((r) => r.exitCode)).toEqual([1, 1, 1]);
      expect(results[0]!.out).not.toContain("→");
    });

    it.each([
      ["ko", "종료 코드: 2 (검사하지 못한 것이 있습니다)"],
      ["en", "Exit code: 2 (some checks could not be done)"],
    ] as const)("C5 %s — 검사하지 못한 것만 있으면 2 이고 마지막 줄이 까닭을 말한다", async (locale, last) => {
      await quiet("{");
      const { out, exitCode } = await run2([], locale);
      expect(exitCode).toBe(2);
      expect(out.trimEnd().split("\n").at(-1)).toBe(last);
      expect(checkLines(out, "config.unreadable")).toEqual([expect.stringMatching(/^⚠️ /)]);
    });

    it("C6 심각과 검사하지 못함이 함께면 1 이고 종료 코드 줄은 하나다", async () => {
      await quiet("{");
      await fs.chmod(config, 0o644);
      const { out, exitCode } = await run2([], "en");
      expect(exitCode).toBe(1);
      expect(out.split("\n").filter((l) => l.startsWith("Exit code:"))).toEqual(["Exit code: 1 (critical findings present)"]);
    });

    it("C7 경고뿐이면 0 이고 종료 코드 줄이 없다", async () => {
      await quiet(JSON.stringify({ apiKey: KEY }));
      const { out, exitCode } = await run2([], "en");
      expect(checkLines(out, "config.plain-secret")).toEqual([expect.stringMatching(/^⚠️ /)]);
      expect(exitCode).toBe(0);
      expect(out).not.toContain("Exit code");
    });

    it("C8 정보는 ℹ️ 로 찍혀 통과처럼 보이지 않는다", async () => {
      await quiet("{}");
      const hooks = path.join(dir, "config", "hooks");
      await fs.mkdir(hooks, { mode: 0o700 });
      await fs.writeFile(path.join(hooks, "b.js"), "", { mode: 0o600 });
      const { out } = await run2([], "en");
      expect(checkLines(out, "hook.not-executable")).toEqual([expect.stringMatching(/^ℹ️ /)]);
      expect(out).not.toContain("✅");
    });

    it("C9 실제로 발견이 없는 상태가 있고, 그때만 ✅ 한 줄이다", async () => {
      await quiet("{}");
      const { out, exitCode } = await run2([], "ko");
      expect(out.match(/✅/g)).toHaveLength(1);
      expect(out).toMatch(/^✅ .*문제가 없습니다/m);
      expect(exitCode).toBe(0);
    });

    it("C10 --json 의 종료 코드도 같은 규칙이다", async () => {
      const code = async () => (await run2(["--json"], "en")).exitCode;
      await quiet("{}");
      expect(await code()).toBe(0);
      await fs.writeFile(config, "{");
      expect(await code()).toBe(2);
      await fs.chmod(config, 0o644);
      expect(await code()).toBe(1);
      await fs.writeFile(config, "{}");
      expect(await code()).toBe(1);
    });
  });
});
