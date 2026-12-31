/**
 * bash 셸 env 의 스킬 예외 배선 — 세션의 eligible 스킬이 `requires.env` 로 요구한 키만 셸에 남는다
 * (T-097, design 20261018_child-env-secrets D2 · §5 C17~C19).
 *
 * 실제 조립(`createSessionAwareExecutor` → `tools.ts` → bash 레지스트리)에 대역 셸 매니저와 대역 스킬 로더를 넣고,
 * 매니저가 받은 env 로 확인한다. 배선이 빠지면 조용히 모든 비밀이 빠져 스킬만 깨지므로 조립 경로로 본다.
 */
import { SkillLoader } from "../../../src/platform/skills/loader.js";
import { testApprovalsFileFor } from "../../helpers/skill-approvals.js";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionAwareExecutor } from "../../../src/app/bootstrap/session-executor.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import type { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { readableManifest } from "../../helpers/sandbox-options.js";
import { requiredExecutorDeps } from "../../helpers/session-executor-deps.js";

const signal = () => new AbortController().signal;
const tick = () => new Promise((r) => setTimeout(r, 0));

let base: string;
let skillsA: string;
let skillsB: string;

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), "sponge-skill-env-wiring-"));
  skillsA = path.join(base, "a", "skills");
  skillsB = path.join(base, "b", "skills");
  mkdirSync(skillsA, { recursive: true });
  mkdirSync(skillsB, { recursive: true });
  vi.stubEnv("OPENAI_API_KEY", "fake-openai");
  vi.stubEnv("BRAVE_API_KEY", "fake-brave");
  vi.stubEnv("ANTHROPIC_API_KEY", "fake-anthropic");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

const skill = (name: string, env?: string[]) => ({
  name,
  description: "t",
  source: "project",
  filePath: `/x/${name}/SKILL.md`,
  baseDir: `/x/${name}`,
  metadata: env ? { sponge: { requires: { env } } } : {},
});

function harness(realLoader?: SkillLoader) {
  const shellWithdrawn: (ReadonlySet<string> | undefined)[] = [];
  const shellEnvs: (NodeJS.ProcessEnv | undefined)[] = [];
  const fakeShell = {
    cwd: base,
    execute: async () => ({ stdout: "ok", stderr: "", exitCode: 0, cwd: base }),
  };
  const shellManager = {
    getOrCreate: (_key: string, opts?: { env?: NodeJS.ProcessEnv; withdrawnEnv?: ReadonlySet<string> }) => {
      shellEnvs.push(opts?.env);
      shellWithdrawn.push(opts?.withdrawnEnv);
      return fakeShell;
    },
    consumeBoundaryRestart: () => false,
    consumeWithdrawnRestart: () => false,
    consumeEndedRestart: () => false,
    consumeClosedRestart: () => false,
    runOnce: async () => ({ stdout: "ok", stderr: "", exitCode: 0, cwd: base }),
  } as unknown as PersistentShellManager;
  const loadCalls: ({ projectSkillsDir?: string } | undefined)[] = [];
  const bySkillsDir: Record<string, ReturnType<typeof skill>[]> = {
    [skillsA]: [skill("needs-openai", ["OPENAI_API_KEY"]), skill("plain")],
    [skillsB]: [skill("needs-brave", ["BRAVE_API_KEY"])],
  };
  const skillLoader = {
    loadEligibleSkills: async (overrides?: { projectSkillsDir?: string }) => {
      loadCalls.push(overrides);
      return overrides?.projectSkillsDir ? (bySkillsDir[overrides.projectSkillsDir] ?? []) : [];
    },
    findEligibleSkill: async () => undefined,
    withdrawnEnvNames: async () => new Set<string>(),
  };
  const logger = new InMemoryStructuredLogger();
  const pending: Array<(out: AttemptOutput) => void> = [];
  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps(),
    locale: "ko",
    defaultWorkspaceRoot: base,
    sandbox: {
      availability: { kind: "available", backend: "macos-seatbelt" },
      config: { denyRead: [] },
      projects: {
        projectDir: () => base,
        loadManifest: () => readableManifest(),
      },
      homeDir: base,
      spongeDataDir: path.join(base, ".sponge"),
      gatewayPort: 39217,
      mcpPort: 39218,
      guideDir: null,
      bundledSkillsDir: null,
      developerCacheFile: null,
      tempCodeCacheNames: [],
    },
    router: {
      execute: () => new Promise<AttemptOutput>((resolve) => pending.push(resolve)),
    },
    config: {},
    logger,
    shellManager,
    permissionGate: { checkTool: async () => ({ verdict: "allow" }) } as unknown as BashPermissionGate,
    skillLoader: realLoader ?? (skillLoader as never),
    projectSkillsDirFor: (key: string) => (key.includes(":a:") ? skillsA : skillsB),
    claimedByChannel: () => false,
    channelConversationLabel: () => "Telegram",
    channelDrawsTables: () => false,
    ownerCommands: [],
  });
  return { bundle, shellEnvs, shellWithdrawn, loadCalls, pending };
}

function runInput(sessionKey: string, trust: "live-owner" | "deferred-owner" = "live-owner"): AttemptInput {
  return {
    runId: "run",
    sessionId: "s",
    attempt: 1,
    provider: "claudecode",
    model: "cc-x",
    history: [], turn: "m",
    sessionKey: normalizeStoreSessionKey(sessionKey),
    abortSignal: new AbortController().signal,
    sessionTrust: { reach: "owner-only", trust },
  };
}

async function bashOnce(h: ReturnType<typeof harness>, key: string, trust?: "deferred-owner"): Promise<void> {
  const run = h.bundle.execute(runInput(key, trust));
  await tick();
  const ctx = h.bundle.getSessionToolContext(key, signal());
  await ctx.registry.executeTool("bash", { command: "echo hi" }, signal());
  h.pending.shift()!({ assistantText: "ok" } as AttemptOutput);
  await run;
}

describe("bash 셸 env — 세션 스킬의 requires.env 배선 (T-097)", () => {
  it("C17·C19 세션 A 의 셸에는 A 스킬이 요구한 키만 남고, B 프로젝트 스킬의 키와 다른 비밀은 없다", async () => {
    const h = harness();
    await bashOnce(h, "project:a:cli:1");
    // The length, not the array: a failure would print every variable of the env objects.
    expect(h.shellEnvs.length).toBe(1);
    const env = h.shellEnvs[0]!;
    expect(env["OPENAI_API_KEY"]).toBe("fake-openai");
    expect("BRAVE_API_KEY" in env).toBe(false);
    expect("ANTHROPIC_API_KEY" in env).toBe(false);
  });

  it("C18 getter 는 그 세션의 프로젝트 스킬 폴더로 eligible 스킬을 읽는다", async () => {
    const h = harness();
    await bashOnce(h, "project:b:cli:1");
    expect(h.loadCalls.some((c) => c?.projectSkillsDir === skillsB)).toBe(true);
    expect(h.loadCalls.some((c) => c?.projectSkillsDir === skillsA)).toBe(false);
    const env = h.shellEnvs[0]!;
    expect(env["BRAVE_API_KEY"]).toBe("fake-brave");
    expect("OPENAI_API_KEY" in env).toBe(false);
  });
});

describe("bash 셸 env — 끈 내장 스킬의 키 (T-2233)", () => {
  const KEY = "T2233_SKILL_KEY";
  const BIN = "t2233-no-such-bin";
  const OWNER = "project:a:cli:1";
  const requires = (over: { env?: string[]; bins?: string[] }) => `metadata: ${JSON.stringify({ sponge: { requires: over } })}\n`;
  const NEEDS = requires({ env: [KEY] });
  const NEEDS_UNMET = requires({ env: [KEY], bins: [BIN] });

  function put(dir: string, name: string, metadata = ""): void {
    mkdirSync(path.join(dir, name), { recursive: true });
    writeFileSync(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: d\n${metadata}---\n\n본문\n`);
    if (dir === skillsA) writeFileSync(testApprovalsFileFor(dir), JSON.stringify({ [name]: { approvedAt: "2026-11-09T00:00:00.000Z" } }));
  }
  const tier = (name: "bundled" | "user") => path.join(base, name);

  /** 실제 로더로 조립하고 `off` 를 끈 채 bash 를 한 번 부른 뒤, 셸이 받은 것을 돌려준다. */
  async function shellWith(off: string[], trust?: "deferred-owner") {
    const loader = new SkillLoader({
      approvalsFileFor: testApprovalsFileFor,
      bundledSkillsDir: tier("bundled"),
      userSkillsDir: tier("user"),
      disabledSkills: async () => new Set(off),
    });
    const h = harness(loader);
    await bashOnce(h, OWNER, trust);
    expect(h.shellEnvs.length).toBe(1);
    return { value: h.shellEnvs[0]![KEY], hasSecret: "ANTHROPIC_API_KEY" in h.shellEnvs[0]!, withdrawn: [...(h.shellWithdrawn[0] ?? [])] };
  }
  beforeEach(() => vi.stubEnv(KEY, "fake-key"));

  it("T-2233 B2 켜져 있으면 값이 있고 끄면 없다", async () => {
    put(tier("bundled"), "s", NEEDS);
    expect(await shellWith([])).toMatchObject({ value: "fake-key", withdrawn: [] });
    expect(await shellWith(["s"])).toMatchObject({ value: undefined, withdrawn: [KEY] });
  });

  it.each(["bundled", "project"] as const)("T-2233 B4 다른 적격 스킬(%s)이 같은 키를 요구하면 남는다", async (other) => {
    put(tier("bundled"), "s", NEEDS);
    const dir = other === "bundled" ? tier("bundled") : skillsA;
    put(dir, "t", NEEDS);
    expect((await shellWith(["s"])).value).toBe("fake-key");
    put(dir, "t", NEEDS_UNMET);
    expect((await shellWith(["s"])).value).toBeUndefined();
  });

  it("T-2233 B7 예약 실행의 좁힌 셸도 같다 — sponge 비밀은 어느 쪽에도 없다", async () => {
    put(tier("bundled"), "s", NEEDS);
    expect(await shellWith([], "deferred-owner")).toMatchObject({ value: "fake-key", hasSecret: false });
    expect(await shellWith(["s"], "deferred-owner")).toMatchObject({ value: undefined, hasSecret: false });
  });

  it.each(["user", "project"] as const)("T-2233 B8 %s 스킬이 덮은 내장을 끄면 덮은 쪽이 요구할 때만 키가 남는다", async (over) => {
    put(tier("bundled"), "s", NEEDS);
    const dir = over === "user" ? tier("user") : skillsA;
    put(dir, "s");
    expect((await shellWith(["s"])).value).toBeUndefined();
    put(dir, "s", NEEDS);
    expect((await shellWith(["s"])).value).toBe("fake-key");
    put(dir, "s", NEEDS_UNMET);
    expect((await shellWith(["s"])).value).toBeUndefined();
  });
});
