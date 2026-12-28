/**
 * T-2198 — 답이 흐르는 중에 실제 Gateway **프로세스**가 SIGTERM 을 받으면 그 턴이 중단으로 남고, 다시 띄우면 대화가 이어진다.
 * 예전에는 사람이 실제 모델로 봤다(TC-DAEMON-65 — 이 파일로 옮기고 폐기). 단언 옆 `[키]` 는 옮긴 기대값 한 줄을 가리킨다.
 *
 * 순서와 한도는 단위 테스트(`shutdown.test.ts`·`shutdown-wiring.test.ts`·`runtime-abort-active-runs.test.ts`)가 본다. 여기서는 신호 →
 * 흐르던 모델 호출 끊기 → 파일에 남은 것 → 같은 포트의 재기동을 실제 프로세스로 잇는다. 모델은 첫 조각을 보낸 뒤 끝내지 않는 가짜
 * 둘이다: HTTP 로 부르는 업체(로컬 모델 서버)와 자식 프로세스로 도는 claudecode(`PATH` 의 가짜 `claude`).
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLI_MAIN_SESSION_REST, storeSessionKey } from "../../src/core/routing/session-key.js";
import { connectClient, failureOf, type Frame } from "../helpers/gateway-boot.js";
import {
  BODY_CHECK_MARGIN_MS,
  COMMAND_TIMEOUT_MS,
  bootLogTail,
  expectServing,
  isAlive,
  spongeWith,
  useLifecycleSandbox,
  type Sandbox,
} from "../helpers/gateway-lifecycle-sandbox.js";

const sandboxes = useLifecycleSandbox();
const PROJECT = "alpha";
const KEY = storeSessionKey({ projectId: PROJECT, rest: CLI_MAIN_SESSION_REST });
const QUESTION = "1부터 300까지 한 줄에 하나씩 써 줘";
const FOLLOW_UP = "방금 어디까지 했지?";
/** 흐르는 답의 첫 조각과, 이어진 질문의 답. */
const PARTIAL = "하나-둘-셋";
const ANSWER = "이어진-답";
const TIMEOUT_MS = 2 * COMMAND_TIMEOUT_MS + BODY_CHECK_MARGIN_MS;

interface FakeModel {
  /** `providers` 설정과 기본 모델. */
  readonly config: object;
  readonly env: Readonly<Record<string, string>>;
  /** 모델이 받은 글 전부, 받은 순서로. */
  received(): string[];
  /** 모델 호출을 하던 자식 프로세스들 — HTTP 업체에는 없다. */
  children(): number[];
}

const closers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/** 이어진 질문이 아닌, 처음 질문을 물은 호출 — 이것만 끝내지 않는다. */
const isFirstQuestion = (body: string): boolean => body.includes(QUESTION) && !body.includes(FOLLOW_UP);

async function localServer(): Promise<FakeModel> {
  const bodies: string[] = [];
  const chunk = (delta: object, finish: string | null): string =>
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "llama3.1", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const server = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf-8").on("data", (part: string) => (body += part));
    request.on("end", () => {
      if (request.url?.endsWith("/models")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: "llama3.1", object: "model", created: 1, owned_by: "library" }] }));
        return;
      }
      bodies.push(body);
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (isFirstQuestion(body)) {
        response.write(chunk({ role: "assistant", content: PARTIAL }, null));
        return;
      }
      response.end(`${chunk({ role: "assistant", content: ANSWER }, null)}${chunk({}, "stop")}data: [DONE]\n\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1`;
  return {
    config: { providers: { ollama: { enabled: true, baseUrl, contextWindow: 200_000 } }, defaultModel: "ollama:llama3.1" },
    env: {},
    received: () => bodies,
    children: () => [],
  };
}

/** stream-json 으로 말하는 가짜 `claude`. 턴마다 `init` 을 먼저 낸다 — sponge 가 도구 격리를 확인한 뒤에야 답을 흘린다. */
function fakeClaude(box: Sandbox): FakeModel {
  const bin = path.join(box.home, "fake-bin");
  const log = path.join(box.home, "claude-turns.jsonl");
  fs.mkdirSync(bin, { recursive: true });
  const script = `#!${process.execPath}
const fs = require("node:fs");
const say = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
const kept = process.argv.includes("--input-format");
const turn = (text) => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, text }) + "\\n");
  say({ type: "system", subtype: "init", tools: process.argv.includes("--mcp-config") ? ["mcp__sponge__bash"] : [], mcp_servers: [{ name: "sponge", status: "connected" }] });
  const first = text.includes(${JSON.stringify(QUESTION)}) && !text.includes(${JSON.stringify(FOLLOW_UP)});
  const answer = first ? ${JSON.stringify(PARTIAL)} : ${JSON.stringify(ANSWER)};
  say({ type: "assistant", message: { content: [{ type: "text", text: answer }] } });
  if (first) return void setInterval(() => {}, 1000);
  say({ type: "result", subtype: "success", is_error: false, result: answer, usage: { input_tokens: 1, output_tokens: 1 } });
};
let input = "";
process.stdin.setEncoding("utf-8").on("data", (part) => {
  input += part;
  if (!kept) return;
  const lines = input.split("\\n");
  input = lines.pop();
  for (const line of lines) if (line.trim()) turn(line);
});
process.stdin.on("end", () => { if (!kept) turn(input); });
`;
  fs.writeFileSync(path.join(bin, "claude"), script, { mode: 0o755 });
  const turns = (): Array<{ pid: number; text: string }> =>
    fs.existsSync(log) ? fs.readFileSync(log, "utf-8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { pid: number; text: string }) : [];
  return {
    config: { providers: { claudecode: { enabled: true } }, defaultModel: "cc-haiku" },
    env: { PATH: `${bin}:${process.env["PATH"] ?? ""}` },
    received: () => turns().map((turn) => turn.text),
    children: () => turns().map((turn) => turn.pid),
  };
}

/** 데이터 폴더 아래에서 이름이 맞는 파일들. */
function filesUnder(dir: string, match: (relative: string) => boolean): string[] {
  return fs
    .readdirSync(dir, { recursive: true, encoding: "utf-8" })
    .filter(match)
    .map((relative) => path.join(dir, relative));
}

async function ask(client: Awaited<ReturnType<typeof connectClient>>, message: string): Promise<string> {
  const accepted = await client.request("agent", { sessionKey: KEY, message, maxAttempts: 1, timeoutMs: 60_000 });
  expect(failureOf(accepted), "agent").toBeUndefined();
  return String((accepted["payload"] as Frame)["runId"]);
}

describe("답하는 중에 Gateway 를 끈다 (옛 TC-DAEMON-65)", () => {
  it.each([
    ["HTTP 로 부르는 모델", () => localServer()],
    ["자식 프로세스로 도는 claudecode", (box: Sandbox) => Promise.resolve(fakeClaude(box))],
  ] as const)("DAEMON-65 %s — 그 턴이 중단으로 남고 다시 띄우면 이어진다", { timeout: TIMEOUT_MS }, async (_name, makeModel) => {
    const box = await sandboxes.make();
    const model = await makeModel(box);
    fs.mkdirSync(path.join(box.dataDir, "config"), { recursive: true });
    fs.writeFileSync(
      path.join(box.dataDir, "config", "sponge.config.json"),
      JSON.stringify({ version: 1, language: "ko", ...model.config, channels: { cli: { enabled: true } } }),
    );
    const start = async (): Promise<number> => {
      const started = await spongeWith(box, { env: model.env }, "gateway", "start");
      expect(started.status, `${started.stderr}\n${bootLogTail(box)}`).toBe(0);
      return expectServing(box);
    };

    const pid = await start();
    const client = await connectClient(box.port);
    closers.push(() => client.close());
    expect(failureOf(await client.request("project.new", { name: PROJECT }))).toBeUndefined();
    expect(failureOf(await client.request("session.init", { sessionKey: KEY, cwd: "/tmp" }))).toBeUndefined();
    const runId = await ask(client, QUESTION);
    // [65-0] 답의 첫 조각이 이 창에 온 뒤에 끈다 — 모델은 그 답을 끝내지 않는다.
    await vi.waitFor(() => expect(JSON.stringify(client.frames)).toContain(PARTIAL), { timeout: 30_000, interval: 50 });
    process.kill(pid, "SIGTERM");
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 30_000, interval: 50 });

    const log = fs
      .readFileSync(path.join(box.dataDir, "logs", "gateway.log"), "utf-8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const names = log.map((entry) => String(entry["event"]));
    const ending = log.filter((entry) => ["agent.run.abort_all", "gateway.writes.settled", "gateway.shutdown"].includes(String(entry["event"])));
    expect(ending.map((entry) => entry["event"])).toEqual(["agent.run.abort_all", "gateway.writes.settled", "gateway.writes.settled", "gateway.shutdown"]); // [65-3]
    expect(ending[0]).toMatchObject({ reason: "shutdown", aborted: 1, unfinished: 0 });
    expect(ending.slice(1, 3).map((entry) => entry["name"]).sort()).toEqual(["session-store", "transcript"]);
    expect(ending[3]).toMatchObject({ reason: "signal", signal: "SIGTERM" });
    expect(names).not.toContain("gateway.shutdown.forced");
    expect(names).not.toContain("gateway.writes.settle.timeout");

    const transcripts = filesUnder(box.dataDir, (name) => name.includes(`${PROJECT}${path.sep}sessions`) && name.endsWith(".jsonl")).map((file) => fs.readFileSync(file, "utf-8"));
    const ofRun = transcripts.filter((text) => text.includes(runId));
    expect(ofRun).toHaveLength(1);
    expect(ofRun[0]!.endsWith("\n")).toBe(true); // [65-4a] 줄이 잘리지 않았다
    const lines = ofRun[0]!.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    const mine = lines.filter((line) => JSON.stringify(line).includes(runId));
    const roles = mine.map((line) => (line["message"] as { role?: string } | undefined)?.role ?? line["role"]);
    expect(roles).toContain("user"); // [65-4a] 질문 줄은 있고 답 줄은 없다
    expect(JSON.stringify(mine)).toContain(QUESTION);
    expect(roles).not.toContain("assistant");
    const daily = filesUnder(box.dataDir, (name) => /memory[/\\]logs[/\\].+\.md$/.test(name)).flatMap((file) => fs.readFileSync(file, "utf-8").split("\n"));
    expect(daily.filter((line) => line.includes(QUESTION) && line.includes("[aborted"))).toHaveLength(1); // [65-4b]
    const [sessionsFile] = filesUnder(box.dataDir, (name) => name.includes(PROJECT) && path.basename(name) === "sessions.json");
    expect(JSON.stringify(JSON.parse(fs.readFileSync(sessionsFile!, "utf-8")))).toContain(KEY); // [65-4c]
    for (const child of model.children()) await vi.waitFor(() => expect(isAlive(child)).toBe(false), { timeout: 10_000, interval: 50 }); // [65-c]

    const again = await start(); // [65-5] 같은 포트로 다시 뜬다
    expect(again).not.toBe(pid);
    expect(bootLogTail(box)).not.toMatch(/EADDRINUSE/i);
    const back = await connectClient(box.port);
    closers.push(() => back.close());
    expect(failureOf(await back.request("session.init", { sessionKey: KEY, cwd: "/tmp" }))).toBeUndefined();
    const before = model.received().length;
    const waited = await back.request("agent.wait", { runId: await ask(back, FOLLOW_UP), timeoutMs: 30_000 });
    expect((waited["payload"] as Frame)["status"], JSON.stringify(waited)).toBe("ok");
    const asked = model.received().slice(before).find((text) => text.includes(FOLLOW_UP));
    expect(asked).toContain(QUESTION); // [65-5] 이어진 질문에 처음 질문이 함께 간다
    expect(JSON.stringify(back.frames)).toContain(ANSWER);
  });
});
