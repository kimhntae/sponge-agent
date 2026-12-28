import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { makeTempDirAsync, cleanupDirAsync } from "../../helpers/temp-dir.js";

vi.mock("../../../src/platform/security/fs-audit.js", () => ({
  checkFsPermissions: vi.fn().mockResolvedValue([]),
  checkDataDirPermissions: vi.fn().mockResolvedValue([]),
}));
vi.mock("../../../src/platform/security/hook-audit.js", () => ({
  checkHookFiles: vi.fn().mockResolvedValue([]),
}));
vi.mock("../../../src/platform/config/sponge-config.js", () => ({
  loadSpongeConfig: vi.fn().mockResolvedValue({}),
}));
vi.mock("../../../src/platform/config/config-file.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/platform/config/config-file.js")>()),
  readConfigFile: vi.fn().mockResolvedValue({ kind: "ok", config: {} }),
}));

import { runSecurityAudit } from "../../../src/platform/security/audit-runner.js";
import { auditExitCode } from "../../../src/core/security/audit-exit-code.js";
import { checkDataDirPermissions, checkFsPermissions } from "../../../src/platform/security/fs-audit.js";
import { checkHookFiles } from "../../../src/platform/security/hook-audit.js";
import { loadSpongeConfig } from "../../../src/platform/config/sponge-config.js";
import {
  describeCorruptReason,
  readConfigFile,
  type ConfigCorruptReason,
} from "../../../src/platform/config/config-file.js";

/** What the runner reads: a config file that parsed to `config`. */
const givenConfig = (config: Record<string, unknown>): void => {
  vi.mocked(readConfigFile).mockResolvedValue({ kind: "ok", config });
};

describe("runSecurityAudit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkFsPermissions).mockResolvedValue([]);
    givenConfig({});
  });

  it("T-2329 U1 모든 검사 클린 → 발견 0", async () => {
    const report = await runSecurityAudit({ locale: "en" });
    expect(report.findings).toEqual([]);
    expect(report.summary).toEqual({ critical: 0, warning: 0, info: 0 });
    expect(typeof report.timestamp).toBe("string");
  });

  it("config에 시크릿, 파일은 나만 읽음 → critical 0, warning >= 1", async () => {
    givenConfig({ apiKey: "sk-ant-api03-abcdefghijklmnopqrstu" });
    const report = await runSecurityAudit({ locale: "en" });
    expect(report.summary.critical).toBe(0);
    expect(report.summary.warning).toBeGreaterThanOrEqual(1);
  });

  it("fs-audit critical → summary.critical 반영", async () => {
    vi.mocked(checkFsPermissions).mockResolvedValue([
      { checkId: "fs.config-world-readable", severity: "critical", message: "test" },
    ]);
    const report = await runSecurityAudit({ locale: "en" });
    expect(report.summary.critical).toBeGreaterThanOrEqual(1);
  });

  it("T-2337 SA-08 데이터 폴더·config·projects·shared 를 이 순서로 건네고, 발견은 기존 파일 권한 발견 뒤에 온다", async () => {
    vi.stubEnv("SPONGE_DATA_DIR", "/d");
    vi.mocked(checkFsPermissions).mockResolvedValue([{ checkId: "fs.path-not-found", severity: "info", message: "test" }]);
    vi.mocked(checkDataDirPermissions).mockResolvedValueOnce([{ checkId: "fs.data-dir-permissions", severity: "warning", message: "test" }]);
    const report = await runSecurityAudit({ locale: "ko" });
    vi.unstubAllEnvs();
    expect(checkDataDirPermissions).toHaveBeenCalledWith(["/d", "/d/config", "/d/projects", "/d/shared"], "ko");
    expect(report.findings.map((f) => f.checkId)).toEqual(["fs.path-not-found", "fs.data-dir-permissions"]);
  });
});

describe("runSecurityAudit — gateway env 는 주입받는다 (design 20261018_ambient-state-rules D4)", () => {
  /** Whether the runner saw a token shows in how serious a bind beyond this computer is. */
  const openBind = async (gatewayEnv: { authToken?: string } = {}) =>
    (await runSecurityAudit({ locale: "en", gatewayEnv: { host: "0.0.0.0", ...gatewayEnv } })).findings.map((f) => [
      f.checkId,
      f.severity,
    ]);
  const TOKEN_SEEN = [["gateway.non-loopback-bind", "warning"]];
  const NO_TOKEN = [["gateway.non-loopback-bind", "critical"]];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkFsPermissions).mockResolvedValue([]);
    givenConfig({});
    vi.stubEnv("SPONGE_HOST", undefined);
    vi.stubEnv("SPONGE_GATEWAY_TOKEN", undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("A1 gatewayEnv.authToken 만 있어도 토큰이 있는 것으로 본다", async () => {
    expect(await openBind({ authToken: "t" })).toEqual(TOKEN_SEEN);
  });

  it("A2 env 토큰 없이 config 토큰만 있어도 토큰이 있는 것으로 본다", async () => {
    givenConfig({ gateway: { authToken: "t" } });
    expect(await openBind()).toEqual(TOKEN_SEEN);
  });

  it("A3 둘 다 없으면 토큰이 없는 것으로 본다", async () => {
    expect(await openBind()).toEqual(NO_TOKEN);
  });

  it("A4 process.env 에만 토큰이 있으면 보지 않는다 — runner 는 env 를 읽지 않는다", async () => {
    vi.stubEnv("SPONGE_GATEWAY_TOKEN", "t");
    expect(await openBind()).toEqual(NO_TOKEN);
  });

  it("A6 config 의 authToken 이 문자열이 아니면 토큰이 없는 것으로 본다", async () => {
    givenConfig({ gateway: { authToken: 123 } });
    expect(await openBind()).toEqual(NO_TOKEN);
  });

  it("A7 보고서에 deep 키가 없다", async () => {
    expect("deep" in (await runSecurityAudit({ locale: "en" }))).toBe(false);
  });
});

describe("T-1555 runSecurityAudit 는 받은 locale 로 gateway·config finding 을 쓴다", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkFsPermissions).mockResolvedValue([]);
  });

  it("T-1555 SA-6 locale ko 면 gateway·config finding message 가 한글이다", async () => {
    givenConfig({ apiKey: "sk-ant-api03-abcdefghijklmnopqrstu" });
    const report = await runSecurityAudit({ locale: "ko", gatewayEnv: { host: "0.0.0.0" } });
    const ours = report.findings.filter((f) => f.checkId.startsWith("gateway.") || f.checkId.startsWith("config."));
    expect(ours.map((f) => f.checkId)).toEqual(["config.plain-secret", "gateway.non-loopback-bind"]);
    for (const f of ours) expect(f.message).toMatch(/[가-힣]/);
  });
});

describe("T-1644 runSecurityAudit 는 파일 권한·hook 검사에도 locale 을 넘긴다", () => {
  let dataDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    const fsAudit = await vi.importActual<typeof import("../../../src/platform/security/fs-audit.js")>(
      "../../../src/platform/security/fs-audit.js",
    );
    const hookAudit = await vi.importActual<typeof import("../../../src/platform/security/hook-audit.js")>(
      "../../../src/platform/security/hook-audit.js",
    );
    vi.mocked(checkFsPermissions).mockImplementation(fsAudit.checkFsPermissions);
    vi.mocked(checkHookFiles).mockImplementation(hookAudit.checkHookFiles);
    givenConfig({});
    dataDir = await makeTempDirAsync("sponge-audit-runner-");
    vi.stubEnv("SPONGE_DATA_DIR", dataDir);
    const hooks = path.join(dataDir, "config", "hooks");
    await fs.mkdir(hooks, { recursive: true });
    await fs.writeFile(path.join(hooks, "a.js"), "");
    await fs.chmod(path.join(hooks, "a.js"), 0o777);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.mocked(checkFsPermissions).mockResolvedValue([]);
    vi.mocked(checkHookFiles).mockResolvedValue([]);
    await cleanupDirAsync(dataDir);
  });

  it("T-1644 C5 locale ko 면 fs·hook finding message 가 한글이고 en 과 다르다", async () => {
    const ours = async (locale: "ko" | "en") =>
      (await runSecurityAudit({ locale })).findings.filter((f) => /^(fs|hook)\./.test(f.checkId));
    const ko = await ours("ko");
    const en = await ours("en");
    expect(ko.map((f) => f.checkId)).toEqual(expect.arrayContaining(["fs.path-not-found", "hook.world-writable"]));
    expect(ko.map((f) => f.checkId)).toEqual(en.map((f) => f.checkId));
    ko.forEach((finding, i) => {
      expect(finding.message).toMatch(/[가-힣]/);
      expect(finding.message).not.toBe(en[i]!.message);
    });
  });
});

describe("T-1699 runSecurityAudit 는 못 읽거나 깨진 설정을 빈 설정으로 점검하지 않는다", () => {
  const CONFIG = "/tmp/sponge-audit-runner/sponge.config.json";
  const SYNTAX: ConfigCorruptReason = { kind: "syntax", line: 3, column: 7 };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkFsPermissions).mockResolvedValue([]);
    vi.mocked(checkHookFiles).mockResolvedValue([]);
    givenConfig({});
  });

  const givenCorrupt = (reason: ConfigCorruptReason): void => {
    vi.mocked(readConfigFile).mockResolvedValue({ kind: "corrupt", reason });
  };
  const audit = (locale: "ko" | "en" = "en", gatewayEnv: { host?: string; authToken?: string } = {}) =>
    runSecurityAudit({ locale, configPath: CONFIG, gatewayEnv });

  /** The whole report for a corrupt config when the file and hook checks find nothing. */
  const expectOnlyUnchecked = (report: Awaited<ReturnType<typeof audit>>, reason: ConfigCorruptReason): void => {
    expect(report.findings).toEqual([
      { checkId: "config.unreadable", severity: "warning", message: expect.any(String), path: CONFIG },
    ]);
    expect(report.findings[0]!.message).toContain(CONFIG);
    expect(report.findings[0]!.message).toContain(describeCorruptReason(reason, "en"));
    expect(report.summary).toEqual({ critical: 0, warning: 1, info: 0 });
  };

  it("T-1699 R0 설정은 readConfigFile 로 한 번만 읽는다", async () => {
    await audit();
    expect(vi.mocked(readConfigFile).mock.calls).toEqual([[CONFIG]]);
    expect(loadSpongeConfig).not.toHaveBeenCalled();
  });

  it("T-1699 R1 설정이 없으면 빈 설정과 같은 발견이고 config.unreadable 이 없다", async () => {
    const empty = await audit();
    vi.mocked(readConfigFile).mockResolvedValue({ kind: "missing" });
    const missing = await audit();
    expect(missing.findings).toEqual(empty.findings);
    expect(missing.findings.map((f) => f.checkId)).toEqual([]);
  });

  it("T-1699 R2 읽힌 설정의 평문 키는 알리고, 나만 읽는 파일이면 warning 이다", async () => {
    givenConfig({ apiKey: "sk-ant-api03-abcdefghijklmnopqrstu" });
    const report = await audit();
    expect(report.findings.map((f) => f.checkId)).toContain("config.plain-secret");
    expect(report.findings.map((f) => f.checkId)).not.toContain("config.unreadable");
    expect(report.summary.critical).toBe(0);
    expect(report.summary.warning).toBeGreaterThanOrEqual(1);
  });

  it.each<[string, ConfigCorruptReason]>([
    ["R3 syntax", SYNTAX],
    ["R4 not-object", { kind: "not-object" }],
    ["R4 unreadable", { kind: "unreadable", message: "EACCES: permission denied, open" }],
  ])("T-1699 %s — config.unreadable 한 건만 남고 비밀값·Gateway 검사를 하지 않는다", async (_name, reason) => {
    givenCorrupt(reason);
    expectOnlyUnchecked(await audit(), reason);
  });

  it.each<[string, ConfigCorruptReason]>([
    ["syntax", SYNTAX],
    ["not-object", { kind: "not-object" }],
    ["unreadable", { kind: "unreadable", message: "EISDIR: illegal operation on a directory, read" }],
  ])("T-1710 R1 %s — env 의 외부 바인드·토큰 없음은 config.unreadable 다음에 critical 로 남는다", async (_name, reason) => {
    givenCorrupt(reason);
    const report = await audit("en", { host: "0.0.0.0" });
    expect(report.findings.map((f) => [f.checkId, f.severity])).toEqual([
      ["config.unreadable", "warning"],
      ["gateway.non-loopback-bind", "critical"],
    ]);
    expect(report.findings[0]!.path).toBe(CONFIG);
    expect(report.summary).toEqual({ critical: 1, warning: 1, info: 0 });
  });

  it.each<[string, { host?: string; authToken?: string }]>([
    ["R2 외부 바인드라도 env 토큰이 있음", { host: "0.0.0.0", authToken: "t" }],
    ["R3 loopback 바인드", { host: "127.0.0.1" }],
    ["R3 env 없음", {}],
    ["R5 토큰만 있음", { authToken: "t" }],
  ])("T-1710 %s — config.unreadable 만 남는다", async (_name, gatewayEnv) => {
    givenCorrupt(SYNTAX);
    expectOnlyUnchecked(await audit("en", gatewayEnv), SYNTAX);
  });

  it("T-1710 R4 깨진 설정에 적힌 토큰은 보지 않는다 — 실제 파일로", async () => {
    const actual = await vi.importActual<typeof import("../../../src/platform/config/config-file.js")>(
      "../../../src/platform/config/config-file.js",
    );
    const dir = await makeTempDirAsync("sponge-audit-runner-");
    try {
      const configPath = path.join(dir, "sponge.config.json");
      await fs.writeFile(configPath, '{"gateway":{"authToken":"cfgtok","host":"127.0.0.1"');
      vi.mocked(readConfigFile).mockImplementationOnce(actual.readConfigFile);
      const report = await runSecurityAudit({ locale: "en", configPath, gatewayEnv: { host: "0.0.0.0" } });
      expect(report.findings.map((f) => f.checkId)).toEqual(["config.unreadable", "gateway.non-loopback-bind"]);
      expect(report.summary.critical).toBe(1);
      expect(JSON.stringify(report)).not.toContain("cfgtok");
    } finally {
      await cleanupDirAsync(dir);
    }
  });

  it("T-1699 R6 파일 권한·hook 검사는 그대로 돌고 요약에 함께 센다", async () => {
    givenCorrupt(SYNTAX);
    vi.mocked(checkFsPermissions).mockResolvedValue([
      { checkId: "fs.config-world-readable", severity: "critical", message: "fs" },
    ]);
    vi.mocked(checkHookFiles).mockResolvedValue([{ checkId: "hook.unreadable", severity: "warning", message: "hook" }]);
    const report = await audit();
    expect(report.findings.map((f) => f.checkId)).toEqual([
      "config.unreadable",
      "fs.config-world-readable",
      "hook.unreadable",
    ]);
    expect(report.summary).toEqual({ critical: 1, warning: 2, info: 0 });
  });

  it("T-1699 R7 언어는 문장만 바꾼다", async () => {
    givenCorrupt(SYNTAX);
    const [ko] = (await audit("ko")).findings;
    const [en] = (await audit("en")).findings;
    expect({ ...ko, message: "" }).toEqual({ ...en, message: "" });
    expect(ko!.message).toMatch(/[가-힣]/);
    expect(ko!.message).toContain(describeCorruptReason(SYNTAX, "ko"));
    expect(en!.message).not.toMatch(/[가-힣]/);
  });
});

describe("T-2329 runSecurityAudit — 키의 등급은 설정 파일에 남이 닿는지로 정한다", () => {
  const CONFIG = "/tmp/sponge-audit-runner/sponge.config.json";
  const KEY = { apiKey: "sk-ant-api03-abcdefghijklmnopqrstu" };
  const fsFound = (checkId: string, severity: "critical" | "warning") =>
    vi.mocked(checkFsPermissions).mockResolvedValue([{ checkId, severity, message: "fs" }]);
  const audit = (gatewayEnv: { host?: string } = {}) => runSecurityAudit({ locale: "en", configPath: CONFIG, gatewayEnv });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkFsPermissions).mockResolvedValue([]);
    vi.mocked(checkHookFiles).mockResolvedValue([]);
    givenConfig(KEY);
  });

  it.each([
    ["fs.config-world-readable", "critical", "critical"],
    ["fs.config-world-writable", "critical", "critical"],
    ["fs.state-dir-permissions", "warning", "warning"],
    ["fs.path-unreadable", "warning", "warning"],
  ] as const)("U3 권한 검사가 %s 를 내면 키는 %s → %s", async (checkId, severity, keySeverity) => {
    fsFound(checkId, severity);
    const report = await audit();
    expect(report.findings.find((f) => f.checkId === "config.plain-secret")?.severity).toBe(keySeverity);
    expect(auditExitCode(report.findings)).toBe(keySeverity === "critical" ? 1 : checkId === "fs.path-unreadable" ? 2 : 0);
  });

  it("U3 권한 발견이 없거나 hook 만 열려 있으면 키는 warning 이다", async () => {
    const keySeverity = async () => (await audit()).findings.find((f) => f.checkId === "config.plain-secret")?.severity;
    expect(await keySeverity()).toBe("warning");
    vi.mocked(checkHookFiles).mockResolvedValue([{ checkId: "hook.world-writable", severity: "critical", message: "hook" }]);
    expect(await keySeverity()).toBe("warning");
  });

  it("U4 발견 순서는 설정 → Gateway → 파일 → hook 이고, 권한 검사는 내용을 읽은 그 파일을 한 번 본다", async () => {
    fsFound("fs.config-world-readable", "critical");
    vi.mocked(checkHookFiles).mockResolvedValue([{ checkId: "hook.not-executable", severity: "info", message: "hook" }]);
    const report = await audit({ host: "0.0.0.0" });
    expect(report.findings.map((f) => f.checkId)).toEqual([
      "config.plain-secret",
      "gateway.non-loopback-bind",
      "fs.config-world-readable",
      "hook.not-executable",
    ]);
    expect(vi.mocked(checkFsPermissions).mock.calls.map(([paths]) => paths.configPath)).toEqual([CONFIG]);
    expect(vi.mocked(readConfigFile).mock.calls).toEqual([[CONFIG]]);
  });

  it("U5 깨진 설정이 열려 있으면 못 읽음과 권한 심각만 있다", async () => {
    vi.mocked(readConfigFile).mockResolvedValue({ kind: "corrupt", reason: { kind: "syntax", line: 1, column: 2 } });
    fsFound("fs.config-world-readable", "critical");
    const { findings } = await audit();
    expect(findings.map((f) => [f.checkId, f.severity])).toEqual([
      ["config.unreadable", "warning"],
      ["fs.config-world-readable", "critical"],
    ]);
    expect(auditExitCode(findings)).toBe(1);
  });

  it.each<[string, ConfigCorruptReason]>([
    ["깨진 JSON", { kind: "syntax", line: 1, column: 2 }],
    ["객체 아님", { kind: "not-object" }],
    ["읽기 거부", { kind: "refused", code: "EACCES" }],
  ])("X4 설정 내용을 검사하지 못하면(%s) 종료 코드는 2 다", async (_name, reason) => {
    vi.mocked(readConfigFile).mockResolvedValue({ kind: "corrupt", reason });
    expect(auditExitCode((await audit()).findings)).toBe(2);
  });
});
