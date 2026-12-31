import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { ManagedNamesPolicy } from "../../src/app/security/policies/managed-names-policy.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSessionAwareExecutor } from "../../src/app/bootstrap/session-executor.js";
import { GlobToolPolicy } from "../../src/app/security/tool-capability-tables.js";
import { ElevatedExecPolicy } from "../../src/app/security/policies/elevated-exec-policy.js";
import { PathBoundaryPolicy } from "../../src/app/security/policies/path-boundary-policy.js";
import { DeleteGuardPolicy } from "../../src/app/security/policies/delete-guard-policy.js";
import { LayeredToolPolicyEngine } from "../../src/app/security/tool-policy-engine.js";
import { InjectionWritePolicy } from "../../src/app/security/injection-write-policy.js";
import { PathGrantStore } from "../../src/app/security/path-grant-store.js";
import { PersistentShellManager } from "../../src/adapters/tools/bash/persistent-shell-manager.js";
import { BashPermissionGate } from "../../src/adapters/tools/bash/permission-gate.js";
import { executeToolCall } from "../../src/adapters/providers/_common/tool-executor.js";
import { parseSandboxConfig, SANDBOX_DENY_READ_KEPT_WARNING } from "../../src/contracts/config/sandbox-config.js";
import type { ApprovalAnswer, ApprovalPort, ApprovalRequest } from "../../src/contracts/security/approval.js";
import type { ProjectManifest } from "../../src/contracts/projects/manifest.js";
import { InMemoryStructuredLogger } from "../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey } from "../../src/core/routing/session-key.js";
import { requiredExecutorDeps } from "../helpers/session-executor-deps.js";
import { createApprovalRouter } from "../../src/app/security/approval-router.js";

/**
 * 폐지된 격리 해제 설정의 **조립 전체** 회귀 방어 (2026-09-26 kernelless-exec-retire).
 *
 * 예전 `sandbox.enabled:false`는 가이드("커널만 끔")와 달리 경로 경계 전체를 꺼서, 파일 도구가
 * 봉인 구역을 리터럴 경로로도 읽고 쓸 수 있었다(명세 PM-06 위반). 여기서는 구 설정 원문을 설정
 * 파서에 그대로 넣고, 그 결과로 세션을 조립해 실제 도구 호출까지 간다 — 파서·조립·정책 중 한 곳만
 * 옛 의미를 되살려도 여기서 걸린다.
 */

const SESSION = "project:daily:cli:main";
const OLD_CONFIG = { enabled: false, onUnavailable: "warn", denyRead: [] };
const UNAVAILABLE = { kind: "unavailable" as const, reason: "e2e — 커널 없음" };
const AVAILABLE = { kind: "available" as const, backend: "macos-seatbelt" as const };

let dataDir: string;
let homeDir: string;
let projectRoot: string;
let outsideDir: string;
let shellManager: PersistentShellManager;

beforeEach(() => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "sponge-e2e-retired-")));
  homeDir = path.join(root, "home");
  dataDir = path.join(homeDir, ".sponge");
  projectRoot = path.join(dataDir, "projects", "daily");
  outsideDir = path.join(homeDir, "outside");
  for (const dir of [projectRoot, path.join(dataDir, "projects", "other"), outsideDir, path.join(homeDir, ".ssh")]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(path.join(homeDir, ".ssh", "id_rsa"), "SECRET");
  writeFileSync(path.join(dataDir, "projects", "other", "memory.md"), "OTHER");
  writeFileSync(path.join(dataDir, "sessions.json"), "{}");
  writeFileSync(path.join(outsideDir, "note.md"), "OUT");
});

afterEach(async () => {
  await shellManager?.disposeAll();
  rmSync(path.dirname(homeDir), { recursive: true, force: true });
});

function manifest(name: string): ProjectManifest {
  return {
    name,
    createdAt: "2026-01-01",
    templateVersion: 1,
    agent: {} as ProjectManifest["agent"],
  };
}

function makeToolPolicy() {
  return new LayeredToolPolicyEngine({
    globalLayer: new GlobToolPolicy([]),
    elevatedExecPolicy: new ElevatedExecPolicy(),
    injectionWritePolicy: new InjectionWritePolicy(),
    pathBoundaryPolicy: new PathBoundaryPolicy(),
    deleteGuardPolicy: new DeleteGuardPolicy(undefined, "/home/test"),
    managedNamesPolicy: new ManagedNamesPolicy(() => []),
  });
}

/** 승인 창을 흉내 낸다 — 몇 번 떴는지 세고 정해진 답을 준다. */
function fakeApprovalPort(answer: ApprovalAnswer) {
  const requests: ApprovalRequest[] = [];
  const port: ApprovalPort = {
    request: async (request) => {
      requests.push(request);
      return answer;
    },
  };
  return { port, requests };
}

async function boot(opts: {
  availability: typeof UNAVAILABLE | typeof AVAILABLE;
  answer?: ApprovalAnswer;
  withSurface?: boolean;
}) {
  const logger = new InMemoryStructuredLogger();
  const parsed = parseSandboxConfig(OLD_CONFIG);
  const approval = fakeApprovalPort(opts.answer ?? "deny");
  shellManager = new PersistentShellManager({ workingDir: projectRoot, logger });
  const projectDir = (name: string) => path.join(dataDir, "projects", name);
  const manifests = {
    loadManifest: (name: string) => ({ ok: true as const, value: manifest(name) }),
    updateManifest: (name: string, mutate: (m: ProjectManifest) => ProjectManifest) => ({
      ok: true as const,
      manifest: mutate(manifest(name)),
    }),
  };
  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps(),
    locale: "ko",
    claimedByChannel: () => false,
    channelConversationLabel: () => "Telegram",
    channelDrawsTables: () => false,
    ownerCommands: [],
    defaultWorkspaceRoot: projectRoot,
    workspaceRootFor: () => projectDir("daily"),
    router: { execute: () => ({ assistantText: "ok" }) },
    config: {},
    logger,
    shellManager,
    permissionGate: new BashPermissionGate({ logger, homeDir }),
    // No surface = a router with no surfaces, what production does on a channel without an approval window (PM-11).
    approval: {
      port: opts.withSurface === false ? createApprovalRouter({ surfaces: [] }) : approval.port,
      grants: new PathGrantStore({ notApplied: () => [], manifests, logger }),
    },
    sandbox: {
      availability: opts.availability,
      config: parsed.config,
      projects: {
        projectDir,
        loadManifest: manifests.loadManifest as never,
      },
      homeDir,
      spongeDataDir: dataDir,
      gatewayPort: 39217, // 이 e2e는 네트워크 축을 다루지 않는다 — 임의의 자리표시 포트
      mcpPort: 39218,
      guideDir: null,
      bundledSkillsDir: null,
      developerCacheFile: null,
      tempCodeCacheNames: [],
    },
  });
  bundle.attachSession(normalizeStoreSessionKey(SESSION), { ownerVerified: true, cwd: projectRoot });
  await bundle.execute({
    runId: "run-1",
    sessionId: "sess-1",
    attempt: 1,
    provider: "anthropic",
    model: "claude-x",
    history: [], turn: "hi",
    sessionKey: normalizeStoreSessionKey(SESSION),
    channelType: "cli",
    abortSignal: new AbortController().signal,
  });
  const ctx = bundle.getSessionToolContext(SESSION, new AbortController().signal);
  if (ctx.degraded) throw new Error("세션 레지스트리가 만들어지지 않았다");
  const toolPolicy = makeToolPolicy();
  const call = (name: string, input: unknown) =>
    executeToolCall({ id: `t-${name}`, name, input }, ctx.attemptInput, ctx.attemptInput.abortSignal, {
      model: "e2e",
      toolPolicy,
      toolRegistry: ctx.registry,
    }).then((o) => o.value);
  return { ctx, call, approval, parsed };
}

const isDenied = (r: unknown) => typeof r === "string" && r.startsWith("[DENIED");

describe("구 격리 해제 설정(enabled:false · onUnavailable:\"warn\")은 아무것도 끄지 않는다", () => {
  it("전제: 구 설정은 스키마 위반 경고를 내고(T-559 — 은퇴 키가 스키마에서 빠졌다) 설정은 기본값과 같다", () => {
    const parsed = parseSandboxConfig(OLD_CONFIG);
    expect(parsed.warnings.length).toBeGreaterThan(0);
    expect(parsed.warnings.at(-1)).toBe(SANDBOX_DENY_READ_KEPT_WARNING);
    expect(parsed.config).toEqual({ denyRead: [] });
  });

  it("PM-06 W1 봉인 구역 리터럴 경로는 파일 도구로 읽고 쓸 수 없고 승인 창도 뜨지 않는다", async () => {
    const { call, approval } = await boot({ availability: UNAVAILABLE, answer: "persistent" });
    const sealed = [
      path.join(homeDir, ".ssh", "id_rsa"),
      path.join(dataDir, "projects", "other", "memory.md"),
      path.join(dataDir, "sessions.json"),
    ];
    for (const target of sealed) {
      const read = await call("read_file", { path: target });
      expect(isDenied(read), `${target}: ${String(read)}`).toBe(true);
      expect(JSON.stringify(read)).not.toContain("SECRET");
    }
    const write = await call("write_file", { path: path.join(homeDir, ".ssh", "planted"), content: "x" });
    expect(isDenied(write), String(write)).toBe(true);
    expect(existsSync(path.join(homeDir, ".ssh", "planted"))).toBe(false);
    expect(approval.requests).toHaveLength(0);
  });

  it("PM-05 W2 봉인도 집도 아닌 밖 경로 쓰기는 승인 창을 거치고, 거절하면 파일이 생기지 않는다", async () => {
    const { call, approval } = await boot({ availability: UNAVAILABLE, answer: "deny" });
    const target = path.join(outsideDir, "planted.md");
    const result = await call("write_file", { path: target, content: "x" });
    expect(approval.requests).toHaveLength(1);
    expect(isDenied(result), String(result)).toBe(true);
    expect(existsSync(target)).toBe(false);
  });

  it("PM-02 W3 집 안은 묻지 않고 허용된다", async () => {
    const { call, approval } = await boot({ availability: UNAVAILABLE });
    // 2026-10-11: 대상을 작업 폴더 안으로 옮겼다 — PM-02의 "전부 성공"은 작업 폴더 안의 일이고, 집 바로 아래의
    // 새 파일은 WM-03이 거부한다(아래 테스트).
    const result = await call("write_file", { path: "work/home-probe.md", content: "hello" });
    expect(isDenied(result), String(result)).toBe(false);
    expect(existsSync(path.join(projectRoot, "work", "home-probe.md"))).toBe(true);
    expect(approval.requests).toHaveLength(0);
  });

  it("WM-03 집 바로 아래의 새 파일은 승인 요청 없이 거부되고, 폴더 안에는 만들어진다", async () => {
    const { call, approval } = await boot({ availability: UNAVAILABLE });
    const denied = await call("write_file", { path: "stray.md", content: "x" });
    expect(isDenied(denied), String(denied)).toBe(true);
    expect(String(denied)).toContain("STRUCTURE.md");
    expect(existsSync(path.join(projectRoot, "stray.md"))).toBe(false);
    const allowed = await call("write_file", { path: "notes/stray.md", content: "x" });
    expect(isDenied(allowed), String(allowed)).toBe(false);
    expect(approval.requests).toHaveLength(0);
  });

  it("PM-11 W3b 승인 표면이 없으면 밖 경로 쓰기는 거부된다", async () => {
    const { call } = await boot({ availability: UNAVAILABLE, withSurface: false });
    const target = path.join(outsideDir, "planted.md");
    const result = await call("write_file", { path: target, content: "x" });
    expect(isDenied(result), String(result)).toBe(true);
    expect(existsSync(target)).toBe(false);
  });

  it("PM-04 W4 커널이 없으면 구 설정과 무관하게 bash가 노출되지 않는다", async () => {
    const { ctx } = await boot({ availability: UNAVAILABLE });
    const names = (await ctx.registry.listTools()).map((t) => t.name);
    expect(names).toContain("read_file");
    expect(names).not.toContain("bash");
  });

  it.runIf(process.platform === "darwin")(
    "PM-06 W6 커널이 있으면 bash는 커널로 감싸지고 봉인 리터럴 경로는 묻지 않고 커널이 거부한다",
    async () => {
      const { ctx, call, approval } = await boot({ availability: AVAILABLE, answer: "persistent" });
      expect(ctx.attemptInput.kernel).toBeDefined();
      const names = (await ctx.registry.listTools()).map((t) => t.name);
      expect(names).toContain("bash");
      const result = await call("bash", { command: `cat ${path.join(homeDir, ".ssh", "id_rsa")}` });
      // T-1109: the gate leaves sealed paths to the kernel on a real run; the kernel refuses and a notice line follows.
      expect(String(result)).toContain("the sandbox refused this command");
      expect(JSON.stringify(result)).not.toContain("SECRET");
      expect(approval.requests).toHaveLength(0);
    },
    30_000,
  );
});
