// T-1974 — run.failed 의 toolsUsed: 이 run 이 도구를 하나라도 불렀는가. 예약은 `false` 일 때만 회차를 다시 실행하므로,
// 모르는 것은 전부 부른 것으로 센다.
import { APIConnectionError } from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import type { AttemptInput } from "../../../src/contracts/execution.js";
import type { RunFailedPayload } from "../../../src/contracts/runtime-events.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const KEY = "project:daily:cron:abc";
const offline = () => new APIConnectionError({ message: undefined });

function setup() {
  const logger = new InMemoryStructuredLogger();
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger });
  const failed: RunFailedPayload[] = [];
  runtime.onEvent((event) => {
    if (event.stream === "run.failed") failed.push(event.data);
  });
  /** 시도마다 할 일 — 끝까지 가면 연결 실패로 던진다. */
  const fail = async (attempts: Array<(input: AttemptInput) => void>, models = ["claude-sonnet-5-5"]) => {
    let n = 0;
    const { runId } = runtime.run({
      sessionKey: KEY,
      message: "m",
      models,
      runAttempt(input) {
        attempts[n++]?.(input);
        return Promise.reject(offline());
      },
    });
    await runtime.wait(runId);
    return { attempts: n, data: failed.at(-1) };
  };
  return { fail, logger };
}

const call = (input: AttemptInput, isError = false): void => {
  input.onToolCall?.("t1", "bash", { command: "true" });
  input.onToolResult?.("t1", isError ? "거부됨" : "ok", isError);
};

describe("run.failed 의 toolsUsed (T-1974)", () => {
  it("A1 도구 없이 연결에 실패하면 false", async () => {
    const { data } = await setup().fail([() => undefined]);
    expect(data).toMatchObject({ errorKind: "network", toolsUsed: false });
  });

  it("A2 도구를 한 번 쓴 뒤 다음 모델 호출이 실패하면 true", async () => {
    const { data } = await setup().fail([(input) => call(input)]);
    expect(data).toMatchObject({ errorKind: "network", toolsUsed: true });
  });

  it("A3 거부된 호출만 있어도 true", async () => {
    const { data } = await setup().fail([(input) => call(input, true)]);
    expect(data?.toolsUsed).toBe(true);
  });

  it("A4 시작을 못 본 도구 결과만 와도 true 이고, 짝 없는 결과 로그는 그대로다", async () => {
    const plain = await setup().fail([(input) => void input.onToolResult?.("ghost", "ok", false)]);
    expect(plain.data?.toolsUsed).toBe(true);
    const t = setup();
    const { data } = await t.fail([(input) => void input.onToolResult?.("mcp-1", "ok", false, { name: "bash", input: {} })]);
    expect(data?.toolsUsed).toBe(true);
    expect(t.logger.snapshot().filter((e) => e.event === "agent.run.tool_result_unmatched")).toHaveLength(1);
  });

  it("A5 앞 시도가 도구를 썼으면, 넘어간 시도가 안 썼어도 true", async () => {
    const { attempts, data } = await setup().fail([(input) => call(input)], ["claude-sonnet-5-5", "gemini-3-pro"]);
    expect(attempts).toBe(2);
    expect(data?.toolsUsed).toBe(true);
  });

  it("A6 앞 run 이 쓴 도구는 같은 세션의 다음 run 으로 새지 않는다", async () => {
    const t = setup();
    expect((await t.fail([(input) => call(input)])).data?.toolsUsed).toBe(true);
    expect((await t.fail([() => undefined])).data?.toolsUsed).toBe(false);
  });
});
