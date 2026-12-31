/**
 * T-1949 E1 — 세션 셸과 같은 커널 봉인 안에서 실제 진입점(`bin/sponge.js`)의 `sponge gateway status` 를 돌린다.
 *
 * 세션 셸의 seatbelt 프로필은 데이터 폴더 전체(`run/` 포함)를 읽지 못하게 하고 Gateway 포트도 막는다. 그 안에서
 * status 는 pid 파일 읽기가 EPERM 으로 거부되는데, 고치기 전에는 스택 트레이스와 함께 죽었다. 이제는 "확인할 수 없음"
 * 두 줄과 종료 코드 1 이어야 한다. T-1955 부터 `start`·`stop`·`restart` 도 같다.
 *
 * 프로필은 제품과 같은 길(`resolvePathBoundary` → `buildSeatbeltProfile`)로 만든다. macOS(`sandbox-exec`) 전용 —
 * 다른 OS 에서는 건너뛴다. 데이터 폴더·홈은 임시 폴더, 포트는 테스트 포트 3996 이다(실사용 `~/.sponge` 를 건드리지 않는다).
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { resolvePathBoundary } from "../../src/app/security/sandbox-resolver.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../src/contracts/config/sandbox-config.js";
import { buildSeatbeltProfile } from "../../src/core/security/sandbox-profile.js";
import { SANDBOX_EXEC_PATH } from "../../src/core/security/sandbox-wrap.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { spongeText } from "../../src/entrypoints/sponge/sponge-text.js";

const bin = path.resolve(import.meta.dirname, "../../bin/sponge.js");
const TEST_PORT = 3996;
const onDarwin = process.platform === "darwin" && fs.existsSync(SANDBOX_EXEC_PATH);

describe("T-1949 봉인 셸 안의 sponge gateway status", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sponge-sealed-status-")));
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it.skipIf(!onDarwin).each([
    ["E1", "status"],
    ["T-1955 E2", "start"],
    ["T-1955 E2", "stop"],
    ["T-1955 E2", "restart"],
  ])("%s gateway %s — pid 파일이 봉인돼 있으면 스택 없이 '확인할 수 없음' 두 줄과 종료 1", async (_id, sub) => {
    const home = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const projectDir = path.join(dataDir, "projects", "demo");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    const pidPath = dataLayout(dataDir).gatewayPidFile;
    fs.mkdirSync(path.dirname(pidPath), { recursive: true });
    fs.writeFileSync(pidPath, "12345", "utf-8");

    const boundary = resolvePathBoundary({
      sessionKey: "project:demo:cli",
      config: DEFAULT_SANDBOX_CONFIG,
      projects: {
        projectDir: (name) => path.join(dataDir, "projects", name),
        loadManifest: (name) => ({ ok: true, value: { name, createdAt: "2026-01-01", templateVersion: 1, agent: {} as never } }),
      },
      homeDir: home,
      spongeDataDir: dataDir,
      trust: "live-owner",
      gatewayPort: TEST_PORT,
      mcpPort: null,
      guideDir: null,
      bundledSkillsDir: null,
      bypassOn: false,
    });
    const profile = buildSeatbeltProfile(boundary.spec);

    const result = await new Promise<{ status: number; stdout: string; stderr: string }>((resolve, reject) => {
      execFile(
        SANDBOX_EXEC_PATH,
        ["-p", profile, process.execPath, bin, "gateway", sub],
        {
          encoding: "utf-8",
          timeout: 25_000,
          cwd: projectDir,
          env: { ...process.env, HOME: home, LC_ALL: "ko_KR.UTF-8", SPONGE_DATA_DIR: dataDir, PORT: String(TEST_PORT) },
        },
        (error, stdout, stderr) => {
          if (!error) return resolve({ status: 0, stdout, stderr });
          const code = (error as NodeJS.ErrnoException & { code?: unknown }).code;
          if (typeof code === "number") return resolve({ status: code, stdout, stderr });
          reject(new Error(`sandbox-exec sponge gateway ${sub} 가 끝나지 않았다: ${error.message}\n${stdout}\n${stderr}`));
        },
      );
    });

    const text = spongeText("ko").gateway.status;
    expect(result.status).toBe(1);
    expect(result.stdout).toBe(`${text.unobservable(pidPath, "EPERM")}\n${text.unobservableHint}\n`);
    expect(`${result.stdout}${result.stderr}`).not.toMatch(/^\s+at /m);
    expect(result.stdout).not.toContain("실행 중 아님");
    expect(fs.readFileSync(pidPath, "utf-8")).toBe("12345");
  });
});

/**
 * T-1958·T-1959 — 같은 봉인 안의 `project new`·`chat`·`setup`. pid 파일이 거부되면 T-1955 와 같은 안내로, 설정 파일이
 * 거부되면 "이 셸에서는 읽을 수 없음 — 봉인" 문장으로 끝나야 하고, 어느 쪽도 스택 트레이스나 "손상·지우라"를 말하지 않는다.
 */
describe("T-1958·T-1959 봉인 셸 안의 sponge project new·chat·setup", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sponge-sealed-cmds-")));
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  const KO_FORBIDDEN = /손상|깨져|고치|지우/;
  const STACK = /^\s+at /m;

  async function runSealed(
    name: string,
    args: readonly string[],
    files: { pid?: boolean; config?: boolean },
    extraEnv: NodeJS.ProcessEnv = {},
  ) {
    const caseRoot = path.join(root, name);
    const home = path.join(caseRoot, "home");
    const dataDir = path.join(caseRoot, "data");
    const projectDir = path.join(dataDir, "projects", "demo");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    const layout = dataLayout(dataDir);
    if (files.pid) {
      fs.mkdirSync(path.dirname(layout.gatewayPidFile), { recursive: true });
      fs.writeFileSync(layout.gatewayPidFile, "12345", "utf-8");
    }
    const configText = JSON.stringify({ providers: { anthropic: { apiKey: "sk-keep" } } });
    if (files.config) {
      fs.mkdirSync(path.dirname(layout.configFile), { recursive: true });
      fs.writeFileSync(layout.configFile, configText, "utf-8");
    }
    const boundary = resolvePathBoundary({
      sessionKey: "project:demo:cli",
      config: DEFAULT_SANDBOX_CONFIG,
      projects: {
        projectDir: (n) => path.join(dataDir, "projects", n),
        loadManifest: (n) => ({ ok: true, value: { name: n, createdAt: "2026-01-01", templateVersion: 1, agent: {} as never } }),
      },
      homeDir: home,
      spongeDataDir: dataDir,
      trust: "live-owner",
      gatewayPort: TEST_PORT,
      mcpPort: null,
      guideDir: null,
      bundledSkillsDir: null,
      bypassOn: false,
    });
    const profile = buildSeatbeltProfile(boundary.spec);
    const result = await new Promise<{ status: number; stdout: string; stderr: string }>((resolve, reject) => {
      execFile(
        SANDBOX_EXEC_PATH,
        ["-p", profile, process.execPath, bin, ...args],
        {
          encoding: "utf-8",
          timeout: 25_000,
          cwd: projectDir,
          env: { ...process.env, HOME: home, LC_ALL: "ko_KR.UTF-8", SPONGE_DATA_DIR: dataDir, PORT: String(TEST_PORT), ...extraEnv },
        },
        (error, stdout, stderr) => {
          if (!error) return resolve({ status: 0, stdout, stderr });
          const code = (error as NodeJS.ErrnoException & { code?: unknown }).code;
          if (typeof code === "number") return resolve({ status: code, stdout, stderr });
          reject(new Error(`sandbox-exec sponge ${args.join(" ")} 가 끝나지 않았다: ${error.message}\n${stdout}\n${stderr}`));
        },
      );
    });
    return { ...result, output: `${result.stdout}${result.stderr}`, layout, configText };
  }

  // `chat` skips the setup wizard (which would stop at the sealed config) only when the env turns a provider on.
  it.skipIf(!onDarwin).each([
    ["SR-E1", ["project", "new", "demo2"], {}],
    ["SR-E2", ["chat"], { ANTHROPIC_API_KEY: "sk-ant-fake" }],
  ] as const)("%s %s — pid 파일이 봉인돼 있으면 스택 없이 '확인할 수 없음' 안내, 종료 1", async (id, args, env) => {
    const r = await runSealed(id, args, { pid: true, config: true }, env);
    expect(r.status).toBe(1);
    expect(r.output).not.toMatch(STACK);
    expect(r.output).not.toContain("GatewayPidFileUnreadableError");
    expect(r.stderr).toContain(r.layout.gatewayPidFile);
    expect(r.stderr).toContain("EPERM");
    expect(r.stderr).toContain(spongeText("ko").gateway.status.unobservableHint);
  });

  it.skipIf(!onDarwin)("SR-E3 setup — 설정 파일이 봉인돼 있으면 '읽을 수 없음 — 봉인', 파일 그대로·.corrupt 없음", async () => {
    const r = await runSealed("SR-E3", ["setup"], { config: true });
    expect(r.status).toBe(1);
    expect(r.output).not.toMatch(STACK);
    expect(r.stderr).toContain(r.layout.configFile);
    expect(r.stderr).toContain("EPERM");
    expect(r.stderr).toContain("봉인");
    expect(r.stderr).not.toMatch(KO_FORBIDDEN);
    expect(fs.readFileSync(r.layout.configFile, "utf-8")).toBe(r.configText);
    expect(fs.readdirSync(path.dirname(r.layout.configFile)).filter((n) => n.includes(".corrupt-"))).toEqual([]);
  });

  it.skipIf(!onDarwin)("SR-E4 project new — pid 없이 설정만 봉인돼 있으면 봉인 문장, 손상 말·스택 없음", async () => {
    const r = await runSealed("SR-E4", ["project", "new", "demo2"], { config: true });
    expect(r.output).not.toMatch(STACK);
    expect(r.stderr).toContain(r.layout.configFile);
    expect(r.stderr).toContain("EPERM");
    expect(r.stderr).toContain("봉인");
    expect(r.stderr).not.toMatch(KO_FORBIDDEN);
  });
});
