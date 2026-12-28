/**
 * T-2230 — 사용자 사진이 네 API wire 로 나가는 모양과, 모델이 거부했을 때 다시 보내는 요청. 진짜 SDK 가 127.0.0.1 의 가짜 서버를
 * 부르므로 SDK 오류의 `status` 와 문구까지 본다(외부 접속 없음, 지어낸 키). 케이스 ID 는 run 20261224_image-input-providers 의 design §5,
 * "거부 문구" 묶음은 run 20261224_picture-refusal-wording 의 것이다.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PictureRefusalMemory } from "../../../src/adapters/providers/_common/picture-refusal.js";
import type { ApiExecutorOptions } from "../../../src/adapters/providers/_common/api-executor.js";
import { AnthropicAttemptExecutor } from "../../../src/adapters/providers/anthropic/executor.js";
import { GeminiAttemptExecutor } from "../../../src/adapters/providers/gemini/executor.js";
import { OpenAIAttemptExecutor } from "../../../src/adapters/providers/openai/executor.js";
import { OpenAIResponsesAttemptExecutor } from "../../../src/adapters/providers/openai-responses/executor.js";
import { defineTool } from "../../../src/adapters/tools/define-tool.js";
import { ContextOverflowError } from "../../../src/contracts/compaction/context-overflow.js";
import type { AttemptExecutor, AttemptInput, SentPrompt } from "../../../src/contracts/execution.js";
import { classifyError } from "../../../src/core/models/failover.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { unseenPicturesNote } from "../../../src/core/sessions/turn-input.js";
import { geminiChunk } from "../../fixtures/mock-gemini-stream.js";
import { call, message, turn as responsesTurn } from "../../fixtures/mock-openai-responses-stream.js";
import { allowAllPolicy } from "../../helpers/allow-all-policy.js";
import { NO_PICTURES_MESSAGES, TOO_MANY_PICTURES } from "../../helpers/picture-refusal-errors.js";
import { TEST_TOOL_SECURITY } from "../../helpers/tool-security.js";

const JPEG = Buffer.alloc(300, 0xd8).toString("base64");
const PNG = Buffer.alloc(77, 0x50).toString("base64");
const PICTURES: NonNullable<AttemptInput["pictures"]> = [
  { mimeType: "image/jpeg", data: JPEG, ref: { id: "a" } },
  { mimeType: "image/png", data: PNG, ref: { id: "b" } },
];
const SAID = "뭐가 달라?";
const NOTE = unseenPicturesNote(2);
const CONTEXT = "PROJECT-CONTEXT";
const MODEL = "model-x";

type Json = Record<string, unknown>;
type Reply = { status: number; body: string };
type Replies = Reply[] | ((body: Json) => Reply);
type Wire = {
  provider: string;
  make: (options: ApiExecutorOptions, root: string) => { execute: AttemptExecutor };
  /** 대화 배열이 든 본문의 칸. */
  conversation: string;
  /** 사용자 턴의 내용 — 사진이 없을 때와 있을 때. */
  plain: (text: string) => unknown;
  withPictures: (text: string) => unknown;
  answer: string;
  toolCall: string;
};

const data = (events: readonly object[]) =>
  events.map((e) => `${"type" in e ? `event: ${String(e.type)}\n` : ""}data: ${JSON.stringify(e)}\n\n`).join("");
const chat = (delta: object, finish: string | null) => ({ id: "c", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] });
const url = (mime: string, base64: string) => `data:${mime};base64,${base64}`;

const WIRES: Record<string, Wire> = {
  gemini: {
    provider: "google",
    make: (options, root) => new GeminiAttemptExecutor({ ...options, providerId: "google", baseUrl: root }),
    conversation: "contents",
    plain: (text) => ({ role: "user", parts: [{ text }] }),
    withPictures: (text) => ({
      role: "user",
      parts: [{ inlineData: { mimeType: "image/jpeg", data: JPEG } }, { inlineData: { mimeType: "image/png", data: PNG } }, { text }],
    }),
    answer: data([geminiChunk([{ text: "done" }], "STOP")]),
    toolCall: data([geminiChunk([{ functionCall: { name: "echo", args: {} } }], "STOP")]),
  },
  "openai-chat": {
    provider: "openrouter",
    make: (options, root) => new OpenAIAttemptExecutor({ ...options, providerId: "openrouter", baseUrl: `${root}/v1` }),
    conversation: "messages",
    plain: (content) => ({ role: "user", content }),
    withPictures: (text) => ({
      role: "user",
      content: [
        { type: "text", text },
        { type: "image_url", image_url: { url: url("image/jpeg", JPEG) } },
        { type: "image_url", image_url: { url: url("image/png", PNG) } },
      ],
    }),
    answer: data([chat({ content: "done" }, null), chat({}, "stop")]),
    toolCall: data([chat({ tool_calls: [{ index: 0, id: "t1", type: "function", function: { name: "echo", arguments: "{}" } }] }, null), chat({}, "tool_calls")]),
  },
  "openai-responses": {
    provider: "openai",
    make: (options, root) => new OpenAIResponsesAttemptExecutor({ ...options, baseUrl: `${root}/v1` }),
    conversation: "input",
    plain: (content) => ({ role: "user", content }),
    withPictures: (text) => ({
      role: "user",
      content: [
        { type: "input_text", text },
        { type: "input_image", image_url: url("image/jpeg", JPEG), detail: "auto" },
        { type: "input_image", image_url: url("image/png", PNG), detail: "auto" },
      ],
    }),
    answer: data(responsesTurn([message("done")])),
    toolCall: data(responsesTurn([call("call_1", {})])),
  },
  anthropic: {
    provider: "anthropic",
    make: (options, root) => new AnthropicAttemptExecutor({ ...options, baseUrl: root }),
    conversation: "messages",
    plain: (content) => ({ role: "user", content }),
    withPictures: (text) => ({
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: JPEG } },
        { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
        { type: "text", text },
      ],
    }),
    answer: data([
      { type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [], model: MODEL, stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ]),
    toolCall: data([
      { type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [], model: MODEL, stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "echo", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ]),
  },
};

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/** 답을 차례로 내는 가짜 서버. 다 쓰면 마지막 답을 되풀이한다. 함수면 요청을 보고 답한다. */
async function serve(replies: Replies): Promise<{ root: string; bodies: Json[] }> {
  const bodies: Json[] = [];
  const server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (part: Buffer) => parts.push(part));
    req.on("end", () => {
      const sent = JSON.parse(Buffer.concat(parts).toString("utf-8")) as Json;
      bodies.push(sent);
      const { status, body } = typeof replies === "function" ? replies(sent) : replies[Math.min(bodies.length, replies.length) - 1]!;
      // SDK 가 5xx 를 스스로 다시 보낼 때 기다리지 않게 한다.
      res.writeHead(status, { "content-type": status === 200 ? "text/event-stream" : "application/json", "retry-after-ms": "1" });
      res.end(body);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { root: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, bodies };
}
const ok = (body: string): Reply => ({ status: 200, body });
const refuse = (status: number, text = "image input is not supported", details: object[] = []): Reply => ({
  status,
  body: JSON.stringify({ error: { code: status, message: text, details } }),
});

async function run(wire: Wire, replies: Replies, overrides: Partial<AttemptInput> = {}, memory = new PictureRefusalMemory()) {
  const { root, bodies } = await serve(replies);
  const sent: SentPrompt[] = [];
  const unseen = vi.fn();
  const executor = wire.make(
    {
      apiKey: "made-up",
      model: MODEL,
      toolPolicy: allowAllPolicy(),
      pictureRefusals: memory,
      toolRegistry: {
        listTools: async () => [defineTool("echo", "", Type.Object({}), TEST_TOOL_SECURITY)],
        executeTool: async () => "ok",
      },
    },
    root,
  );
  const result = await Promise.resolve(
    executor.execute({
      runId: "r1",
      sessionId: "s1",
      attempt: 1,
      provider: wire.provider,
      model: MODEL,
      history: [
        { role: "user", content: "앞 질문" },
        { role: "assistant", content: "앞 답" },
      ],
      turn: SAID,
      sessionKey: normalizeStoreSessionKey("project:main:test"),
      abortSignal: new AbortController().signal,
      onPromptSent: (value) => sent.push(value),
      onPicturesUnseen: unseen,
      ...overrides,
    }),
  ).then(
    (output) => ({ output, error: undefined }),
    (error: unknown) => ({ output: undefined, error }),
  );
  return { ...result, bodies, sent, unseen, memory };
}
const count = (value: unknown, needle: string) => JSON.stringify(value).split(JSON.stringify(needle).slice(1, -1)).length - 1;
/** 캐시 표시는 anthropic 만 붙이고 사진과 무관하다. */
const conversation = (wire: Wire, body: Json | undefined) =>
  JSON.parse(JSON.stringify(body?.[wire.conversation]), (key, value: unknown) => (key === "cache_control" ? undefined : value)) as unknown[];

describe.each(Object.entries(WIRES))("사용자 사진 — %s (T-2230)", (_name, wire) => {
  const context = { systemContext: { stable: "STABLE", variable: CONTEXT } };

  it("T1 두 장이 순서와 형식 그대로, 글과 함께 이번 턴에 실린다", async () => {
    const { bodies, output, unseen, memory } = await run(wire, [ok(wire.answer)], { pictures: PICTURES });
    expect(output?.assistantText).toBe("done");
    expect(conversation(wire, bodies[0]).at(-1)).toEqual(wire.withPictures(SAID));
    expect(unseen).not.toHaveBeenCalled();
    expect(memory.refuses(wire.provider, MODEL)).toBe(false);
  });

  it("T2 사진이 없으면 (빈 목록이어도) 이번 턴은 글뿐이다", async () => {
    const without = await run(wire, [ok(wire.answer)]);
    const empty = await run(wire, [ok(wire.answer)], { pictures: [] });
    expect(empty.bodies).toEqual(without.bodies);
    expect(empty.sent).toEqual(without.sent);
    expect(JSON.stringify(conversation(wire, without.bodies[0]))).toContain(SAID);
    if (wire.provider !== "anthropic") expect(conversation(wire, without.bodies[0]).at(-1)).toEqual(wire.plain(SAID));
  });

  it("T3 도구를 부른 뒤의 요청에도 사진이 한 벌 그대로 있다", async () => {
    const { bodies } = await run(wire, [ok(wire.toolCall), ok(wire.answer)], { pictures: PICTURES });
    expect(bodies).toHaveLength(2);
    expect(conversation(wire, bodies[1])).toContainEqual(wire.withPictures(SAID));
    expect(count(bodies[1], JPEG)).toBe(1);
  });

  it("T4 디버그 기록에는 형식과 크기만 남는다", async () => {
    const { sent } = await run(wire, [ok(wire.answer)], { pictures: PICTURES });
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent)).not.toContain(JPEG.slice(0, 40));
    expect(JSON.stringify(sent)).not.toContain(PNG.slice(0, 40));
    expect(count(sent, "[image/jpeg picture, 300 bytes]")).toBe(1);
    expect(count(sent, "[image/png picture, 77 bytes]")).toBe(1);
    expect(count(sent, SAID)).toBe(1);
  });

  it.each([400, 404])("T5·T6·E1 %i 로 거부하면 사진을 빼고 다시 보내고, 다음 실행은 처음부터 그 요청을 보낸다", async (status) => {
    const first = await run(wire, [refuse(status), ok(wire.answer)], { pictures: PICTURES, ...context });
    expect(first.output?.assistantText).toBe("done");
    expect(first.bodies).toHaveLength(2);
    const [refused, resent] = first.bodies;
    expect(count(refused, JPEG)).toBe(1);
    expect(count(resent, JPEG) + count(resent, PNG)).toBe(0);
    expect(count(resent, NOTE)).toBe(1);
    expect(count(resent, CONTEXT)).toBe(1);
    expect(conversation(wire, resent).slice(0, -1)).toEqual(conversation(wire, refused).slice(0, -1));
    const rest = (body: Json | undefined) => ({ ...body, [wire.conversation]: null });
    expect(rest(resent)).toEqual(rest(refused));
    expect(first.unseen.mock.calls).toEqual([["model-takes-none"]]);
    expect(first.memory.refuses(wire.provider, MODEL)).toBe(true);

    const next = await run(wire, [ok(wire.answer)], { pictures: PICTURES, ...context }, first.memory);
    expect(next.bodies).toEqual([resent]);
    expect(next.unseen.mock.calls).toEqual([["model-takes-none"]]);
    expect(count(next.sent, "picture, ")).toBe(0);
    expect(count(next.sent, NOTE)).toBe(1);
  });

  it("T7 모델을 적지 않은 요청은 기본 모델 이름으로 기억된다", async () => {
    const { memory } = await run(wire, [refuse(400), ok(wire.answer)], { pictures: PICTURES, model: "" });
    expect(memory.refuses(wire.provider, MODEL)).toBe(true);
    expect((await run(wire, [ok(wire.answer)], { pictures: PICTURES, model: "" }, memory)).bodies).toHaveLength(1);
  });

  it("E2 없는 모델의 404 는 한 번 더 부르고 사진 없는 404 와 같게 분류되며 기억하지 않는다", async () => {
    const plain = await run(wire, [refuse(404, "no such model")]);
    const withPictures = await run(wire, [refuse(404, "no such model")], { pictures: PICTURES });
    expect(plain.bodies).toHaveLength(1);
    expect(withPictures.bodies).toHaveLength(2);
    expect(classifyError(withPictures.error)).toBe(classifyError(plain.error));
    expect(withPictures.memory.refuses(wire.provider, MODEL)).toBe(false);
    expect(withPictures.unseen).not.toHaveBeenCalled();
  });

  it("Q1 문맥 초과 400 은 거부로 읽지 않는다 — 다시 부르지 않고 압축이 보는 오류로 나간다", async () => {
    const { error, bodies, memory } = await run(wire, [refuse(400, "maximum context length exceeded"), ok(wire.answer)], { pictures: PICTURES });
    expect(error).toBeInstanceOf(ContextOverflowError);
    expect(bodies).toHaveLength(1);
    expect(memory.refuses(wire.provider, MODEL)).toBe(false);
  });
});

describe.each(Object.entries(WIRES))("거부 문구 — %s (T-2254)", (name, wire) => {
  const messages = name === "openai-chat" ? Object.values(NO_PICTURES_MESSAGES) : [NO_PICTURES_MESSAGES.deepseek, NO_PICTURES_MESSAGES.gemini];

  it.each(messages)("E1 SDK 오류에서 문구를 읽어 기억한다 — %s", async (message) => {
    const { output, memory, unseen } = await run(wire, [refuse(400, message), ok(wire.answer)], { pictures: PICTURES });
    expect(output?.assistantText).toBe("done");
    expect(unseen.mock.calls).toEqual([["model-takes-none"]]);
    expect(memory.refuses(wire.provider, MODEL)).toBe(true);
  });

  it("E2 장수 초과처럼 모르는 문구면 이번만 글로 답하고, 다음 실행은 사진을 다시 보낸다", async () => {
    const first = await run(wire, [refuse(400, TOO_MANY_PICTURES), ok(wire.answer)], { pictures: PICTURES });
    expect(first.output?.assistantText).toBe("done");
    expect(first.bodies).toHaveLength(2);
    expect(count(first.bodies[1], JPEG)).toBe(0);
    expect(first.unseen.mock.calls).toEqual([["refused-this-time"]]);
    expect(first.memory.refuses(wire.provider, MODEL)).toBe(false);

    const next = await run(wire, [ok(wire.answer)], { pictures: PICTURES }, first.memory);
    expect(count(next.bodies[0], JPEG)).toBe(1);
    expect(next.unseen).not.toHaveBeenCalled();
  });

  it("E3 거부 문구가 든 500 이면 사진을 빼고 다시 보내 답하고 기억한다", async () => {
    const answer = (body: Json) => (count(body, JPEG) > 0 ? refuse(500, NO_PICTURES_MESSAGES.ollama) : ok(wire.answer));
    const first = await run(wire, answer, { pictures: PICTURES });
    expect(first.output?.assistantText).toBe("done");
    expect(first.bodies.map((body) => count(body, JPEG) > 0).lastIndexOf(true)).toBe(first.bodies.length - 2);
    expect(first.unseen.mock.calls).toEqual([["model-takes-none"]]);
    expect(first.memory.refuses(wire.provider, MODEL)).toBe(true);

    const next = await run(wire, answer, { pictures: PICTURES }, first.memory);
    expect(next.bodies.map((body) => count(body, JPEG))).toEqual([0]);
    expect(next.unseen.mock.calls).toEqual([["model-takes-none"]]);
  });

  it("E4 문구 없는 500 은 사진을 빼지 않고 오류로 끝난다", async () => {
    const { error, bodies, memory, unseen } = await run(wire, () => refuse(500, "internal error"), { pictures: PICTURES });
    expect(error).toMatchObject({ status: 500 });
    expect(bodies.every((body) => count(body, JPEG) === 1)).toBe(true);
    expect(unseen).not.toHaveBeenCalled();
    expect(memory.refuses(wire.provider, MODEL)).toBe(false);
  });
});

describe("Gemini 의 틀린 키 (T-2230)", () => {
  it("E3 키 오류의 400 은 사진 거부로 읽지 않는다", async () => {
    const badKey = refuse(400, "API key not valid", [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" }]);
    const { error, bodies, memory } = await run(WIRES["gemini"]!, [badKey], { pictures: PICTURES });
    expect(classifyError(error)).toBe("auth");
    expect(bodies).toHaveLength(1);
    expect(memory.refuses("google", MODEL)).toBe(false);
  });
});
