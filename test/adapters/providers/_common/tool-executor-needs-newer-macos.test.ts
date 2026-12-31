/**
 * T-2441 — `/.nofollow` 가 없는 macOS(15.1 이하)에서는 경로를 선언한 도구 호출이 이유를 말하고 끝난다. 승인 창보다 먼저다(PM-07).
 *
 * 그런 기계가 없어 "없음"은 `/.nofollow/` 를 묻는 `access` 만 거절해 만든다. 깔때기와 도구가 각각 물을 수 있어 한 번이 아니라 계속 거절한다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeToolCall } from "../../../../src/adapters/providers/_common/tool-executor.js";
import { assembleToolPolicy } from "../../../../src/app/bootstrap/security.js";
import { resolvePathBoundary } from "../../../../src/app/security/sandbox-resolver.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../../../src/contracts/config/sandbox-config.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import type { ProjectManifest } from "../../../../src/contracts/projects/manifest.js";
import type { RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import type { PolicyDecision, ToolPolicy } from "../../../../src/contracts/security/tool-policy.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { createWriteFileTool } from "../../../../src/adapters/tools/fs/write-file-tool.js";
import { listKnownTools } from "../../../helpers/listed-tools.js";
import { cleanupDir, makeTempDirOutsideTmp } from "../../../helpers/temp-dir.js";

const onMac = it.runIf(process.platform === "darwin");
const EVENT = "tool.link_free.unavailable";
const NEEDS = MODEL_COPY.results.fsErrors.needsNewerMacos.replaceAll("{{tool:bash}}", "bash");
const ALLOW: PolicyDecision = { verdict: "allow" };

let tmp: string;
let project: string;
let outside: string;

beforeEach(() => {
  tmp = fs.realpathSync.native(makeTempDirOutsideTmp("sponge-newer-macos-"));
  project = path.join(tmp, "home/u/.sponge/projects/daily");
  outside = path.join(tmp, "outside");
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(outside);
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanupDir(tmp);
});

function lookupFails(code = "ENOENT"): void {
  const real = fs.promises.access.bind(fs.promises);
  vi.spyOn(fs.promises, "access").mockImplementation(async (target, mode) => {
    if (String(target).startsWith("/.nofollow/")) throw Object.assign(new Error(`${code}: lookup`), { code });
    return real(target, mode);
  });
}

type Setup = { readonly decision?: PolicyDecision; readonly policy?: ToolPolicy; readonly surface?: boolean; readonly listTools?: ToolRegistry["listTools"]; readonly attempt?: Partial<AttemptInput> };

async function run(name: string, input: unknown, { decision = ALLOW, policy, surface = true, listTools = listKnownTools, attempt = {} }: Setup = {}) {
  const trace: string[] = [];
  const logger = new InMemoryStructuredLogger();
  const observed = { call: vi.fn(), result: vi.fn(), denied: vi.fn() };
  const requestPathApproval: RequestPathApproval = async () => {
    trace.push("approval");
    return { granted: true, scope: "once" };
  };
  const fixed: ToolPolicy = {
    check: () => (decision.verdict === "allow" ? "allow" : "deny"),
    decide: () => {
      trace.push("policy");
      return decision;
    },
  };
  const outcome = await executeToolCall(
    { id: "t", name, input },
    {
      runId: "run-1",
      sessionId: "S1",
      attempt: 1,
      provider: "anthropic",
      model: "m",
      history: [],
      turn: "",
      sessionKey: normalizeStoreSessionKey("project:daily:cli"),
      abortSignal: new AbortController().signal,
      workingDir: project,
      isOwner: true,
      sessionTrust: { reach: "owner-only", trust: "live-owner" },
      ...(surface ? { requestPathApproval } : {}),
      onToolCall: observed.call,
      onToolResult: observed.result,
      onToolDenied: observed.denied,
      ...attempt,
    },
    new AbortController().signal,
    {
      model: "m",
      toolPolicy: policy ?? fixed,
      logger,
      hookRegistry: { emit: async (event: string) => void trace.push(`hook:${event}`) },
      toolRegistry: {
        listTools,
        executeTool: async () => {
          trace.push("execute");
          return "ran";
        },
      },
    },
  );
  const entries = logger.snapshot();
  return { ...outcome, trace, observed, entries, unavailable: entries.filter((entry) => entry.event === EVENT) };
}

const askFor = (target: string): PolicyDecision => ({ verdict: "ask", paths: [{ path: target, mode: "write", content: "x" }] });

describe("/.nofollow 가 없는 macOS 의 경로 도구 (T-2441)", () => {
  onMac("PM-07 NM-1 NM-2 승인 창을 띄우지 않고, 필요한 버전과 그 사이 쓸 것을 말하며 실패한다", async () => {
    lookupFails();
    const target = path.join(outside, "secret-name.txt");
    const result = await run("write_file", { path: target, content: "x" }, { decision: askFor(target) });

    expect(result.trace).toEqual(["policy"]);
    expect(result.isError).toBe(true);
    expect(result.text).toBe(`[Tool execution error: ${NEEDS}]`);
    for (const said of ["macOS 15.2", "nothing was read or changed", "bash"]) expect(result.text).toContain(said);
    expect(result.text).not.toMatch(/\{\{|\/\.vol|\/\.nofollow/);
    expect(fs.existsSync(target)).toBe(false);

    expect([result.observed.call, result.observed.result, result.observed.denied].map((fn) => fn.mock.calls.length)).toEqual([1, 1, 0]);
    expect(result.unavailable).toHaveLength(1);
    expect(JSON.stringify(result.unavailable)).toContain("write_file");
    expect(JSON.stringify(result.entries)).not.toContain("secret-name");
  });

  onMac.each<[string, unknown]>([
    ["read_file", { path: "a.txt" }],
    ["write_file", { path: "a.txt", content: "x" }],
    ["edit_file", { path: "a.txt", old_string: "a", new_string: "b" }],
    ["delete_file", { path: "a.txt" }],
    ["glob", { pattern: "*.txt" }],
    ["grep", { pattern: "a" }],
    ["move_file", { from: "a.txt", to: "b.txt" }],
    ["received_file", { id: "f-1", copy_to: "a.txt" }],
  ])("PM-07 NM-3 NM-5 정책이 허용한 %s 도 같은 이유로 실패한다", async (name, input) => {
    lookupFails();
    const result = await run(name, input);
    expect([result.trace, result.isError, result.text]).toEqual([["policy"], true, `[Tool execution error: ${NEEDS}]`]);
  });

  onMac("PM-07 NM-3 승인을 물을 곳이 없는 호출도 승인이 아니라 macOS 를 이유로 말한다", async () => {
    lookupFails();
    const target = path.join(outside, "a.txt");
    const result = await run("write_file", { path: target, content: "x" }, { decision: askFor(target), surface: false });
    expect([result.trace, result.text]).toEqual([["policy"], `[Tool execution error: ${NEEDS}]`]);
  });

  onMac.each<[string, () => [string, unknown]]>([
    ["NM-4 bash 로 집 밖 읽기", () => ["bash", { command: `cat ${path.join(outside, "a.txt")}` }]],
    ["NM-4 bash", () => ["bash", { command: "echo hi" }]],
    ["NM-5 copy_to 없는 received_file", () => ["received_file", { id: "f-1" }]],
  ])("%s 는 그대로 돈다", async (_name, call) => {
    lookupFails();
    const result = await run(...call());
    expect(result.trace.filter((step) => step === "execute")).toHaveLength(1);
    expect([result.text, result.unavailable]).toEqual(["ran", []]);
  });

  onMac.each<[string, object]>([
    ["read_file", {}],
    ["write_file", { content: "x" }],
  ])("PM-06 NM-6 봉인 구역의 %s 는 지금처럼 봉인을 이유로 거부된다", async (name, rest) => {
    const userHome = path.join(tmp, "home/u");
    const data = path.join(userHome, ".sponge");
    const { spec, grants } = resolvePathBoundary({
      config: DEFAULT_SANDBOX_CONFIG,
      homeDir: userHome,
      spongeDataDir: data,
      trust: "live-owner",
      gatewayPort: null,
      mcpPort: null,
      guideDir: null,
      bundledSkillsDir: null,
      bypassOn: false,
      sessionKey: "project:daily:cli",
      projects: {
        projectDir: (project) => path.join(data, "projects", project),
        loadManifest: (project) => ({
          ok: true,
          value: { name: project, createdAt: "2026-01-01", templateVersion: 1, agent: {} as ProjectManifest["agent"] },
        }),
      },
    });
    const sealed = () =>
      run(name, { path: path.join(data, "config/x.json"), ...rest }, {
        policy: assembleToolPolicy({ rules: [], userHome, heldNames: () => [], logger: new InMemoryStructuredLogger() }),
        attempt: { sandbox: spec, pathGrants: grants },
      });
    const before = await sealed();
    lookupFails();
    const after = await sealed();
    expect(before.text).toContain("DENIED by tool policy");
    expect([after.text, after.isError, after.trace, after.unavailable]).toEqual([before.text, before.isError, [], []]);
  });

  onMac("NM-8 확인이 다른 이유로 실패하면 그 이유를 말한다", async () => {
    lookupFails("EACCES");
    const target = path.join(outside, "a.txt");
    const result = await run("write_file", { path: target, content: "x" }, { decision: askFor(target) });
    expect([result.trace, result.isError]).toEqual([["policy"], true]);
    expect(result.text).toContain("EACCES");
    expect(result.text).not.toContain("15.2");
  });

  onMac("NM-9 입력이 틀린 호출은 입력 오류가 먼저다", async () => {
    lookupFails();
    const result = await run("write_file", { path: "a.txt" }, { listTools: async () => [createWriteFileTool(project).definition] });
    expect([result.trace, result.isError, result.unavailable]).toEqual([[], true, []]);
    expect(result.text).toContain("content");
    expect(result.text).not.toContain("15.2");
  });
});

it("PM-07 NM-7 링크 없이 열 수 있는 기계에서는 승인한 호출이 그대로 돈다", async () => {
  const target = path.join(outside, "a.txt");
  const result = await run("write_file", { path: target, content: "x" }, { decision: askFor(target) });
  expect(result.trace).toEqual(["policy", "approval", "hook:on_tool_call", "execute", "hook:on_tool_result"]);
  expect([result.text, result.unavailable]).toEqual(["ran", []]);
});
