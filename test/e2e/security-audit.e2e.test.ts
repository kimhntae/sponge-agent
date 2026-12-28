/**
 * T-2329 — `sponge security audit` 의 종료 코드를 실제 진입점(`bin/sponge.js`)으로 본다: 기본 설치는 0, 설정이 남에게 열리면 1,
 * 읽지 못하면 2. 끝의 T-2337 은 sponge 가 스스로 만든 폴더가 경고를 내지 않는지 본다. 설정은 위자드의 저장 함수가 쓴다 — 제품이 만든 파일과 권한 그대로를 점검한다.
 *
 * 격리: `gateway-lifecycle-sandbox` 의 HOME·데이터 폴더. Gateway 는 SA-20·21 만 띄운다. 키는 만들어 넣은 가짜 모양 값이다.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { telegramSetupDescriptor } from "../../src/adapters/channels/telegram/setup-descriptor.js";
import type { SecurityAuditReport } from "../../src/contracts/security/audit.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { buildWizardConfig } from "../../src/core/setup/wizard-config-build.js";
import { createInitialState, reduce } from "../../src/core/setup/wizard-machine.js";
import { saveWizardConfig } from "../../src/platform/config/wizard-config-store.js";
import { connectClient } from "../helpers/gateway-boot.js";
import {
  AFTER_EACH_TIMEOUT_MS,
  BODY_CHECK_MARGIN_MS,
  COMMAND_TIMEOUT_MS,
  sponge,
  spongeWith,
  useLifecycleSandbox,
  type CommandResult,
  type Sandbox,
} from "../helpers/gateway-lifecycle-sandbox.js";

const sandboxes = useLifecycleSandbox();

const AUDIT_TIMEOUT_MS = 60_000;
/** The most commands one test runs is five. */
const TEST_TIMEOUT_MS = 5 * AUDIT_TIMEOUT_MS + BODY_CHECK_MARGIN_MS + AFTER_EACH_TIMEOUT_MS;

const KEY = ["sk", "ant", "api03", "abcdefghijklmnopqrstu"].join("-");
const BOT_TOKEN = `123456789:${"aB3-x_9Z".repeat(5).slice(0, 35)}`;
const isRoot = process.getuid?.() === 0;

const configFile = (box: Sandbox): string => dataLayout(box.dataDir).configFile;
const modeOf = (file: string): number => fs.statSync(file).mode & 0o777;

/** The state folder the way the Gateway makes it at start. */
function makeStateDir(box: Sandbox): void {
  fs.mkdirSync(dataLayout(box.dataDir).stateDir, { recursive: true, mode: 0o700 });
}

function writeConfig(box: Sandbox, text: string, mode = 0o600): void {
  const file = configFile(box);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, text);
  fs.chmodSync(file, mode);
}

/** What `sponge setup` leaves behind after an Anthropic key was typed in. */
async function setupWithKey(box: Sandbox): Promise<void> {
  let state = createInitialState(telegramSetupDescriptor.displayName, undefined, undefined, "en");
  state = reduce(state, { type: "toggle_provider", provider: "anthropic" });
  state = reduce(state, { type: "set_api_key", provider: "anthropic", key: KEY });
  state = reduce(state, { type: "set_model", model: "anthropic/claude-sonnet-5-6" });
  await saveWizardConfig(configFile(box), buildWizardConfig(state, telegramSetupDescriptor));
}

/** Runs the audit. A secret in the output fails here, as a boolean, so no failure message prints it. */
async function audit(box: Sandbox, ...flags: string[]): Promise<CommandResult> {
  const result = await spongeWith(box, { timeoutMs: AUDIT_TIMEOUT_MS }, "security", "audit", ...flags);
  const printed = result.stdout + result.stderr;
  expect(printed.includes(KEY) || printed.includes(BOT_TOKEN)).toBe(false);
  return result;
}

async function auditJson(box: Sandbox): Promise<{ status: number; found: string[][]; summary: SecurityAuditReport["summary"] }> {
  const { status, stdout } = await audit(box, "--json");
  const report = JSON.parse(stdout) as SecurityAuditReport;
  return { status, found: report.findings.map((f) => [f.checkId, f.severity]), summary: report.summary };
}

/** Every file and folder below the data folder with its mode and content. */
function snapshot(dir: string): Array<[string, number, string]> {
  return fs
    .readdirSync(dir, { recursive: true, encoding: "utf-8" })
    .sort()
    .map((name) => {
      const file = path.join(dir, name);
      return [name, modeOf(file), fs.statSync(file).isFile() ? fs.readFileSync(file, "utf-8") : ""];
    });
}

describe("T-2329 sponge security audit 의 종료 코드", () => {
  it("E1 기본 설치(위자드로 키 저장)는 경고 하나뿐이고 0 으로 끝난다", async () => {
    const box = await sandboxes.make();
    await setupWithKey(box);
    makeStateDir(box);
    expect(modeOf(configFile(box))).toBe(0o600);
    expect(await auditJson(box)).toEqual({
      status: 0,
      found: [["config.plain-secret", "warning"]],
      summary: { critical: 0, warning: 1, info: 0 },
    });
    const pretty = await audit(box);
    expect(pretty.status, pretty.stderr).toBe(0);
    expect(pretty.stdout).toContain("config.plain-secret");
  }, TEST_TIMEOUT_MS);

  it("E1b 위자드 직후(state 폴더가 아직 없음)도 0 이다", async () => {
    const box = await sandboxes.make();
    await setupWithKey(box);
    expect(await auditJson(box)).toEqual({
      status: 0,
      found: [
        ["config.plain-secret", "warning"],
        ["fs.path-not-found", "info"],
      ],
      summary: { critical: 0, warning: 1, info: 1 },
    });
  }, TEST_TIMEOUT_MS);

  it("E2 발견이 없는 설치는 문제가 없다고 말한다", async () => {
    const box = await sandboxes.make();
    writeConfig(box, '{"language":"en"}');
    makeStateDir(box);
    const { status, stdout } = await audit(box);
    expect(status).toBe(0);
    expect(stdout).toContain("✅ No security issues found.");
    expect((await auditJson(box)).found).toEqual([]);
  }, TEST_TIMEOUT_MS);

  it.each([
    [0o644, "fs.config-world-readable"],
    [0o620, "fs.config-world-writable"],
  ])("E3 설정 파일이 남에게 열리면(%o) 그 안의 키까지 심각이고 1 로 끝난다", async (mode, checkId) => {
    const box = await sandboxes.make();
    await setupWithKey(box);
    makeStateDir(box);
    fs.chmodSync(configFile(box), mode);
    expect(await auditJson(box)).toEqual({
      status: 1,
      found: [
        ["config.plain-secret", "critical"],
        [checkId, "critical"],
      ],
      summary: { critical: 2, warning: 0, info: 0 },
    });
  }, TEST_TIMEOUT_MS);

  it("E3b 봇 토큰도 같은 기준이다", async () => {
    const box = await sandboxes.make();
    writeConfig(box, JSON.stringify({ channels: { telegram: { enabled: true, botToken: BOT_TOKEN } } }));
    makeStateDir(box);
    expect(await auditJson(box)).toMatchObject({ status: 0, found: [["config.plain-secret", "warning"]] });
    fs.chmodSync(configFile(box), 0o644);
    const open = await auditJson(box);
    expect(open.status).toBe(1);
    expect(open.found).toContainEqual(["config.plain-secret", "critical"]);
  }, TEST_TIMEOUT_MS);

  async function expectUnchecked(box: Sandbox): Promise<void> {
    expect(await auditJson(box)).toMatchObject({ status: 2, found: [["config.unreadable", "warning"]] });
    const pretty = await audit(box);
    expect(pretty.status).toBe(2);
    expect(pretty.stdout).toContain("config.unreadable");
  }

  it("E4 설정이 깨져 있으면 2 로 끝난다", async () => {
    const box = await sandboxes.make();
    writeConfig(box, "{");
    makeStateDir(box);
    await expectUnchecked(box);
  }, TEST_TIMEOUT_MS);

  it.skipIf(isRoot)("E4 설정을 읽을 수 없으면 2 로 끝난다", async () => {
    const box = await sandboxes.make();
    await setupWithKey(box);
    makeStateDir(box);
    fs.chmodSync(configFile(box), 0o000);
    await expectUnchecked(box);
  }, TEST_TIMEOUT_MS);

  it("E5 깨진 설정이 남에게 열려 있기까지 하면 1 이다", async () => {
    const box = await sandboxes.make();
    writeConfig(box, "{", 0o644);
    makeStateDir(box);
    expect(await auditJson(box)).toMatchObject({
      status: 1,
      found: [
        ["config.unreadable", "warning"],
        ["fs.config-world-readable", "critical"],
      ],
    });
  }, TEST_TIMEOUT_MS);

  it("E7 --how-to-fix 와 옛 --fix 는 같은 보고서를 내고 아무 파일도 고치지 않는다", async () => {
    const box = await sandboxes.make();
    await setupWithKey(box);
    makeStateDir(box);
    fs.chmodSync(configFile(box), 0o644);
    const before = snapshot(box.dataDir);
    const now = await audit(box, "--how-to-fix");
    const old = await audit(box, "--fix");
    const json = await audit(box, "--json", "--fix");
    const untimed = (text: string): string => text.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "<T>");
    expect(untimed(old.stdout)).toBe(untimed(now.stdout));
    expect(now.stdout).toContain("   → Run: chmod 600 ");
    expect(now.stderr).toBe("");
    for (const { stderr } of [old, json]) {
      expect(stderr).toContain("--how-to-fix");
      expect(stderr.trimEnd().split("\n")).toHaveLength(1);
    }
    expect(JSON.parse(json.stdout)).toHaveProperty("findings");
    expect(JSON.stringify(snapshot(box.dataDir)) === JSON.stringify(before)).toBe(true);
  }, TEST_TIMEOUT_MS);

  it("E8 아무것도 없는 새 홈(설치 직후·공개 CI)은 정보뿐이고 0 이다", async () => {
    const box = await sandboxes.make();
    const { status, summary } = await auditJson(box);
    expect(status).toBe(0);
    expect(summary).toMatchObject({ critical: 0, warning: 0 });
  }, TEST_TIMEOUT_MS);
});

describe("T-2337 sponge 폴더의 권한", () => {
  let umask: number;
  beforeEach(() => {
    umask = process.umask();
  });
  afterEach(() => {
    process.umask(umask);
  });

  const topDirs = (box: Sandbox): string[] => {
    const layout = dataLayout(box.dataDir);
    return [layout.root, layout.configDir, layout.projectsDir, layout.sharedDir];
  };

  it("SA-12 넓은 폴더는 경고라 0, 그룹이 쓸 수 있는 hook 이 있으면 1, 확인 못 한 폴더가 있으면 2 다", async () => {
    const box = await sandboxes.make();
    writeConfig(box, "{}");
    makeStateDir(box);
    for (const dir of topDirs(box)) {
      fs.mkdirSync(dir, { recursive: true });
      fs.chmodSync(dir, 0o755);
    }
    const wide = topDirs(box).map(() => ["fs.data-dir-permissions", "warning"]);
    expect(await auditJson(box)).toMatchObject({ status: 0, found: wide });

    const { userHooksDir, sharedDir } = dataLayout(box.dataDir);
    fs.mkdirSync(userHooksDir);
    fs.writeFileSync(path.join(userHooksDir, "a.js"), "");
    fs.chmodSync(path.join(userHooksDir, "a.js"), 0o720);
    expect(await auditJson(box)).toMatchObject({ status: 1, found: [...wide, ["hook.world-writable", "critical"]] });

    fs.rmSync(userHooksDir, { recursive: true });
    fs.rmdirSync(sharedDir);
    fs.symlinkSync(sharedDir, sharedDir);
    expect(await auditJson(box)).toMatchObject({ status: 2, found: [...wide.slice(1), ["fs.path-unreadable", "warning"]] });
  }, TEST_TIMEOUT_MS);

  // The audit runs before the Gateway too: narrowing at start would hide a folder that was made wide.
  it.each([0o022, 0o002])("SA-20·SA-21 umask %o 의 기본 설치 — Gateway 를 띄우기 전에도 뒤에도 폴더 경고가 없다", async (mask) => {
    const box = await sandboxes.make();
    // The sandbox made the data folder owner-only; sponge has to make it itself here.
    fs.rmSync(box.dataDir, { recursive: true });
    process.umask(mask);
    await setupWithKey(box);
    expect([box.dataDir, path.dirname(configFile(box))].map(modeOf)).toEqual([0o700, 0o700]);
    expect(await auditJson(box)).toMatchObject({
      status: 0,
      found: [["config.plain-secret", "warning"], ["fs.path-not-found", "info"]],
    });

    const started = await sponge(box, "gateway", "start");
    expect(started.status, started.stderr).toBe(0);
    const client = await connectClient(box.port);
    try {
      expect((await client.request("session.init", { cwd: "/tmp" }))["ok"]).toBe(true);
    } finally {
      client.close();
    }
    const stopped = await sponge(box, "gateway", "stop");
    expect(stopped.status, stopped.stderr).toBe(0);

    const layout = dataLayout(box.dataDir);
    const made = [...topDirs(box), layout.stateDir, layout.projectStatesDir];
    expect(made.map(modeOf)).toEqual(made.map(() => 0o700));
    expect(await auditJson(box)).toMatchObject({ status: 0, found: [["config.plain-secret", "warning"]] });
    const logs = path.dirname(layout.gatewayLogFile);
    for (const name of fs.readdirSync(logs)) expect(fs.readFileSync(path.join(logs, name), "utf-8").includes(KEY), name).toBe(false);
  }, 2 * COMMAND_TIMEOUT_MS + 2 * AUDIT_TIMEOUT_MS + BODY_CHECK_MARGIN_MS + AFTER_EACH_TIMEOUT_MS);
});
