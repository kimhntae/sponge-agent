/**
 * 사전 점검이 거부를 문장이 아니라 `onToolDenied`(층·규칙)로 받아 판정한다 — run 20261025_cron-check-bash-gate §5 CB-41~49.
 *
 * 가짜 실행기는 실제 funnel 순서를 흉내 낸다: `onToolCall` → (거부면) `onToolDenied` → `onToolResult`.
 * claudecode 경로는 거부가 MCP 서버의 호출 id(`mcp-<도구>`)로 오고, 스트림 id(`toolu_…`)와 다르다(CB-42).
 */
import { describe, expect, it } from "vitest";
import { createCronDryRun } from "../../../src/app/cron/dry-run.js";
import type { AttemptExecutor } from "../../../src/contracts/execution.js";
import type { CronDryRunReport } from "../../../src/contracts/cron/dry-run.js";
import type { ToolDenial } from "../../../src/contracts/tools/registry.js";
import { PROBE_RESULT } from "../../../src/adapters/tools/probe-result.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const SESSION = "project:daily:cron:job-1";
const BASH_DENIED = "[DENIED by permission mode: This path cannot be opened.]";
const POLICY_DENIED = "[DENIED by tool policy: not here.]";

type Step =
  | { readonly kind: "call"; readonly id: string; readonly tool: string; readonly args: unknown }
  | {
      readonly kind: "deny";
      readonly call: { readonly id: string; readonly name: string; readonly input: unknown };
      readonly denial: ToolDenial;
    }
  | { readonly kind: "result"; readonly id: string; readonly result: unknown };

const call = (id: string, tool: string, args: unknown): Step => ({ kind: "call", id, tool, args });
const deny = (id: string, name: string, input: unknown, denial: ToolDenial): Step => ({
  kind: "deny",
  call: { id, name, input },
  denial,
});
const result = (id: string, value: unknown = PROBE_RESULT): Step => ({ kind: "result", id, result: value });

/** 같은 id 로 호출 → 거부 → 결과 (API 제공자 경로). */
function deniedCall(id: string, tool: string, args: unknown, denial: ToolDenial, sentence = BASH_DENIED): Step[] {
  return [call(id, tool, args), deny(id, tool, args, denial), result(id, sentence)];
}

function scripted(steps: readonly Step[]): AttemptExecutor {
  return async (input) => {
    for (const step of steps) {
      if (step.kind === "call") input.onToolCall?.(step.id, step.tool, step.args);
      else if (step.kind === "deny") input.onToolDenied?.(step.call, step.denial);
      else input.onToolResult?.(step.id, step.result as never, false);
    }
    return { assistantText: "done" } as never;
  };
}

async function inspect(steps: readonly Step[], logger?: InMemoryStructuredLogger): Promise<Extract<CronDryRunReport, { ok: true }>> {
  const report = await createCronDryRun({
    robots: async () => "allowed",
    executor: () => scripted(steps),
    resolveModel: () => ({ provider: "anthropic", model: "claude-sonnet-5" }),
    ...(logger ? { logger } : {}),
  }).inspect({ prompt: "매일 정리", sessionKey: SESSION });
  if (!report.ok) throw new Error(`expected ok report, got ${report.reason}`);
  return report;
}

const PROJECT_MD = { command: "echo hi >> /h/proj/PROJECT.md" };
const SKILL_WRITE = { command: "echo x > /h/proj/skills/news/SKILL.md" };
const MEMORY_WRITE = { command: "echo note >> /h/proj/memory.md" };

describe("createCronDryRun — 거부 콜백으로 판정 (CB-41~49)", () => {
  it("CB-41 read_file 결과 뒤 bash 가 write-instruction 으로 거부되면 bash 가 사유와 함께 막힘이고, 로그 blockedCount 와 맞는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const report = await inspect(
      [
        call("t1", "read_file", { path: "notes.md" }),
        result("t1", "내용"),
        ...deniedCall("t2", "bash", PROJECT_MD, { layer: "bash-permission", rule: "write-instruction" }),
      ],
      logger,
    );
    expect(report.blockedTools).toEqual([{ tool: "bash", reasons: ["instruction-write"] }]);
    const done = logger.snapshot().filter((e) => e.event === "cron.dry_run.done");
    expect(done).toHaveLength(1);
    expect(done[0]!.blockedCount).toBe(1);
    expect(done[0]!.blockedCount).toBe(report.blockedTools.length);
  });

  it("CB-42 id 불일치(claudecode): 스트림 toolu_1 호출과 mcp-bash 거부가 이름+입력으로 맞춰져 그 호출은 거부됨이다", async () => {
    const curl = { command: "curl https://x.example" };
    const report = await inspect([
      call("toolu_1", "bash", curl),
      deny("mcp-bash", "bash", curl, { layer: "bash-permission", rule: "outside" }),
      result("toolu_1", BASH_DENIED),
    ]);
    expect(report.blockedTools).toEqual([{ tool: "bash", reasons: ["outside-path"] }]);
  });

  it("CB-42b bash 병렬 2건(입력 다름) 중 둘째 입력으로만 거부가 오면 둘째만 거부됨이다 — 순서(FIFO)로 맞추지 않는다", async () => {
    const first = { command: "curl https://a.example" };
    const second = { command: "curl https://b.example" };
    const report = await inspect([
      call("toolu_1", "bash", first),
      call("toolu_2", "bash", second),
      deny("mcp-bash", "bash", second, { layer: "bash-permission", rule: "outside" }),
      result("toolu_1"),
      result("toolu_2", BASH_DENIED),
    ]);
    expect(report.blockedTools).toEqual([{ tool: "bash", reasons: ["outside-path"] }]);
  });

  it("CB-42c 거부가 그 호출의 onToolCall 보다 먼저 와도(claudecode 순서) 호출이 보이면 맞춰진다 — 입력 키 순서가 달라도", async () => {
    const report = await inspect([
      deny("mcp-bash", "bash", { timeout: 5, command: "curl https://x.example" }, { layer: "bash-permission", rule: "outside" }),
      call("toolu_1", "bash", { command: "curl https://x.example", timeout: 5 }),
      result("toolu_1", BASH_DENIED),
    ]);
    expect(report.blockedTools).toEqual([{ tool: "bash", reasons: ["outside-path"] }]);
  });

  it("PM-25 CB-43 예약 점검: 웹 읽기 + bash 로 PROJECT.md 쓰기는 막힘·instruction-write·영속 경로", async () => {
    const report = await inspect([
      call("t1", "web_fetch", { url: "https://news.example" }),
      result("t1", "page"),
      ...deniedCall("t2", "bash", PROJECT_MD, { layer: "bash-permission", rule: "write-instruction" }),
    ]);
    expect(report.blockedTools).toEqual([{ tool: "bash", reasons: ["instruction-write"] }]);
    expect(report.readsExternalContent).toBe(true);
    expect(report.writesPersistentLayers).toBe(true);
  });

  it("PM-25 CB-44 예약 점검: bash 로 skills/ 아래 쓰기는 막힘", async () => {
    const report = await inspect(deniedCall("t1", "bash", SKILL_WRITE, { layer: "bash-permission", rule: "write-instruction" }));
    expect(report.blockedTools).toEqual([{ tool: "bash", reasons: ["instruction-write"] }]);
    expect(report.writesPersistentLayers).toBe(true);
  });

  it("PM-25 CB-45 예약 점검: 집 안 일반 파일 bash 쓰기는 막힘 아님", async () => {
    const report = await inspect([call("t1", "bash", { command: "echo hi > /h/proj/out.txt" }), result("t1")]);
    expect(report.blockedTools).toEqual([]);
    expect(report.writesPersistentLayers).toBe(false);
  });

  it("PM-15 CB-46 예약 점검: bash·파일 도구로 memory.md 쓰기는 막힘·personal·영속 경로", async () => {
    const viaBash = await inspect(deniedCall("t1", "bash", MEMORY_WRITE, { layer: "bash-permission", rule: "write-personal" }));
    expect(viaBash.blockedTools).toEqual([{ tool: "bash", reasons: ["personal"] }]);
    expect(viaBash.writesPersistentLayers).toBe(true);

    const viaFileTool = await inspect(
      deniedCall("t1", "write_file", { path: "memory.md", content: "x" }, { layer: "personal-write" }, POLICY_DENIED),
    );
    expect(viaFileTool.blockedTools).toEqual([{ tool: "write_file", reasons: ["personal"] }]);
    expect(viaFileTool.writesPersistentLayers).toBe(true);
  });

  it("CB-47 config/ 쓰기 거부(write-carved-out)는 막힘이지만 영속 경로가 아니고 사유는 policy", async () => {
    const report = await inspect(
      deniedCall("t1", "bash", { command: "echo x > /h/.sponge/config/a.json" }, { layer: "bash-permission", rule: "write-carved-out" }),
    );
    expect(report.blockedTools).toEqual([{ tool: "bash", reasons: ["policy"] }]);
    expect(report.writesPersistentLayers).toBe(false);
  });

  it("CB-48 한 도구의 여러 거부는 사유 중복 없이 고정 순서, 도구는 이름순", async () => {
    const report = await inspect([
      ...deniedCall("t1", "write_file", { path: "a" }, { layer: "trust-clamp" }, POLICY_DENIED),
      ...deniedCall("t2", "bash", MEMORY_WRITE, { layer: "bash-permission", rule: "write-personal" }),
      ...deniedCall("t3", "bash", PROJECT_MD, { layer: "bash-permission", rule: "write-instruction" }),
      ...deniedCall("t4", "bash", SKILL_WRITE, { layer: "bash-permission", rule: "write-instruction" }),
      ...deniedCall("t6", "cron_create", { schedule: "x" }, { layer: "trust-clamp" }, POLICY_DENIED),
    ]);
    expect(report.blockedTools).toEqual([
      { tool: "bash", reasons: ["instruction-write", "personal"] },
      { tool: "cron_create", reasons: ["scheduled-tool"] },
      { tool: "write_file", reasons: ["scheduled-tool"] },
    ]);
  });

  it("CB-49 결과 문장이 [DENIED by … 로 시작해도 onToolDenied 가 오지 않은 호출은 막힘으로 세지 않는다", async () => {
    const report = await inspect([
      call("t1", "bash", { command: "curl https://x.example" }),
      result("t1", BASH_DENIED),
      call("t2", "web_fetch", { url: "https://x.example" }),
      result("t2", POLICY_DENIED),
    ]);
    expect(report.blockedTools).toEqual([]);
    // 판정 원천이 콜백이므로 두 호출은 "거부 안 됨"이다.
    expect(report.readsExternalContent).toBe(true);
  });
});

describe("createCronDryRun — 로그인한 창 사유 (T-2161)", () => {
  const ANON = { url: "https://a.example/" };
  const LOGGED_IN = { url: "https://a.example/", window: "logged-in" };
  const LOGGED_IN_DENIED: ToolDenial = { layer: "browser-access", rule: "scheduled-logged-in" };

  it("T-2161 로그인한 창만 거부되면 사유는 browser-logged-in 하나다", async () => {
    const report = await inspect(deniedCall("t1", "browser_open", LOGGED_IN, LOGGED_IN_DENIED, POLICY_DENIED));
    expect(report.blockedTools).toEqual([{ tool: "browser_open", reasons: ["browser-logged-in"] }]);
    expect(report.writesPersistentLayers).toBe(false);
  });

  it("T-2161 두 이유로 거부되면 둘 다, browser-site 가 먼저다", async () => {
    const report = await inspect([
      ...deniedCall("t1", "browser_open", LOGGED_IN, LOGGED_IN_DENIED, POLICY_DENIED),
      ...deniedCall("t2", "browser_open", ANON, { layer: "browser-access" }, POLICY_DENIED),
    ]);
    expect(report.blockedTools).toEqual([{ tool: "browser_open", reasons: ["browser-site", "browser-logged-in"] }]);
  });
});

describe("createCronDryRun — 호출 로그 (T-183 K8)", () => {
  it("K8 거부된 write_file 호출도 cron.dry_run.call 로 남고 영속 경로 판정은 그대로다", async () => {
    const logger = new InMemoryStructuredLogger();
    const report = await inspect(
      deniedCall("t1", "write_file", { path: "memory.md", content: "x" }, { layer: "personal-write" }, POLICY_DENIED),
      logger,
    );
    const calls = logger.snapshot().filter((e) => e.event === "cron.dry_run.call");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ level: "info", tool: "write_file" });
    expect("command" in calls[0]!).toBe(false);
    expect(report.writesPersistentLayers).toBe(true);
  });
});
