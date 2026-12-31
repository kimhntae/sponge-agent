/**
 * 대본대로 답하는 모델 대역 + 실제 Gateway 기동 — "프롬프트에서 뽑은 경로를 같은 세션의 도구 호출로 실제로 흘려 보는"
 * e2e 테스트가 함께 쓴다(가이드 배선 PM-21, 번들 스킬 배선 PM-22, 예약 run 의 개인 기억 거부 배선 PM-25,
 * 승인 안 된 프로젝트 스킬의 목록 제외 배선 PM-02·PM-03).
 *
 * Anthropic 요청은 `fetch` 대역이 받는다 — 대본에 도구 호출이 있으면 그 호출을, 없으면 짧은 글을 스트림으로 답한다.
 * 제3자 입력 세션은 WS 연결이 Telegram 모양의 세션 키(`GROUP_KEY`)로 run을 넣어 만든다(그 키는 채널 소유라 1:1로
 * 인정되지 않는다).
 *
 * `useScriptedGateway()`는 테스트 파일의 최상위에서 한 번 부른다 — `fetch` 대역과 정리 훅(beforeAll·afterAll·afterEach)을
 * 그 파일에 건다. 대본·받은 요청·정리 목록은 호출마다 따로라 파일끼리 섞이지 않는다.
 */
import { afterAll, afterEach, beforeAll, expect, vi, type MockInstance } from "vitest";
import { chatIdToSessionKey } from "../../src/adapters/channels/telegram/session-key.js";
import { PERMISSION_CHALLENGE_METHOD } from "../../src/contracts/gateway/payloads.js";
import { storeSessionKey, CLI_MAIN_SESSION_REST } from "../../src/core/routing/session-key.js";
import { detectSandboxAvailability } from "../../src/platform/sandbox/availability.js";
import type { SandboxAvailability } from "../../src/contracts/security/sandbox.js";
import { boot, connectClient, failureOf, type Booted, type BootOptions, type Frame } from "./gateway-boot.js";
import { assertRunCompleted } from "./scripted-gateway-diagnostics.js";

const MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const LOCAL_URL = /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/;

export interface MessagesRequest {
  system?: Array<{ text?: string }>;
  messages: unknown[];
  tools?: Array<{ name: string }>;
}
export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
  /** 그 세션의 도구 목록에 없어도 부른다 — 숨긴 도구를 이름으로 부르는 모델을 흉내 낸다. */
  readonly evenIfHidden?: true;
}

export type ScriptedClient = Awaited<ReturnType<typeof connectClient>>;

export const OWNER_KEY = storeSessionKey({ projectId: "alpha", rest: CLI_MAIN_SESSION_REST });
/** Telegram 모양의 키 — WS가 넣은 run은 이 키에서 1:1로 인정되지 않는다(제3자 입력 세션). */
export const GROUP_KEY = chatIdToSessionKey(-100777, "alpha");


/**
 * 대본에 bash 호출이 들었는데 격리 백엔드가 없으면 — 그 이유를 담아 실패한다(건너뛰지 않는다, T-1456). 백엔드가 없으면 bash 도구가
 * 세션에서 빠져 "대본의 도구 호출이 전부 나갔다" 단언만 원인 없이 깨진다. 대본이 도구 호출을 싣는 두 자리(`run`·`queue`)가 이 한 곳을 쓴다.
 */
export function assertBashBackend(
  script: readonly ToolCall[],
  availability: () => SandboxAvailability = () => detectSandboxAvailability({ searchPath: process.env["PATH"] }),
): void {
  if (!script.some((call) => call.name === "bash")) return;
  const found = availability();
  if (found.kind === "unavailable") {
    throw new Error(`대본에 bash 호출이 있으나 격리 백엔드를 쓸 수 없다 (bash 도구가 세션에서 빠진다): ${found.reason}`);
  }
}

function sse(events: Array<Record<string, unknown>>): Response {
  const body = events.map((event) => `event: ${String(event["type"])}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function modelReply(call: ToolCall | undefined, requestCount: number, text = "끝", stop = "end_turn"): Response {
  const block = call
    ? { type: "tool_use", id: `toolu_${String(requestCount)}`, name: call.name, input: {} }
    : { type: "text", text: "" };
  const delta = call
    ? { type: "input_json_delta", partial_json: JSON.stringify(call.input) }
    : { type: "text_delta", text };
  return sse([
    {
      type: "message_start",
      message: {
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: "test",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: call ? "tool_use" : stop, stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ]);
}

export const systemOf = (request: MessagesRequest | undefined): string =>
  (request?.system ?? []).map((block) => block.text ?? "").join("\n");
/** 도구 결과가 실려 간 마지막 요청의 마지막 메시지. */
export const toolResultOf = (requests: MessagesRequest[]): string => JSON.stringify(requests.at(-1)?.messages.at(-1));
/** 프롬프트의 `<tag>…</tag>` 블록 안에 실린 `<location>` 값들 — 가이드 목차와 스킬 목록이 같은 태그를 쓴다. */
export const locationsIn = (system: string, tag: string): string[] => {
  const block = system.slice(system.indexOf(`<${tag}>`), system.indexOf(`</${tag}>`));
  return [...block.matchAll(/<location>(.*?)<\/location>/g)].map((match) => match[1] ?? "");
};
export const logsOf = (app: Booted, event: string): Array<Record<string, unknown>> =>
  app.logs().filter((entry) => entry.event === event);
/** 승인을 청한 흔적 — 판정 로그와 창에 간 `confirm` 요청. */
export const approvalRequests = (app: Booted, client: ScriptedClient): unknown[] => [
  ...logsOf(app, "path_boundary.ask"),
  ...logsOf(app, "path_boundary.ask_no_surface"),
  ...client.frames.filter((frame) => frame["method"] === PERMISSION_CHALLENGE_METHOD),
];

export interface RunOptions {
  /** run 에 넣을 사용자 메시지. 기본 `"hi"`. */
  readonly message?: string;
}

export interface ScriptedGateway {
  /** 테스트가 끝나면 뒤에서부터 실행되는 정리 목록 — 테스트가 만든 파일의 정리도 여기에 건다. */
  readonly cleanups: Array<() => void | Promise<void>>;
  /** Gateway를 띄우고 클라이언트를 붙인 뒤 프로젝트 `alpha`를 만든다. `env` 는 키 위에 더한다(Telegram 대역의 봇 토큰 등). */
  launch(options?: BootOptions, env?: Readonly<Record<string, string>>): Promise<{ app: Booted; client: ScriptedClient }>;
  /**
   * run 하나를 끝까지 돌리고, 그 run이 모델에 보낸 요청들을 돌려준다. 완료하지 못하면 상태와 단계별 시각을 담아 던진다.
   * `options.message` 는 사용자 메시지(기본 `"hi"`). 승인 창에 답해야 끝나는 run 은 이 Promise 를 먼저 걸어 두고 창에 답한다.
   */
  run(client: ScriptedClient, sessionKey: string, script?: ToolCall[], options?: RunOptions): Promise<MessagesRequest[]>;
  /** WS를 거치지 않는 입구(Telegram 대역 등)의 run이 쓸 도구 호출을 싣는다 — `run`과 같은 대본 큐다. */
  queue(script: ToolCall[]): void;
  /** 다음 글 답 한 번을 `"끝"` 대신 이 글로 한다. */
  replyWith(text: string): void;
  /** 다음 글 답 한 번을 안전 거부로 끝낸다. */
  refuseNext(): void;
  /** 다음 요청 한 번을 서버 오류(500)로 실패시킨다 — 그 시도는 끝나고 다음 후보로 넘어간다. */
  failNext(): void;
  /** 대본에 실은 도구 호출 중 아직 나가지 않은 것. */
  pending(): readonly ToolCall[];
  /** 이 테스트에서 대역이 받은 요청 전부 — WS를 거치지 않는 run(기동 때 발화한 예약 등)이 모델에 보낸 것을 본다. */
  requests(): readonly MessagesRequest[];
}

export function useScriptedGateway(): ScriptedGateway {
  /** 다음 모델 응답에 실을 도구 호출(없으면 글로 답한다)과, 대역이 받은 요청 본문 전부. */
  const model = { script: [] as ToolCall[], texts: [] as Array<{ text: string; stop?: string }>, failures: 0, requests: [] as MessagesRequest[] };
  const cleanups: Array<() => void | Promise<void>> = [];
  /** 이 테스트에서 띄운 앱 — 완료하지 못한 run 의 기록을 여기서 찾는다(`run` 은 클라이언트만 받는다). */
  const apps: Booted[] = [];
  let fetchSpy: MockInstance<typeof fetch>;

  beforeAll(() => {
    const realFetch = globalThis.fetch;
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (LOCAL_URL.test(url)) return realFetch(input, init);
      if (url.startsWith(MESSAGES_URL) && typeof init?.body === "string") {
        const request = JSON.parse(init.body) as MessagesRequest;
        model.requests.push(request);
        if (model.failures > 0) {
          model.failures -= 1;
          // `x-should-retry: false` 가 없으면 SDK 가 같은 후보로 스스로 다시 보내 실패가 드러나지 않는다.
          return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "scripted failure" } }), {
            status: 500,
            headers: { "content-type": "application/json", "x-should-retry": "false" },
          });
        }
        const next = model.script[0];
        const offered = next !== undefined && (next.evenIfHidden === true || (request.tools ?? []).some((tool) => tool.name === next.name));
        if (offered) return modelReply(model.script.shift(), model.requests.length);
        const reply = model.texts.shift();
        return modelReply(undefined, model.requests.length, reply?.text, reply?.stop);
      }
      return new Response(
        JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    });
  });
  afterAll(() => fetchSpy.mockRestore());
  afterEach(async () => {
    model.script.length = 0;
    model.texts.length = 0;
    model.failures = 0;
    model.requests.length = 0;
    apps.length = 0;
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function launch(
    options: BootOptions = {},
    env: Readonly<Record<string, string>> = {},
  ): Promise<{ app: Booted; client: ScriptedClient }> {
    const app = await boot({ ANTHROPIC_API_KEY: "sk-ant-fake", ...env }, options);
    apps.push(app);
    cleanups.push(async () => {
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      app.cleanup();
    });
    const client = await connectClient(app.port);
    cleanups.push(() => client.close());
    expect(failureOf(await client.request("project.new", { name: "alpha" }))).toBeUndefined();
    return { app, client };
  }

  async function run(
    client: ScriptedClient,
    sessionKey: string,
    script: ToolCall[] = [],
    options: RunOptions = {},
  ): Promise<MessagesRequest[]> {
    assertBashBackend(script);
    const before = model.requests.length;
    model.script.push(...script);
    const accepted = await client.request("agent", { sessionKey, message: options.message ?? "hi", maxAttempts: 1, timeoutMs: 30_000 });
    expect(failureOf(accepted), "agent").toBeUndefined();
    const runId = String((accepted["payload"] as Frame)["runId"]);
    const waited = await client.request("agent.wait", { runId, timeoutMs: 30_000 });
    // 대본 검사보다 먼저 — 완료하지 못한 run 은 대본도 남겨, 원인 없는 문구로 실패한다(T-1498).
    assertRunCompleted({
      runId,
      waited,
      requestCount: model.requests.length - before,
      judgedAt: new Date().toISOString(),
      logSources: apps.map((app) => () => app.logs()),
    });
    expect(model.script, "대본의 도구 호출이 전부 나갔다(그 세션에 그 도구가 있다)").toEqual([]);
    return model.requests.slice(before);
  }

  return {
    cleanups,
    launch,
    run,
    queue: (script) => {
      assertBashBackend(script);
      model.script.push(...script);
    },
    replyWith: (text) => void model.texts.push({ text }),
    refuseNext: () => void model.texts.push({ text: "", stop: "refusal" }),
    failNext: () => void (model.failures += 1),
    pending: () => model.script,
    requests: () => model.requests,
  };
}
