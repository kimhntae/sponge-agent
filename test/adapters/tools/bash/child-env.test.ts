/**
 * bash 도구 자식 셸의 환경 — sponge 비밀을 빼고 스킬이 요구한 키만 남긴다 (T-097, design 20261018_child-env-secrets).
 *
 * C8~C11 은 실제 /bin/bash 를 띄운다. HOME 을 빈 임시 폴더로 바꿔 사용자의 로그인 프로필이 결과에 끼지 않게 한다.
 * C12~C16 은 대역 매니저로 레지스트리가 넘기는 env 를 본다.
 * T-107(P·O·M·R): 로그인 프로필이 다시 export 한 비밀을 셸 시작 직후 지운다 — 임시 HOME 의 .bash_profile 로 본다.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersistentShell } from "../../../../src/adapters/tools/bash/persistent-shell.js";
import { runOneShot } from "../../../../src/adapters/tools/bash/one-shot.js";
import { createBashTool } from "../../../../src/adapters/tools/bash/persistent-registry.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { KNOWN_SECRETS } from "../../../../src/contracts/secrets/secret-name.js";
import { SPONGE_SECRET_ENV_NAMES, childProcessEnv, loadEnv, secretNamesToClear } from "../../../../src/platform/config/env.js";
import { LOADER_PIN_ENV_NAMES } from "../../../../src/platform/process/ts-launch.js";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";
import type { PermissionGate } from "../../../../src/contracts/permission/types.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import { fakeKernel, fakeShellSandbox, passThroughSpawner } from "../../../helpers/fake-kernel.js";

const never = new AbortController().signal;
const SECRETS = ["ANTHROPIC_API_KEY", "SPONGE_GATEWAY_TOKEN", "TELEGRAM_BOT_TOKEN", "FIRECRAWL_API_KEY"] as const;

let home: string;

function stubSecretsAndUserEnv(): void {
  for (const name of SECRETS) vi.stubEnv(name, `fake-${name}`);
  vi.stubEnv("GH_TOKEN", "fake-gh");
  home = mkdtempSync(join(tmpdir(), "sponge-t097-home-"));
  vi.stubEnv("HOME", home);
}

afterEach(() => {
  vi.unstubAllEnvs();
  if (home) rmSync(home, { recursive: true, force: true });
});

describe("키를 환경 변수로 준 업체 (T-2433 D12)", () => {
  it("N10 업체는 켜지는데, 에이전트의 셸과 claude 가 받는 환경에는 이름도 값도 없다", async () => {
    const names = KNOWN_SECRETS.map((secret) => secret.envName);
    for (const name of names) vi.stubEnv(name, `FAKE-env-${name}`);
    const env = await loadEnv({}, { read: async () => ({ kind: "none" }) });
    for (const { use, envName } of KNOWN_SECRETS) if (use.kind === "provider") expect(env.providers[use.id]).toBe(`FAKE-env-${envName}`);
    const child = childProcessEnv();
    expect(names.filter((name) => name in child)).toEqual([]);
    expect(JSON.stringify(child)).not.toContain("FAKE-env-");
    expect(secretNamesToClear()).toEqual(expect.arrayContaining(names));
  });
});

describe("상시 셸 — 자식 env", () => {
  let shell: PersistentShell | undefined;
  beforeEach(stubSecretsAndUserEnv);
  afterEach(async () => {
    await shell?.dispose();
    shell = undefined;
  });

  it("C8 env 를 주지 않으면 sponge 비밀이 없고, 사용자 env 와 GIT_EDITOR=true 는 있다", async () => {
    shell = new PersistentShell({ ...fakeShellSandbox(), workingDir: tmpdir() });
    for (const name of SECRETS) {
      const r = await shell.execute(`printf '%s' "\${${name}-unset}"`, 5000, never);
      expect(r.stdout, name).toBe("unset");
    }
    expect((await shell.execute(`printf '%s' "$GH_TOKEN"`, 5000, never)).stdout).toBe("fake-gh");
    expect((await shell.execute(`printf '%s' "$GIT_EDITOR"`, 5000, never)).stdout).toBe("true");
  });

  it("PM-35 TL-13 sponge 를 띄운 로더 설정이 없고, 사용자가 프로필에 적은 값은 남는다 (T-2283)", async () => {
    for (const name of LOADER_PIN_ENV_NAMES) vi.stubEnv(name, "pinned");
    const print = LOADER_PIN_ENV_NAMES.map((name) => `echo "${name}=\${${name}-unset}"`).join("; ");
    shell = new PersistentShell({ ...fakeShellSandbox(), workingDir: tmpdir() });
    expect((await shell.execute(print, 10_000, never)).stdout).toBe(LOADER_PIN_ENV_NAMES.map((name) => `${name}=unset\n`).join(""));
    await shell.dispose();

    writeFileSync(join(home, ".bash_profile"), "export TSX_TSCONFIG_PATH=/user/own\n");
    shell = new PersistentShell({ ...fakeShellSandbox(), workingDir: tmpdir() });
    expect((await shell.execute(`printf '%s' "$TSX_TSCONFIG_PATH"`, 10_000, never)).stdout).toBe("/user/own");
  });

  it("C9 넘긴 env 가 전체다 — process.env 를 밑에 깔지 않고, GIT_EDITOR 는 true 로 덮는다", async () => {
    vi.stubEnv("SPONGE_T097_MARK", "m");
    shell = new PersistentShell({
      ...fakeShellSandbox(),
      workingDir: tmpdir(),
      env: { PATH: process.env["PATH"], HOME: home, OPENAI_API_KEY: "k", GIT_EDITOR: "vim" },
      // This case checks env passthrough, not the profile clean-up (T-107), which clears every secret by
      // default — so it asks for no clean-up.
      clearSecretsAfterStartup: [],
    });
    // Compared as a boolean: were `env` ignored, the output would be the developer's real key.
    expect((await shell.execute(`printf '%s' "$OPENAI_API_KEY"`, 5000, never)).stdout === "k").toBe(true);
    expect((await shell.execute(`printf '%s' "\${SPONGE_T097_MARK-unset}"`, 5000, never)).stdout).toBe("unset");
    expect((await shell.execute(`printf '%s' "$GIT_EDITOR"`, 5000, never)).stdout).toBe("true");
  });
});

describe.runIf(process.platform === "darwin")("한 번 실행 — 자식 env (macOS seatbelt)", () => {
  let f: SharedZoneFixture | undefined;
  beforeEach(stubSecretsAndUserEnv);
  afterEach(() => {
    f?.cleanup();
    f = undefined;
  });

  function kernel(): { kernel: KernelSandbox; cwd: string } {
    f = makeSharedZoneFixture();
    return { kernel: { backend: "macos-seatbelt", spec: f.boundary({ trust: "live-owner" }).spec }, cwd: f.projectDir };
  }

  it("C10 env 를 주지 않으면 sponge 비밀이 없고, 사용자 env 와 GIT_EDITOR=true 는 있다", async () => {
    const k = kernel();
    const out = await runOneShot(k.kernel, "env", { cwd: k.cwd, timeoutMs: 10_000, signal: never });
    expect(out.exitCode).toBe(0);
    // Never the output itself: it is the whole environment, the developer's own tokens included.
    expect(SECRETS.length).toBeGreaterThan(0);
    expect(SECRETS.filter((name) => out.stdout.includes(`${name}=`))).toEqual([]);
    expect(out.stdout.includes("GH_TOKEN=fake-gh")).toBe(true);
    expect(/^GIT_EDITOR=true$/m.test(out.stdout)).toBe(true);
  });

  it("PM-35 TL-13 sponge 를 띄운 로더 설정이 없다 (T-2283)", async () => {
    for (const name of LOADER_PIN_ENV_NAMES) vi.stubEnv(name, "pinned");
    const k = kernel();
    const out = await runOneShot(k.kernel, "env", { cwd: k.cwd, timeoutMs: 10_000, signal: never });
    expect(out.exitCode).toBe(0);
    expect(LOADER_PIN_ENV_NAMES.filter((name) => out.stdout.includes(`${name}=`))).toEqual([]);
  });

  it("C11 넘긴 env 가 전체다", async () => {
    vi.stubEnv("SPONGE_T097_MARK", "m");
    const k = kernel();
    const out = await runOneShot(k.kernel, "env", {
      cwd: k.cwd,
      timeoutMs: 10_000,
      signal: never,
      env: { PATH: process.env["PATH"], HOME: home, OPENAI_API_KEY: "k" },
    });
    expect(/^OPENAI_API_KEY=k$/m.test(out.stdout)).toBe(true);
    expect(out.stdout.includes("SPONGE_T097_MARK=")).toBe(false);
  });
});

describe("레지스트리 — 스킬이 요구한 키만 남긴 env 를 셸에 넘긴다", () => {
  let f: SharedZoneFixture | undefined;
  afterEach(() => {
    f?.cleanup();
    f = undefined;
  });

  type Recorded = { shellEnvs: (NodeJS.ProcessEnv | undefined)[]; onceEnvs: (NodeJS.ProcessEnv | undefined)[] };

  function harness(opts: {
    getSkillEnvNames?: () => Promise<ReadonlySet<string>>;
    gate?: PermissionGate;
    trust?: "live-owner" | "deferred-owner";
  }) {
    f = makeSharedZoneFixture();
    const spec = f.boundary({ trust: opts.trust ?? "live-owner" }).spec;
    const kernel: KernelSandbox = { backend: "macos-seatbelt", spec };
    const rec: Recorded = { shellEnvs: [], onceEnvs: [] };
    const projectDir = f.projectDir;
    const manager = {
      getOrCreate: (_key: string, o?: { env?: NodeJS.ProcessEnv }) => {
        rec.shellEnvs.push(o?.env);
        return {
          cwd: projectDir,
          execute: async () => ({ stdout: "ok", stderr: "", exitCode: 0, cwd: projectDir }),
        };
      },
      consumeBoundaryRestart: () => false,
      consumeWithdrawnRestart: () => false,
      consumeEndedRestart: () => false,
      consumeClosedRestart: () => false,
      runOnce: async (_k: KernelSandbox, _c: string, o: { cwd: string; env?: NodeJS.ProcessEnv }) => {
        rec.onceEnvs.push(o.env);
        return { stdout: "once", stderr: "", exitCode: 0, cwd: o.cwd };
      },
    } as unknown as PersistentShellManager;
    const logger = new InMemoryStructuredLogger();
    const registry = new CompositeToolRegistry([createBashTool({
      manager,
      permissionGate: opts.gate ?? { checkTool: async () => ({ verdict: "allow" }) },
      workingDir: projectDir,
      sessionKey: f.sessionKey,
      getSessionKernel: () => kernel,
      logger,
      ...(opts.getSkillEnvNames ? { getSkillEnvNames: opts.getSkillEnvNames } : {}),
    })]);
    return { registry, rec, logger };
  }

  beforeEach(() => {
    vi.stubEnv("OPENAI_API_KEY", "fake-openai");
    vi.stubEnv("ANTHROPIC_API_KEY", "fake-anthropic");
    vi.stubEnv("GH_TOKEN", "fake-gh");
  });

  it("C12 상시 셸: 스킬이 요구한 키는 남고 나머지 비밀은 빠진다", async () => {
    const h = harness({ getSkillEnvNames: async () => new Set(["OPENAI_API_KEY"]) });
    await h.registry.executeTool("bash", { command: "echo hi" }, never);
    const env = h.rec.shellEnvs[0]!;
    expect(env["OPENAI_API_KEY"]).toBe("fake-openai");
    expect("ANTHROPIC_API_KEY" in env).toBe(false);
    expect(env["GH_TOKEN"]).toBe("fake-gh");
  });

  // T-1179: the approved-skill-command half went with skill_run; the once path is the only runOnce caller.
  it("C13 한 번 승인 경로도 같은 env 를 runOnce 에 넘긴다", async () => {
    const onceGate: PermissionGate = {
      checkTool: async () => ({ verdict: "allow", oneShotWritePaths: ["/tmp/t097-once"] }),
    };
    const keep = async () => new Set(["OPENAI_API_KEY"]);
    const once = harness({ getSkillEnvNames: keep, gate: onceGate });
    await once.registry.executeTool("bash", { command: "echo hi" }, never);
    for (const [label, rec] of [["once", once.rec]] as const) {
      // The length, not the array: a failure would print every variable of the env objects.
      expect(rec.onceEnvs.length, label).toBe(1);
      const env = rec.onceEnvs[0]!;
      expect(env["OPENAI_API_KEY"], label).toBe("fake-openai");
      expect("ANTHROPIC_API_KEY" in env, label).toBe(false);
    }
  });

  it("C14 getter 가 실패해도 명령은 돌고, 비밀은 전부 빠진다", async () => {
    const h = harness({
      getSkillEnvNames: async () => {
        throw new Error("boom");
      },
    });
    const result = (await h.registry.executeTool("bash", { command: "echo hi" }, never)) as string;
    expect(result).toContain("ok");
    const env = h.rec.shellEnvs[0]!;
    expect("OPENAI_API_KEY" in env).toBe(false);
    expect("ANTHROPIC_API_KEY" in env).toBe(false);
    expect(h.logger.snapshot().some((e) => e.event === "bash.env.skill_keys_failed")).toBe(true);
  });

  it("C15 getter 옵션이 없으면 비밀을 전부 뺀다 (fail-closed)", async () => {
    const h = harness({});
    await h.registry.executeTool("bash", { command: "echo hi" }, never);
    const env = h.rec.shellEnvs[0]!;
    expect("OPENAI_API_KEY" in env).toBe(false);
    expect("ANTHROPIC_API_KEY" in env).toBe(false);
    expect(env["GH_TOKEN"]).toBe("fake-gh");
  });

  it("PM-25 NR-E2 소유자 셸은 지금 그대로 — sponge 비밀만 빠지고 사용자 토큰은 남는다", async () => {
    vi.stubEnv("GITHUB_TOKEN", "fake-github");
    const h = harness({ trust: "live-owner" });
    await h.registry.executeTool("bash", { command: "echo hi" }, never);
    const env = h.rec.shellEnvs[0]!;
    expect(env["GITHUB_TOKEN"]).toBe("fake-github");
    expect(env["GH_TOKEN"]).toBe("fake-gh");
    expect("ANTHROPIC_API_KEY" in env).toBe(false);
  });

  it("PM-25 NR-E3 예약 실행은 상시 셸·한 번 실행 셸 둘 다 허용 목록 env 를 받는다", async () => {
    vi.stubEnv("GITHUB_TOKEN", "fake-github");
    vi.stubEnv("CLAUDE_CODE_MESSAGING_TOKEN", "fake-messaging");
    const keep = async () => new Set(["OPENAI_API_KEY"]);
    const persistent = harness({ trust: "deferred-owner", getSkillEnvNames: keep });
    await persistent.registry.executeTool("bash", { command: "echo hi" }, never);
    f?.cleanup();
    // T-1179: the one-shot shell is reached through a "once" approval now (skill_run is gone).
    const onceGate: PermissionGate = {
      checkTool: async () => ({ verdict: "allow", oneShotWritePaths: ["/tmp/t097-once"] }),
    };
    const once = harness({ trust: "deferred-owner", getSkillEnvNames: keep, gate: onceGate });
    await once.registry.executeTool("bash", { command: "echo hi" }, never);
    for (const [label, env] of [["persistent", persistent.rec.shellEnvs[0]], ["once", once.rec.onceEnvs[0]]] as const) {
      expect(env, label).toBeDefined();
      for (const name of ["GITHUB_TOKEN", "GH_TOKEN", "CLAUDE_CODE_MESSAGING_TOKEN", "ANTHROPIC_API_KEY"]) {
        expect(name in env!, `${label} ${name}`).toBe(false);
      }
      expect(env!["OPENAI_API_KEY"], label).toBe("fake-openai");
      expect(env!["PATH"], label).toBe(process.env["PATH"]);
    }
  });

  it("C16 getter 는 명령마다 불리고 그때의 결과를 쓴다", async () => {
    const getter = vi
      .fn<() => Promise<ReadonlySet<string>>>()
      .mockResolvedValueOnce(new Set())
      .mockResolvedValueOnce(new Set(["OPENAI_API_KEY"]));
    const h = harness({ getSkillEnvNames: getter });
    await h.registry.executeTool("bash", { command: "echo 1" }, never);
    await h.registry.executeTool("bash", { command: "echo 2" }, never);
    expect(getter).toHaveBeenCalledTimes(2);
    expect("OPENAI_API_KEY" in h.rec.shellEnvs[0]!).toBe(false);
    expect(h.rec.shellEnvs[1]!["OPENAI_API_KEY"]).toBe("fake-openai");
  });
});

// ── T-107 (design 20261018_shell-profile-secrets): the login profile must not bring the secrets back ──

const ALL = [...SPONGE_SECRET_ENV_NAMES];
const LOOP = `for n in ${ALL.join(" ")}; do echo "$n=\${!n-unset}"; done`;
const allUnset = ALL.map((n) => `${n}=unset`).join("\n") + "\n";
const exportAll = (except: readonly string[] = []) =>
  ALL.filter((n) => !except.includes(n)).map((n) => `export ${n}=prof-${n}`);

describe("상시 셸 — 로그인 프로필이 다시 export 한 비밀을 지운다 (T-107)", () => {
  let profileHome: string;
  let shell: PersistentShell | undefined;
  let logger: InMemoryStructuredLogger;

  function withProfile(lines: readonly string[] | undefined): void {
    profileHome = mkdtempSync(join(tmpdir(), "sponge-t107-home-"));
    if (lines) writeFileSync(join(profileHome, ".bash_profile"), lines.join("\n") + "\n");
  }
  function start(opts: { clearSecretsAfterStartup?: readonly string[] } = {}): PersistentShell {
    shell = new PersistentShell({
      ...fakeShellSandbox(),
      workingDir: tmpdir(),
      env: { PATH: process.env["PATH"], HOME: profileHome },
      logger,
      ...opts,
    });
    return shell;
  }
  const survived = () => logger.snapshot().filter((e) => e.event === "bash.env.secret_survived");

  beforeEach(() => {
    logger = new InMemoryStructuredLogger();
  });
  afterEach(async () => {
    await shell?.dispose();
    shell = undefined;
    rmSync(profileHome, { recursive: true, force: true });
  });

  it("P1·P2 옵션이 없으면 프로필이 export 한 10개가 첫 명령과 다음 명령에서 모두 없다", async () => {
    withProfile(exportAll());
    const s = start();
    expect((await s.execute(LOOP, 10_000, never)).stdout).toBe(allUnset);
    expect((await s.execute(LOOP, 10_000, never)).stdout).toBe(allUnset);
    expect(survived()).toHaveLength(0);
  });

  it("P3 지울 목록에 없는 키(스킬이 요구한 키)는 프로필 값 그대로 남는다", async () => {
    withProfile(exportAll());
    const s = start({ clearSecretsAfterStartup: ALL.filter((n) => n !== "BRAVE_API_KEY") });
    const out = (await s.execute(LOOP, 10_000, never)).stdout;
    expect(out).toContain("BRAVE_API_KEY=prof-BRAVE_API_KEY\n");
    for (const n of ALL.filter((x) => x !== "BRAVE_API_KEY")) expect(out, n).toContain(`${n}=unset\n`);
  });

  it("P4 빈 목록이면 아무것도 지우지 않는다 — 기본값(전부)과 다르다", async () => {
    withProfile(exportAll());
    const s = start({ clearSecretsAfterStartup: [] });
    expect((await s.execute(LOOP, 10_000, never)).stdout).toBe(ALL.map((n) => `${n}=prof-${n}`).join("\n") + "\n");
    expect(survived()).toHaveLength(0);
  });

  it("P5 첫 명령의 결과에 시작 단계의 출력이 섞이지 않는다", async () => {
    withProfile(exportAll());
    const r = await start().execute("echo hello", 10_000, never);
    expect(r).toMatchObject({ stdout: "hello\n", stderr: "", exitCode: 0 });
  });

  it("P6·O1·O2 readonly 키는 남지만 첫 명령은 돌고, 남은 이름만 warn 으로 알린다 (값은 로그에 없다)", async () => {
    withProfile(["readonly ANTHROPIC_API_KEY=prof-ro", "export ANTHROPIC_API_KEY", ...exportAll(["ANTHROPIC_API_KEY"])]);
    const s = start();
    const r = await s.execute(`echo ok; echo "\${ANTHROPIC_API_KEY-unset}"`, 10_000, never);
    expect(r).toMatchObject({ stdout: "ok\nprof-ro\n", exitCode: 0 });
    const out = (await s.execute(LOOP, 10_000, never)).stdout;
    for (const n of ALL.filter((x) => x !== "ANTHROPIC_API_KEY")) expect(out, n).toContain(`${n}=unset\n`);
    expect(survived()).toHaveLength(1);
    expect(survived()[0]).toMatchObject({ level: "warn", names: ["ANTHROPIC_API_KEY"] });
    expect(JSON.stringify(logger.snapshot())).not.toContain("prof-");
  });

  it("O2 지워진 셸의 로그에도 값이 없고 secret_survived 가 없다", async () => {
    withProfile(exportAll());
    await start().execute("true", 10_000, never);
    expect(survived()).toHaveLength(0);
    expect(JSON.stringify(logger.snapshot())).not.toContain("prof-");
  });

  it("P7 셸을 만든 직후 기다리지 않고 넣은 명령 둘도 지운 뒤에 돈다", async () => {
    withProfile(exportAll());
    const s = start();
    const cmd = `echo "\${OPENAI_API_KEY-unset}"`;
    const [a, b] = await Promise.all([s.execute(cmd, 10_000, never), s.execute(cmd, 10_000, never)]);
    expect(a.stdout).toBe("unset\n");
    expect(b.stdout).toBe("unset\n");
  });

  it("P8 프로필 파일이 없어도 첫 명령이 돌고 warn 이 없다", async () => {
    withProfile(undefined);
    const r = await start().execute("echo ok", 10_000, never);
    expect(r).toMatchObject({ stdout: "ok\n", exitCode: 0 });
    expect(survived()).toHaveLength(0);
  });

  it("P9 셸 이름이 아닌 항목은 코드로 실행되지 않고, 정상 이름은 지워진다", async () => {
    withProfile(exportAll());
    const mark = join(profileHome, "pwned");
    const s = start({
      clearSecretsAfterStartup: ["OPENAI_API_KEY", `X$(touch ${mark}1)`, `Y;touch ${mark}2`, `Z\`touch ${mark}3\``],
    });
    const r = await s.execute(`echo ok; echo "\${OPENAI_API_KEY-unset}"`, 10_000, never);
    expect(r).toMatchObject({ stdout: "ok\nunset\n", exitCode: 0 });
    for (const i of [1, 2, 3]) expect(existsSync(`${mark}${i}`), `pwned${i}`).toBe(false);
    expect((await s.execute("echo again", 10_000, never)).stdout).toBe("again\n");
  });

  it("P10 (한계 고정) 셸 안에서 프로필을 다시 source 하면 키가 돌아온다 — 문서의 한계 문장과 같이 바뀐다", async () => {
    withProfile(exportAll());
    const r = await start().execute(`source ~/.bash_profile; echo "\${ANTHROPIC_API_KEY-unset}"`, 10_000, never);
    expect(r.stdout).toBe("prof-ANTHROPIC_API_KEY\n");
  });

  describe("manager 경유", () => {
    let manager: PersistentShellManager | undefined;
    afterEach(async () => {
      await manager?.disposeAll();
      manager = undefined;
    });

    it("M1 getOrCreate 의 지울 목록이 셸까지 간다", async () => {
      withProfile(exportAll());
      manager = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: tmpdir() });
      const s = manager.getOrCreate("k", {
        kernel: fakeKernel(),
        workingDir: tmpdir(),
        env: { PATH: process.env["PATH"], HOME: profileHome },
        clearSecretsAfterStartup: ALL.filter((n) => n !== "BRAVE_API_KEY"),
      });
      const out = (await s.execute(LOOP, 10_000, never)).stdout;
      expect(out).toContain("BRAVE_API_KEY=prof-BRAVE_API_KEY\n");
      expect(out).toContain("OPENAI_API_KEY=unset\n");
    });

    it("M2 지울 목록 없이 만들면 10개 전부 지운다", async () => {
      withProfile(exportAll());
      manager = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: tmpdir() });
      const s = manager.getOrCreate("k", { kernel: fakeKernel(), workingDir: tmpdir(), env: { PATH: process.env["PATH"], HOME: profileHome } });
      expect((await s.execute(LOOP, 10_000, never)).stdout).toBe(allUnset);
    });
  });
});

describe("레지스트리 — env 와 지울 목록이 같은 keep 에서 나온다 (T-107)", () => {
  type Opts = { env?: NodeJS.ProcessEnv; clearSecretsAfterStartup?: readonly string[] };

  function harness(getSkillEnvNames?: () => Promise<ReadonlySet<string>>) {
    const recorded: Opts[] = [];
    const manager = {
      getOrCreate: (_key: string, o?: Opts) => {
        recorded.push(o ?? {});
        return { cwd: tmpdir(), execute: async () => ({ stdout: "ok", stderr: "", exitCode: 0, cwd: tmpdir() }) };
      },
      consumeBoundaryRestart: () => false,
      consumeWithdrawnRestart: () => false,
      consumeEndedRestart: () => false,
      consumeClosedRestart: () => false,
      runOnce: async () => ({ stdout: "once", stderr: "", exitCode: 0, cwd: tmpdir() }),
    } as unknown as PersistentShellManager;
    const logger = new InMemoryStructuredLogger();
    const registry = new CompositeToolRegistry([createBashTool({
      manager,
      permissionGate: { checkTool: async () => ({ verdict: "allow" }) },
      workingDir: tmpdir(),
      sessionKey: "project:t107:cli:main",
      getSessionKernel: () => fakeKernel(),
      logger,
      ...(getSkillEnvNames ? { getSkillEnvNames } : {}),
    })]);
    return { registry, recorded, logger };
  }
  const secretsIn = (env: NodeJS.ProcessEnv) => ALL.filter((n) => n in env);

  beforeEach(() => {
    for (const n of ALL) vi.stubEnv(n, `fake-${n}`);
  });

  it("R1·R2 스킬 키는 env 에 남고 지울 목록에서 빠진다 — 둘은 서로소이고 합이 16개", async () => {
    const h = harness(async () => new Set(["BRAVE_API_KEY"]));
    await h.registry.executeTool("bash", { command: "echo hi" }, never);
    const { env, clearSecretsAfterStartup } = h.recorded[0]!;
    expect(env!["BRAVE_API_KEY"]).toBe("fake-BRAVE_API_KEY");
    expect(secretsIn(env!)).toEqual(["BRAVE_API_KEY"]);
    expect([...clearSecretsAfterStartup!].sort()).toEqual(ALL.filter((n) => n !== "BRAVE_API_KEY").sort());
    expect(secretsIn(env!).filter((n) => clearSecretsAfterStartup!.includes(n))).toEqual([]);
    expect(new Set([...secretsIn(env!), ...clearSecretsAfterStartup!]).size).toBe(16);
  });

  it("R3 getter 가 실패하면 10개 전부 지우고 env 에 비밀이 없다 — skill_keys_failed 는 그대로", async () => {
    const h = harness(async () => {
      throw new Error("boom");
    });
    expect(await h.registry.executeTool("bash", { command: "echo hi" }, never)).toContain("ok");
    const { env, clearSecretsAfterStartup } = h.recorded[0]!;
    expect([...clearSecretsAfterStartup!].sort()).toEqual([...ALL].sort());
    expect(secretsIn(env!)).toEqual([]);
    expect(h.logger.snapshot().filter((e) => e.event === "bash.env.skill_keys_failed")).toHaveLength(1);
  });

  it("R4 getter 옵션이 없으면 10개 전부 지우고 env 에 비밀이 없다", async () => {
    const h = harness();
    await h.registry.executeTool("bash", { command: "echo hi" }, never);
    const { env, clearSecretsAfterStartup } = h.recorded[0]!;
    expect([...clearSecretsAfterStartup!].sort()).toEqual([...ALL].sort());
    expect(secretsIn(env!)).toEqual([]);
  });
});

describe("T-137 openai-chat 업체 키 — 자식 env 에서 지워진다 (E5)", () => {
  const VENDOR_KEYS = ["OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "GROQ_API_KEY", "TOGETHER_API_KEY", "FIREWORKS_API_KEY"];
  let shell: PersistentShell | undefined;
  beforeEach(() => {
    for (const name of VENDOR_KEYS) vi.stubEnv(name, `fake-${name}`);
    home = mkdtempSync(join(tmpdir(), "sponge-t137-home-"));
    vi.stubEnv("HOME", home);
  });
  afterEach(async () => {
    await shell?.dispose();
    shell = undefined;
  });

  it("E5 다섯 업체 키를 process.env 에 넣고 셸을 만들면 다섯 개 모두 없다", async () => {
    shell = new PersistentShell({ ...fakeShellSandbox(), workingDir: tmpdir() });
    for (const name of VENDOR_KEYS) {
      const r = await shell.execute(`printf '%s' "\${${name}-unset}"`, 5000, never);
      expect(r.stdout, name).toBe("unset");
    }
  });
});

describe("T-149 anthropic-messages 업체 키 — 자식 env 에서 지워진다 (W4)", () => {
  const VENDOR_KEYS = ["MINIMAX_API_KEY", "KIMI_API_KEY"];
  let shell: PersistentShell | undefined;
  beforeEach(() => {
    for (const name of VENDOR_KEYS) vi.stubEnv(name, `fake-${name}`);
    home = mkdtempSync(join(tmpdir(), "sponge-t149-home-"));
    vi.stubEnv("HOME", home);
  });
  afterEach(async () => {
    await shell?.dispose();
    shell = undefined;
  });

  it("W4 두 업체 키를 process.env 에 넣고 셸을 만들면 둘 다 없다", async () => {
    shell = new PersistentShell({ ...fakeShellSandbox(), workingDir: tmpdir() });
    for (const name of VENDOR_KEYS) {
      const r = await shell.execute(`printf '%s' "\${${name}-unset}"`, 5000, never);
      expect(r.stdout, name).toBe("unset");
    }
  });
});
