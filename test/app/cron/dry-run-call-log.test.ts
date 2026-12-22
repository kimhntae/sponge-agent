/**
 * 사전 점검이 모델의 도구 호출마다 `cron.dry_run.call` 을 남긴다 — run 20261026_cron-check-skipped-write §5 K5~K10.
 * "모델이 쓰기를 부르지 않았다" 와 "불렀는데 점검이 놓쳤다" 를 로그로 가르기 위해서다.
 */
import { describe, expect, it } from "vitest";
import { createCronDryRun } from "../../../src/app/cron/dry-run.js";
import type { AttemptExecutor } from "../../../src/contracts/execution.js";
import { PROBE_RESULT } from "../../../src/adapters/tools/probe-result.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const SESSION = "project:daily:cron:job-1";

function calling(calls: ReadonlyArray<{ tool: string; args: unknown }>): AttemptExecutor {
  return async (input) => {
    calls.forEach(({ tool, args }, i) => {
      input.onToolCall?.(`t-${i}`, tool, args);
      input.onToolResult?.(`t-${i}`, PROBE_RESULT, false);
    });
    return { assistantText: "done" } as never;
  };
}

async function run(calls: ReadonlyArray<{ tool: string; args: unknown }>, logger?: InMemoryStructuredLogger) {
  return createCronDryRun({
    robots: async () => "allowed",
    executor: () => calling(calls),
    resolveModel: () => ({ provider: "anthropic", model: "claude-sonnet-5" }),
    ...(logger ? { logger } : {}),
  }).inspect({ prompt: "매일 정리", sessionKey: SESSION });
}

function callLogs(logger: InMemoryStructuredLogger) {
  return logger.snapshot().filter((e) => e.event === "cron.dry_run.call");
}

describe("createCronDryRun — 호출 로그 cron.dry_run.call (T-183)", () => {
  it("K5 bash 호출은 tool 과 명령 원문을 info 로 남긴다", async () => {
    const logger = new InMemoryStructuredLogger();
    await run([{ tool: "bash", args: { command: "ls -la /tmp" } }], logger);
    const logs = callLogs(logger);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ level: "info", tool: "bash", command: "ls -la /tmp" });
  });

  it("K6 bash 가 아닌 도구는 command 키도 다른 입력 키도 없다", async () => {
    const logger = new InMemoryStructuredLogger();
    await run([{ tool: "read_file", args: { path: "a.md" } }], logger);
    const logs = callLogs(logger);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ level: "info", tool: "read_file" });
    expect("command" in logs[0]!).toBe(false);
    expect("path" in logs[0]!).toBe(false);
  });

  it("K7 명령 없는 bash 입력은 command 키가 없다", async () => {
    const logger = new InMemoryStructuredLogger();
    await run([{ tool: "bash", args: {} }], logger);
    const logs = callLogs(logger);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ tool: "bash" });
    expect("command" in logs[0]!).toBe(false);
  });

  it("K9 호출 3건은 순서대로 3줄, 완료 로그는 1건이고 필드는 그대로다", async () => {
    const logger = new InMemoryStructuredLogger();
    const report = await run(
      [
        { tool: "bash", args: { command: "echo hi" } },
        { tool: "read_file", args: { path: "a.md" } },
        { tool: "write_file", args: { path: "notes.md", content: "x" } },
      ],
      logger,
    );
    expect(callLogs(logger).map((e) => e.tool)).toEqual(["bash", "read_file", "write_file"]);
    const done = logger.snapshot().filter((e) => e.event === "cron.dry_run.done");
    expect(done).toHaveLength(1);
    const { at: _at, level: _level, event: _event, ...fields } = done[0]!;
    expect(Object.keys(fields).sort()).toEqual([
      "blockedCount",
      "readsExternalContent",
      "unavailableCount",
      "writesPersistentLayers",
    ]);
    expect(report).toEqual({
      ok: true,
      blockedTools: [],
      unavailableTools: [],
      readsExternalContent: false,
      writesPersistentLayers: false, robotsDisallowed: [], robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false,
      
    });
  });

  it("K10 logger 가 없어도 bash 호출이 있는 점검이 정상 보고를 돌려준다", async () => {
    await expect(run([{ tool: "bash", args: { command: "ls" } }])).resolves.toMatchObject({ ok: true });
  });
});
