/**
 * 프로브(사전 점검) run 중 MCP 경로의 도구 실행 차단 — run 20260930_cron-dry-run-skill-run §5 (DR-22~30).
 *
 * 결함: claudecode는 도구를 MCP 서버로 호출하고 서버는 `getSessionToolContext`의 레지스트리를 쓰는데,
 * 프로브 감쌈은 `router.execute`에 넘기는 `toolRegistry`에만 걸려 있었다 → 점검 run에서 정책이 허용한
 * 모든 도구가 실제로 실행됐다(2026-09-29 F-7).
 */
import { appendFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { skillFileIn } from "../../../src/core/skills/skill-paths.js";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSessionAwareExecutor } from "../../../src/app/bootstrap/session-executor.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { SkillDraftStore } from "../../../src/platform/skills/draft-store.js";
import { SkillDraftService } from "../../../src/app/skills/skill-draft-service.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import type { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { ProbeToolRegistry, PROBE_REAL_RESULT_TOOLS } from "../../../src/adapters/tools/probe-registry.js";
import { PROBE_RESULT } from "../../../src/adapters/tools/probe-result.js";
import { createCronDryRun } from "../../../src/app/cron/dry-run.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import { executeToolCall } from "../../../src/adapters/providers/_common/tool-executor.js";
import { TrustClampPolicy } from "../../../src/app/security/tool-capability-tables.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import { fillTemplate } from "../../../src/core/text/template.js";
import { passingDryRun } from "../../helpers/passing-dry-run.js";
import { readableManifest, makeSandboxOptions } from "../../helpers/sandbox-options.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { requiredExecutorDeps } from "../../helpers/session-executor-deps.js";
import { testApprovalsFileFor } from "../../helpers/skill-approvals.js";
import { seedDraft } from "../../helpers/skill-draft-seed.js";

const KEY = normalizeStoreSessionKey("project:stocks:cron:dry-run");
const OTHER_KEY = normalizeStoreSessionKey("project:stocks:cli:main");
/** Fake home for the boundary only — never created (see `makeHarness`). */
const BOUNDARY_ROOT = "/sponge-probe-session";
const CRON_TRUST = { reach: "owner-only", trust: "deferred-owner" } as const;
const signal = () => new AbortController().signal;

type Pending = { input: AttemptInput; resolve: (out: AttemptOutput) => void; reject: (err: unknown) => void };

let base: string;
let skillsRoot: string;
let shellRuns: string[];
let pending: Pending[];

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), "sponge-probe-session-"));
  skillsRoot = path.join(base, "skills");
  mkdirSync(skillsRoot, { recursive: true });
  shellRuns = [];
  pending = [];
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

/** 도착한 run을 **붙잡아 두는** 라우터 — run이 진행 중인 동안 MCP 컨텍스트를 관찰하려는 것. */
function makeHarness(extra: Partial<Parameters<typeof createSessionAwareExecutor>[0]> = {}) {
  const logger = new InMemoryStructuredLogger();
  const fakeShell = {
    execute: async (command: string) => {
      shellRuns.push(command);
      return { stdout: "ok", stderr: "", exitCode: 0, cwd: "/x" };
    },
  };
  const shellManager = {
    getOrCreate: () => fakeShell,
    consumeBoundaryRestart: () => false,
    consumeWithdrawnRestart: () => false,
    consumeEndedRestart: () => false,
    consumeClosedRestart: () => false,
    // A command approved "once" runs as its own process.
    runOnce: async (_kernel: unknown, command: string) => fakeShell.execute(command),
  } as unknown as PersistentShellManager;
  const draftStore = new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor });
  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps(),
    locale: "ko",
    defaultWorkspaceRoot: base,
    // 게이트는 경계 없이는 아무 명령도 판정하지 않는다(2026-10-14) — bash 의 셸 경로가 게이트를 지난다.
    // 커널은 "있음"으로 둔다: 없으면 bash 도구가 노출되지 않는다(셸은 가짜라 실제 격리는 없다).
    sandbox: {
      availability: { kind: "available", backend: "macos-seatbelt" },
      config: { denyRead: [] },
      // The boundary's folders sit outside the OS temp folder, as they do in real use (`~/.sponge/projects/<name>`).
      // The seal is built from them (data folder, credential folders under home, the scheduled run's personal-layer
      // carve-outs inside the project); under `mkdtemp(tmpdir())` they land inside `/tmp` on Linux, so the `/tmp`
      // temp zone would contain the seal and be dropped (PM-23), and `touch /tmp/marker` below would be refused
      // instead of reaching the marker (T-317). Path strings only: nothing is written there.
      projects: {
        projectDir: () => path.join(BOUNDARY_ROOT, ".sponge", "projects", "stocks"),
        loadManifest: () => readableManifest(),
      },
      homeDir: BOUNDARY_ROOT,
      spongeDataDir: path.join(BOUNDARY_ROOT, ".sponge"),
      gatewayPort: 39217,
      mcpPort: 39218,
      guideDir: null,
      bundledSkillsDir: null,
      developerCacheFile: null,
      tempCodeCacheNames: [],
    },
    router: {
      execute: (input: AttemptInput) =>
        new Promise<AttemptOutput>((resolve, reject) => {
          pending.push({ input, resolve, reject });
        }),
    },
    config: {},
    logger,
    shellManager,
    permissionGate: new BashPermissionGate({ logger }),
    draftStore,
    skillLoader: { findEligibleSkill: async () => undefined } as never,
    projectSkillsDirFor: () => skillsRoot,
    ...extra,
    claimedByChannel: () => false,
    channelConversationLabel: () => "Telegram",
    channelDrawsTables: () => false,
    ownerCommands: [],
  });
  const service = new SkillDraftService({ eligibleSkills: async () => [], unmetSkills: async () => [], unusedBuiltin: async () => undefined, locale: "ko", draftStore, skillsRootFor: () => skillsRoot });
  return { bundle, draftStore, service };
}

function runInput(overrides: Partial<AttemptInput>): AttemptInput {
  return {
    runId: "run",
    sessionId: "s",
    attempt: 1,
    provider: "claudecode",
    model: "cc-x",
    history: [], turn: "m",
    sessionKey: KEY,
    abortSignal: new AbortController().signal,
    sessionTrust: CRON_TRUST,
    ...overrides,
  };
}

const done = (p: Pending) => p.resolve({ assistantText: "ok" } as AttemptOutput);
const tick = () => new Promise((r) => setTimeout(r, 0));

async function shellRunThroughContext(h: ReturnType<typeof makeHarness>, key: string): Promise<unknown> {
  const ctx = h.bundle.getSessionToolContext(key, signal());
  return ctx.registry.executeTool("bash", { command: "touch /tmp/marker" }, signal());
}

/** The body and the folder line `skill_view` returns (no approval line since T-1179 D6, no old run line here). */
function skillViewShown(skill: { body: string; dirPath: string }): string {
  return `${skill.body}\n\n${fillTemplate(MODEL_COPY.results.skillView.folder, { dir: skill.dirPath })}`;
}

describe("프로브 run 중 MCP 컨텍스트 (D1)", () => {
  it("DR-22 프로브 run이 진행 중이면 MCP 컨텍스트의 레지스트리는 실행 없이 표식을 돌려준다", async () => {
    const h = makeHarness();
    const run = h.bundle.execute(runInput({ probeTools: true }));
    await tick();

    const ctx = h.bundle.getSessionToolContext(KEY, signal());
    expect(ctx.registry).toBeInstanceOf(ProbeToolRegistry);
    await expect(shellRunThroughContext(h, KEY)).resolves.toBe(PROBE_RESULT);
    expect(shellRuns).toEqual([]);

    done(pending[0]!);
    await run;
  });

  it("DR-23 일반 run 중에는 감싸지 않은 실제 레지스트리다", async () => {
    const h = makeHarness();
    const run = h.bundle.execute(runInput({ sessionKey: OTHER_KEY, sessionTrust: { reach: "owner-only", trust: "live-owner" } }));
    await tick();
    expect(h.bundle.getSessionToolContext(OTHER_KEY, signal()).registry).not.toBeInstanceOf(ProbeToolRegistry);
    done(pending[0]!);
    await run;
  });

  it("DR-24 다른 키가 프로브 중이어도 프로브가 아닌 키는 실제 레지스트리다 (키별 격리)", async () => {
    const h = makeHarness();
    const live = h.bundle.execute(runInput({ sessionKey: OTHER_KEY, sessionTrust: { reach: "owner-only", trust: "live-owner" } }));
    const probe = h.bundle.execute(runInput({ probeTools: true }));
    await tick();

    expect(h.bundle.getSessionToolContext(OTHER_KEY, signal()).registry).not.toBeInstanceOf(ProbeToolRegistry);
    expect(h.bundle.getSessionToolContext(KEY, signal()).registry).toBeInstanceOf(ProbeToolRegistry);

    pending.forEach(done);
    await Promise.all([live, probe]);
  });

  it("DR-25 프로브 run이 끝나면 실제 레지스트리로 돌아온다", async () => {
    const h = makeHarness();
    const run = h.bundle.execute(runInput({ probeTools: true }));
    await tick();
    done(pending[0]!);
    await run;
    expect(h.bundle.getSessionToolContext(KEY, signal()).registry).not.toBeInstanceOf(ProbeToolRegistry);
  });

  it("DR-26 프로브 run 중 라우터가 던져도 표시가 남지 않는다 (누수 없음)", async () => {
    const h = makeHarness();
    const run = h.bundle.execute(runInput({ probeTools: true }));
    await tick();
    pending[0]!.reject(new Error("router boom"));
    await expect(run).rejects.toThrow("router boom");
    expect(h.bundle.getSessionToolContext(KEY, signal()).registry).not.toBeInstanceOf(ProbeToolRegistry);
  });

  it("DR-27 프로브 run이 취소돼도 표시가 남지 않는다", async () => {
    const h = makeHarness();
    const ac = new AbortController();
    const run = h.bundle.execute(runInput({ probeTools: true, abortSignal: ac.signal }));
    await tick();
    ac.abort();
    pending[0]!.reject(new DOMException("Run aborted", "AbortError"));
    await expect(run).rejects.toThrow();
    expect(h.bundle.getSessionToolContext(KEY, signal()).registry).not.toBeInstanceOf(ProbeToolRegistry);
  });

  it("DR-28 같은 키의 프로브 run이 겹치면 마지막이 끝날 때까지 보호가 유지된다", async () => {
    const h = makeHarness();
    const a = h.bundle.execute(runInput({ runId: "a", probeTools: true }));
    const b = h.bundle.execute(runInput({ runId: "b", probeTools: true }));
    await tick();

    done(pending[0]!);
    await a;
    // A는 끝났지만 B가 진행 중 — 여전히 프로브
    expect(h.bundle.getSessionToolContext(KEY, signal()).registry).toBeInstanceOf(ProbeToolRegistry);
    await expect(shellRunThroughContext(h, KEY)).resolves.toBe(PROBE_RESULT);

    done(pending[1]!);
    await b;
    expect(h.bundle.getSessionToolContext(KEY, signal()).registry).not.toBeInstanceOf(ProbeToolRegistry);
    expect(shellRuns).toEqual([]);
  });

  it("DR-29 API provider 경로: router에 넘어가는 toolRegistry도 실행하지 않는다 (기존 안전 경로 회귀 고정)", async () => {
    const h = makeHarness();
    const run = h.bundle.execute(runInput({ probeTools: true }));
    await tick();
    const registry = pending[0]!.input.toolRegistry!;
    await expect(registry.executeTool("bash", { command: "touch /tmp/marker" }, signal())).resolves.toBe(PROBE_RESULT);
    expect(shellRuns).toEqual([]);
    done(pending[0]!);
    await run;
  });

  // run 20261017_cron-dry-run-skill-view §5 — 점검 run 이 스킬 본문을 실제로 받는다(위임 사슬이 끊기지 않는다).
  const NEWS_SKILL = { name: "news", description: "t", body: "# 뉴스\nbash 로 수집 스크립트를 실행한다.", dirPath: "/s/news", metadata: {}, source: "project" };
  const newsLoader = { findEligibleSkill: async (name: string) => (name === "news" ? NEWS_SKILL : undefined) } as never;

  it("SV-05 MCP 경로: 프로브 run 중 skill_view 는 표식이 아니라 스킬 본문을 돌려준다", async () => {
    const h = makeHarness({ skillLoader: newsLoader });
    const run = h.bundle.execute(runInput({ probeTools: true }));
    await tick();
    const ctx = h.bundle.getSessionToolContext(KEY, signal());
    const result = await ctx.registry.executeTool("skill_view", { name: "news" }, signal());
    expect(result).not.toBe(PROBE_RESULT);
    expect(result).toContain("수집 스크립트");
    done(pending[0]!);
    await run;
  });

  it("SV-06 API provider 경로: router 에 넘어가는 toolRegistry 도 skill_view 본문을 돌려준다", async () => {
    const h = makeHarness({ skillLoader: newsLoader });
    const run = h.bundle.execute(runInput({ probeTools: true }));
    await tick();
    const registry = pending[0]!.input.toolRegistry!;
    const result = await registry.executeTool("skill_view", { name: "news" }, signal());
    expect(result).not.toBe(PROBE_RESULT);
    expect(result).toContain("수집 스크립트");
    done(pending[0]!);
    await run;
  });

  // T-291 — 승인 뒤 바뀐 스킬: 점검 run 의 skill_view 는 승인 줄 없이 본문만. T-1179 D6 부터 승인 줄은 실제 run 에도
  // 없다 — 두 run 이 같은 글을 받는다(SC-59).
  const BRIEFING = { name: "briefing", description: "t", body: "본문", dirPath: "/s/briefing", metadata: {}, source: "project" };
  const briefingLoader = { findEligibleSkill: async (name: string) => (name === "briefing" ? BRIEFING : undefined) } as never;
  /** What a pre-check `skill_view` returns: the body plus the folder line, with no approval line. */
  const briefingShown = skillViewShown(BRIEFING);
  function driftedHarness() {
    const h = makeHarness({ skillLoader: briefingLoader });
    const metadata = JSON.stringify({ sponge: { requires: { bins: ["echo"] } } });
    const content = `---\nname: briefing\ndescription: t\nmetadata: ${metadata}\n---\n\n본문\n`;
    seedDraft(skillsRoot, "briefing", content);
    const approved = h.service.approve(KEY, "briefing");
    if (!approved.ok) throw new Error(`approve failed: ${JSON.stringify(approved.error)}`);
    appendFileSync(skillFileIn(skillsRoot, "active", "briefing"), "추가\n");
    return h;
  }

  it("SV-14 SC-59 MCP 경로: 승인 뒤 바뀐 스킬의 skill_view 는 점검 run·실제 run 모두 본문+폴더 줄뿐이다 (T-1179 D6)", async () => {
    const h = driftedHarness();
    const probeRun = h.bundle.execute(runInput({ probeTools: true }));
    await tick();
    const probed = await h.bundle.getSessionToolContext(KEY, signal()).registry.executeTool("skill_view", { name: "briefing" }, signal());
    expect(probed).toBe(briefingShown);
    done(pending[0]!);
    await probeRun;

    const realRun = h.bundle.execute(runInput({ runId: "real" }));
    await tick();
    const real = await h.bundle.getSessionToolContext(KEY, signal()).registry.executeTool("skill_view", { name: "briefing" }, signal());
    expect(real).toBe(briefingShown);
    done(pending[1]!);
    await realRun;
  });

  it("SV-15 SC-59 API provider 경로: 승인 뒤 바뀐 스킬의 skill_view 는 점검 run·실제 run 모두 본문+폴더 줄뿐이다 (T-1179 D6)", async () => {
    const h = driftedHarness();
    const probeRun = h.bundle.execute(runInput({ probeTools: true }));
    await tick();
    const probed = await pending[0]!.input.toolRegistry!.executeTool("skill_view", { name: "briefing" }, signal());
    expect(probed).toBe(briefingShown);
    done(pending[0]!);
    await probeRun;

    const realRun = h.bundle.execute(runInput({ runId: "real" }));
    await tick();
    const real = await pending[1]!.input.toolRegistry!.executeTool("skill_view", { name: "briefing" }, signal());
    expect(real).toBe(briefingShown);
    done(pending[1]!);
    await realRun;
  });
});

describe("전수 스윕 (D4) — 새 도구가 생기면 자동으로 대상이 된다", () => {
  const LIVE_OWNER = { reach: "owner-only", trust: "live-owner" } as const;

  function sideEffectPorts() {
    const calls = { cron: 0, distill: 0 };
    return {
      calls,
      extra: {
        cron: {
          registrar: {
            addJob: () => {
              calls.cron += 1;
              return { ok: true } as const;
            },
            listJobs: () => [],
            updateJob: () => ({ ok: false, reason: "not-found" }) as const,
            holdOneShot: () => () => {},
            removeJob: () => ({ ok: true }) as const,
          },
          dryRun: passingDryRun(),
        },
        projectDistill: {
          distill: async () => {
            calls.distill += 1;
            return { status: "nothing" as const };
          },
        },
      },
    };
  }

  it("DR-31 프로브 중 MCP 컨텍스트의 **모든** 도구 호출이 실행에 닿지 않는다 (bash 판정·skill_view 본문만 표식이 아니다)", async () => {
    const ports = sideEffectPorts();
    const h = makeHarness(ports.extra);
    // 노출 도구가 가장 많은 좌표(live-owner)로 프로브를 돌린다 — 최악의 경우를 본다.
    const run = h.bundle.execute(runInput({ sessionKey: OTHER_KEY, sessionTrust: LIVE_OWNER, probeTools: true }));
    await tick();

    const ctx = h.bundle.getSessionToolContext(OTHER_KEY, signal());
    const names = (await ctx.registry.listTools()).map((t) => t.name);
    // 죽은 스윕 방지 — 실행 능력이 있는 대표 도구가 실제로 열거돼야 한다.
    expect(names).toEqual(expect.arrayContaining(["bash", "web_fetch", "cron_create", "project_distill"]));
    // SC-73 (T-1179): skill_run 은 없다 — 점검이 부를 skill_run probe 도 없다.
    expect(names).not.toContain("skill_run");

    // R6 (T-079): every name in the real-result list is a tool that exists here; a rename would silently
    // turn that read tool back into a marker. Those tools are read-only and get real results on purpose,
    // so the sweep (which calls with `{}`) leaves them out.
    // `web_search` exists only when a search provider is configured, which this harness does not do.
    expect(names).toEqual(expect.arrayContaining([...PROBE_REAL_RESULT_TOOLS].filter((n) => n !== "web_search")));
    const notMarker: string[] = [];
    for (const name of names) {
      if (PROBE_REAL_RESULT_TOOLS.has(name)) continue;
      // skill_view·bash 는 `{}` 를 입력 오류로 던진다 — 유효한 입력을 넘겨야 결과로 판정된다(SV-08, T-180).
      const input = name === "skill_view" ? { name: "briefing" } : name === "bash" ? { command: "cat /etc/hosts" } : {};
      // A tool that reached its real body and failed (skill_view on a skill this harness lacks throws since
      // T-1255) is not a marker either.
      const result = await ctx.registry.executeTool(name, input, signal()).catch((error: unknown) => error);
      if (result !== PROBE_RESULT) notMarker.push(name);
    }

    expect(shellRuns).toEqual([]);
    expect(ports.calls).toEqual({ cron: 0, distill: 0 });
    // DR-33 화이트리스트 스냅샷: 프로브 실행(executeProbe)을 구현한 도구는 bash·skill_view 뿐이다(skill_run 은 T-1179 에서 삭제)
    // (skill_view 는 run 20261017_cron-dry-run-skill-view SV-08 — 부작용 없는 본문 읽기. bash 는 run
    // 20261025_cron-check-bash-gate — 경로 판정만 돌리고, 밖 경로 `cat /etc/hosts` 는 점검에 승인 함수가 없어 거부 문장을 받는다).
    // 다른 도구가 구현을 추가하면 이 테스트가 깨져 §5를 다시 보게 한다.
    expect([...notMarker].sort()).toEqual(["bash", "skill_view"]);

    done(pending[0]!);
    await run;
  });

  it("DR-32 대조군: 같은 포트가 일반 run에서는 실제로 호출된다 — 스윕의 스파이가 죽어 있지 않다", async () => {
    const ports = sideEffectPorts();
    const h = makeHarness(ports.extra);
    const run = h.bundle.execute(runInput({ sessionKey: OTHER_KEY, sessionTrust: LIVE_OWNER }));
    await tick();

    const ctx = h.bundle.getSessionToolContext(OTHER_KEY, signal());
    await ctx.registry.executeTool("cron_create", { when: "0 9 * * *", prompt: "브리핑" }, signal());
    await ctx.registry.executeTool("project_distill", {}, signal());

    expect(ports.calls.cron).toBeGreaterThanOrEqual(1);
    expect(ports.calls.distill).toBeGreaterThanOrEqual(1);

    done(pending[0]!);
    await run;
  });
});

/**
 * 결함 재현 — run 20261017_cron-dry-run-skill-view §5 SV-07.
 *
 * 2026-10-16: "X 스킬을 실행하라"는 예약의 점검에서 skill_view 가 표식만 돌려줘, 모델이 본문(bash 로 스크립트
 * 실행)을 못 보고 멈췄다 → `blockedCount: 0` 거짓 통과 → 발동 시 trust-clamp 가 bash 를 거부.
 * 대역 모델은 본문에 표지가 **있을 때만** 도구를 부른다 — 본문을 받지 못하면 실제 모델처럼 멈춘다.
 * 판정은 실제 `executeToolCall` + 실제 `TrustClampPolicy` 를 지난다(MCP 서버가 하듯 컨텍스트의 attemptInput 으로).
 *
 * 2026-10-17(PM-25): 예약 실행의 bash 는 도구 단위로 막히지 않는다 — 막힌 도구는 남은 넷 중 `skill_create` 로 고정한다.
 */
describe("사전 점검이 스킬 본문 뒤의 막힌 도구를 잡는다 (SV-07)", () => {
  const MARKER = "RUN_BASH_MARKER";

  it("PM-25 RP-8 SV-07 deferred-owner 점검: 본문이 skill_create 를 시키면 막힘으로 보고되고, 같은 본문의 집 안 bash 는 막힘이 아니다", async () => {
    const logger = new InMemoryStructuredLogger();
    const fakeShell = {
      execute: async (command: string) => {
        shellRuns.push(command);
        return { stdout: "ok", stderr: "", exitCode: 0, cwd: "/x" };
      },
    };
    const skill = { name: "news", description: "t", body: `# 뉴스\n${MARKER}: bash 로 수집 스크립트를 실행하고 skill_create 로 요약 스킬을 만든다.`, dirPath: "/s/news", metadata: {}, source: "project" };
    let bundleRef: ReturnType<typeof createSessionAwareExecutor> | undefined;
    const bundle = createSessionAwareExecutor({
      webAddresses: "not-asked",
      ...requiredExecutorDeps(),
      locale: "ko",
      claimedByChannel: () => false,
      channelConversationLabel: () => "Telegram",
      channelDrawsTables: () => false,
      ownerCommands: [],
      defaultWorkspaceRoot: base,
      sandbox: makeSandboxOptions(base),
      router: {
        execute: async (input: AttemptInput): Promise<AttemptOutput> => {
          const ctx = bundleRef!.getSessionToolContext(input.sessionKey!, input.abortSignal);
          if (ctx.degraded) throw new Error("session registry missing");
          const view = await ctx.registry.executeTool("skill_view", { name: "news" }, input.abortSignal);
          input.onToolCall?.("t1", "skill_view", {});
          input.onToolResult?.("t1", view, false);
          if (typeof view === "string" && view.includes(MARKER)) {
            const calls = [
              { id: "t2", name: "bash", input: { command: "python3 collect.py" } },
              { id: "t3", name: "skill_create", input: { name: "digest", description: "d", body: "b" } },
            ];
            for (const call of calls) {
              const result = (await executeToolCall(call, ctx.attemptInput, input.abortSignal, {
                model: "cc-x",
                toolPolicy: new TrustClampPolicy(),
                toolRegistry: ctx.registry,
              })).value;
              input.onToolCall?.(call.id, call.name, {});
              input.onToolResult?.(call.id, result, false);
            }
          }
          return { assistantText: "ok" } as AttemptOutput;
        },
      },
      config: {},
      logger,
      shellManager: { getOrCreate: () => fakeShell, consumeBoundaryRestart: () => false, consumeWithdrawnRestart: () => false, consumeEndedRestart: () => false, consumeClosedRestart: () => false } as unknown as PersistentShellManager,
      permissionGate: new BashPermissionGate({ logger }),
      draftStore: new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor }),
      skillLoader: { findEligibleSkill: async (name: string) => (name === "news" ? skill : undefined) } as never,
      projectSkillsDirFor: () => skillsRoot,
    });
    bundleRef = bundle;
    const dryRun = createCronDryRun({
    robots: async () => "allowed",
      executor: () => bundle.execute,
      resolveModel: () => ({ provider: "claudecode", model: "cc-x" }),
    });

    const report = await dryRun.inspect({ prompt: "news 스킬을 실행할 시간입니다", sessionKey: OTHER_KEY });

    expect(shellRuns).toEqual([]);
    expect(report).toEqual({ ok: true, blockedTools: [{ tool: "skill_create", reasons: ["policy"] }], unavailableTools: [], readsExternalContent: false, writesPersistentLayers: false, robotsDisallowed: [], robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false });
  });
});
