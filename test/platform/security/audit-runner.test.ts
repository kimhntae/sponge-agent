import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { makeTempDirAsync, cleanupDirAsync } from "../../helpers/temp-dir.js";

vi.mock("../../../src/platform/security/fs-audit.js", () => ({
  checkFsPermissions: vi.fn().mockResolvedValue([]),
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
import { checkFsPermissions } from "../../../src/platform/security/fs-audit.js";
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

  it("모든 검사 클린 → summary에 gateway findings만 (warning+info)", async () => {
    const report = await runSecurityAudit({ locale: "en" });
    expect(report.summary.critical).toBe(0);
    expect(report.summary.warning).toBeGreaterThan(0); // gateway.no-auth-token
    expect(typeof report.timestamp).toBe("string");
  });

  it("config에 시크릿 → critical >= 1", async () => {
    givenConfig({ apiKey: "sk-ant-api03-abcdefghijklmnopqrstu" });
    const report = await runSecurityAudit({ locale: "en" });
    expect(report.summary.critical).toBeGreaterThanOrEqual(1);
  });

  it("fs-audit critical → summary.critical 반영", async () => {
    vi.mocked(checkFsPermissions).mockResolvedValue([
      { checkId: "fs.config-world-readable", severity: "critical", message: "test" },
    ]);
    const report = await runSecurityAudit({ locale: "en" });
    expect(report.summary.critical).toBeGreaterThanOrEqual(1);
  });
});

describe("runSecurityAudit — gateway env 는 주입받는다 (design 20261018_ambient-state-rules D4)", () => {
  const hasNoTokenFinding = (report: Awaited<ReturnType<typeof runSecurityAudit>>) =>
    report.findings.some((f) => f.checkId === "gateway.no-auth-token");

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

  it("A1 gatewayEnv.authToken 만 있어도 토큰 없음 경고가 없다", async () => {
    expect(hasNoTokenFinding(await runSecurityAudit({ locale: "en", gatewayEnv: { authToken: "t" } }))).toBe(false);
  });

  it("A2 gatewayEnv 없이 config 토큰만 있어도 경고가 없다", async () => {
    givenConfig({ gateway: { authToken: "t" } });
    expect(hasNoTokenFinding(await runSecurityAudit({ locale: "en" }))).toBe(false);
  });

  it("A3 둘 다 없으면 토큰 없음 경고가 있다", async () => {
    expect(hasNoTokenFinding(await runSecurityAudit({ locale: "en" }))).toBe(true);
  });

  it("A4 process.env 에만 토큰이 있으면 보지 않는다 — runner 는 env 를 읽지 않는다", async () => {
    vi.stubEnv("SPONGE_GATEWAY_TOKEN", "t");
    expect(hasNoTokenFinding(await runSecurityAudit({ locale: "en" }))).toBe(true);
  });

  it("A6 config 의 authToken 이 문자열이 아니면 토큰이 없는 것으로 본다", async () => {
    givenConfig({ gateway: { authToken: 123 } });
    expect(hasNoTokenFinding(await runSecurityAudit({ locale: "en" }))).toBe(true);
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
    const report = await runSecurityAudit({ locale: "ko", gatewayEnv: {} });
    const ours = report.findings.filter((f) => f.checkId.startsWith("gateway.") || f.checkId.startsWith("config."));
    expect(ours.map((f) => f.checkId)).toEqual(
      expect.arrayContaining(["config.plain-secret", "gateway.no-auth-token", "gateway.no-rate-limit"]),
    );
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
    expect(missing.findings.map((f) => f.checkId)).toEqual(["gateway.no-auth-token", "gateway.no-rate-limit"]);
  });

  it("T-1699 R2 읽힌 설정의 평문 키는 critical 이다", async () => {
    givenConfig({ apiKey: "sk-ant-api03-abcdefghijklmnopqrstu" });
    const report = await audit();
    expect(report.findings.map((f) => f.checkId)).toContain("config.plain-secret");
    expect(report.findings.map((f) => f.checkId)).not.toContain("config.unreadable");
    expect(report.summary.critical).toBeGreaterThanOrEqual(1);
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
