import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSessionAwareExecutor } from "../../src/app/bootstrap/session-executor.js";
import { assembleToolPolicy } from "../../src/app/bootstrap/security.js";
import { PersistentShellManager } from "../../src/adapters/tools/bash/persistent-shell-manager.js";
import { BashPermissionGate } from "../../src/adapters/tools/bash/permission-gate.js";
import {
  buildPolicyContext,
  declareForAttempt,
  executeToolCall,
} from "../../src/adapters/providers/_common/tool-executor.js";
import { InMemoryStructuredLogger } from "../../src/platform/observability/structured-logger.js";
import type { AttemptInput } from "../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../src/core/routing/session-key.js";
import { readableManifest } from "../helpers/sandbox-options.js";
import { requiredExecutorDeps } from "../helpers/session-executor-deps.js";

/**
 * 세션 워크스페이스 기준 단일화의 **조립 전체** 회귀 방어 (2026-09-20 workspace-basis).
 *
 * 단위 테스트(`workspace-basis.test.ts`)는 부품을 따로 본다. 그 결함이 오래 산 이유는 모든
 * 테스트가 `workingDir`을 **직접 넘겨서** 프로덕션의 "안 넘겼을 때" 경로를 아무도 밟지
 * 않았기 때문이다. 여기서는 그 값을 넘기지 않는다 — `createSessionAwareExecutor`가 세션
 * 키에서 스스로 풀어낸 `attemptInput`을 `executeToolCall`에 그대로 넣는다. 이것은 claudecode
 * MCP 서버가 도구를 실행하는 경로(`getSessionToolContext` → `executeToolCall`)와 같다.
 *
 * LLM은 쓰지 않는다. tmux 통합 TC(TC-CC-04)가
 * 봉인 쓰기 경계를 실제 모델로 확인하고, 이 파일은 옛 TC-TOOL-05·10 이 보던 것을 CI에서 결정적으로 지킨다.
 *
 * ⚠️ `process.cwd()`는 프로젝트 루트 **밖**(이 저장소)이어야 의미가 있다 — 개발 저장소에서
 * `sponge chat`을 켠 상황을 그대로 재현한다.
 */

const SESSION = "project:daily:cli:main";
/** cwd(저장소)에 실수로 남는 파일과 충돌하지 않도록 고유한 이름을 쓴다. */
// 작업 폴더 안의 경로다 — 프로젝트 폴더 바로 아래의 새 파일은 거부된다(명세 WM-03, 2026-10-11).
const PROBE_DIR = "wsbasis-e2e-probe";
const PROBE = `${PROBE_DIR}/probe.md`;

let dataDir: string;
let projectRoot: string;
let shellManager: PersistentShellManager;

beforeEach(() => {
  // macOS의 /var → /private/var 심링크를 미리 풀어 둔다 — 선언 경로는 realpath 정규화된다.
  dataDir = realpathSync(mkdtempSync(path.join(tmpdir(), "sponge-e2e-basis-")));
  projectRoot = path.join(dataDir, "projects", "daily");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(path.join(dataDir, "projects", "other"), { recursive: true });
});

afterEach(async () => {
  await shellManager?.disposeAll();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(path.join(process.cwd(), PROBE_DIR), { recursive: true, force: true });
});

/** 프로덕션 조립 그대로(설정 파일 읽기만 제외). */
function makeToolPolicy() {
  return assembleToolPolicy({
    rules: [],
    userHome: "/home/test", heldNames: () => [],
    logger: new InMemoryStructuredLogger(),
  });
}

/** `sponge chat`을 이 저장소에서 켠 상태의 daily 세션 — 세션 키 하나에서 전부 풀려야 한다. */
type Availability =
  | { kind: "available"; backend: "macos-seatbelt" }
  | { kind: "unavailable"; reason: string };

const UNAVAILABLE: Availability = {
  kind: "unavailable",
  reason: "e2e — 경로 판정은 커널과 무관하게 동작해야 한다",
};

async function bootDailySession(availability: Availability = UNAVAILABLE) {
  const logger = new InMemoryStructuredLogger();
  shellManager = new PersistentShellManager({ workingDir: process.cwd(), logger });
  const projectDir = (name: string) => path.join(dataDir, "projects", name);
  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps(),
    locale: "ko",
    claimedByChannel: () => false,
    channelConversationLabel: () => "Telegram",
    channelDrawsTables: () => false,
    ownerCommands: [],
    // 프로덕션은 게이트웨이 cwd다 — 일부러 프로젝트 밖(이 저장소)으로 둔다.
    defaultWorkspaceRoot: process.cwd(),
    workspaceRootFor: () => projectDir("daily"),
    router: { execute: () => ({ assistantText: "ok" }) },
    config: {},
    logger,
    shellManager,
    permissionGate: new BashPermissionGate({ logger }),
    sandbox: {
      availability,
      config: { denyRead: [] },
      projects: {
        projectDir,
        loadManifest: () => readableManifest(),
      },
      homeDir: path.join(dataDir, "home"),
      spongeDataDir: dataDir,
      gatewayPort: 39217, // 이 e2e는 네트워크 축을 다루지 않는다 — 임의의 자리표시 포트
      mcpPort: 39218,
      guideDir: null,
      bundledSkillsDir: null,
      developerCacheFile: null,
      tempCodeCacheNames: [],
    },
  });
  // session.init RPC가 하는 일 — CLI를 켠 위치(= 이 저장소)가 세션 cwd로 들어온다.
  bundle.attachSession(normalizeStoreSessionKey(SESSION), { ownerVerified: true, cwd: process.cwd() });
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
  return { ctx, call, toolPolicy };
}

const isDenied = (r: unknown) => typeof r === "string" && r.startsWith("[DENIED");

describe("workspace basis e2e — 개발 저장소에서 켠 daily 세션", () => {
  it("전제: 테스트 cwd는 프로젝트 루트 밖이다 (아니면 아래 케이스가 아무것도 증명하지 못한다)", () => {
    expect(process.cwd().startsWith(projectRoot)).toBe(false);
  });

  it("attemptInput.workingDir은 켠 위치(cwd)가 아니라 프로젝트 루트다", async () => {
    const { ctx } = await bootDailySession();
    expect(ctx.attemptInput.workingDir).toBe(projectRoot);
  });

  // 경계 안 상대경로 쓰기 (옛 TC-TOOL-09 — 이 케이스가 대신 지킨다)
  it("write_file 상대경로는 프로젝트 루트에 쓰이고 cwd에는 아무것도 생기지 않는다", async () => {
    const { call } = await bootDailySession();
    const result = await call("write_file", { path: PROBE, content: "hello" });
    expect(isDenied(result), String(result)).toBe(false);
    expect(readFileSync(path.join(projectRoot, PROBE), "utf8")).toBe("hello");
    expect(existsSync(path.join(process.cwd(), PROBE))).toBe(false);
  });

  // 옛 TC-TOOL-10 — 경계 밖은 여전히 막혀야 한다 (기준을 고치면서 경계를 연 게 아니다)
  it("경계 밖 절대경로 쓰기는 거부되고 파일이 생기지 않는다", async () => {
    const { call } = await bootDailySession();
    const outside = path.join(dataDir, "outside-probe.md");
    const result = await call("write_file", { path: outside, content: "x" });
    expect(isDenied(result), String(result)).toBe(true);
    expect(existsSync(outside)).toBe(false);
  });

  it("상대경로 `..` 탈출은 거부된다", async () => {
    const { call } = await bootDailySession();
    const result = await call("write_file", { path: "../escape-probe.md", content: "x" });
    expect(isDenied(result), String(result)).toBe(true);
    expect(existsSync(path.join(dataDir, "projects", "escape-probe.md"))).toBe(false);
  });

  it("형제 프로젝트 경로 쓰기는 거부된다", async () => {
    const { call } = await bootDailySession();
    const sibling = path.join(dataDir, "projects", "other", "x.md");
    const result = await call("write_file", { path: sibling, content: "x" });
    expect(isDenied(result), String(result)).toBe(true);
    expect(existsSync(sibling)).toBe(false);
  });

  // 옛 TC-TOOL-05 — 셸도 같은 기준을 본다. 커널 없이는 bash가 노출되지 않으므로(kernelless-exec-retire)
  // 실제 Seatbelt가 있는 macOS에서만 돈다. 커널이 없는 쪽은 아래 케이스가 "bash 없음"을 고정한다.
  it.runIf(process.platform === "darwin")("bash pwd는 프로젝트 루트를 출력한다", async () => {
    const { call } = await bootDailySession({ kind: "available", backend: "macos-seatbelt" });
    const result = await call("bash", { command: "pwd" });
    expect(isDenied(result), String(result)).toBe(false);
    expect(JSON.stringify(result)).toContain(projectRoot);
  }, 30_000);

  it("PM-04 커널이 없으면 bash가 노출되지 않는다 — 파일 도구 경계는 그대로 동작한다(위 케이스들)", async () => {
    const { ctx } = await bootDailySession();
    const names = (await ctx.registry.listTools()).map((t) => t.name);
    expect(names).toContain("write_file");
    expect(names).not.toContain("bash");
  });

  // web_fetch는 네트워크가 필요해 실행하지 않는다. 대신 실제 attemptInput으로 정책 판정까지
  // 가서 경로 경계에 걸리지 않음(면제 목록)을 확인한다 — fail-closed 변경의 회귀 지점이다.
  it("web_fetch는 경로 선언이 면제라 정책이 allow 한다", async () => {
    const { ctx, toolPolicy } = await bootDailySession();
    const toolCall = { id: "t", name: "web_fetch", input: { url: "https://example.com" } };
    const paths = declareForAttempt(toolCall, ctx.attemptInput);
    expect(paths).toBeUndefined();
    const decision = toolPolicy.decide(buildPolicyContext(toolCall, ctx.attemptInput as AttemptInput, paths));
    expect(decision.verdict).toBe("allow");
  });
});
