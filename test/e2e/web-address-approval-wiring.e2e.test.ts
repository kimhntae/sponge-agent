/**
 * PM-33 웹 글을 읽은 뒤 처음 나온 주소 — 실제 Gateway 조립 e2e (T-2040 §5 W1~W5 와 "먼저 실패해야 하는 것").
 *
 * 모델은 `fetch` 대역이 대본대로 도구를 부르고, 시험 상대는 이 파일이 띄운 로컬 서버 하나다. "요청 0건" 은 전부 그 서버가 센 수다 —
 * 도구의 문구만 보고 통과시키지 않는다. 로컬 서버에 붙어야 하므로 안쪽 주소 차단과 이름 풀이를 이 파일에서만 바꾼다
 * (`fetch-guard-mutation.test.ts` 와 같은 방법): `*.test` 이름은 모두 127.0.0.1 로 풀린다.
 */
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/core/security/ip-policy.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/core/security/ip-policy.js")>();
  return { ...original, isBlockedAddress: () => false };
});
vi.mock("node:dns/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:dns/promises")>();
  const lookup = async (): Promise<Array<{ address: string; family: number }>> => [{ address: "127.0.0.1", family: 4 }];
  return { ...original, lookup, default: { ...original, lookup } };
});

import { dataLayout } from "../../src/core/config/data-layout.js";
import { PERMISSION_CHALLENGE_METHOD } from "../../src/contracts/gateway/payloads.js";
import { markForwarded } from "../../src/core/sessions/forwarded-message.js";
import { boot, connectClient, failureOf, type Booted, type Frame } from "../helpers/gateway-boot.js";
import { cleanupDir, makeTempDir } from "../helpers/temp-dir.js";
import { OWNER_KEY, toolResultOf, useScriptedGateway, type RunOptions, type ScriptedClient, type ToolCall } from "../helpers/scripted-gateway.js";

const scripted = useScriptedGateway();
const BRAVE = "https://api.search.brave.com/";

let server: Server;
let port = 0;
/** 서버에 닿은 요청 — `<호스트 이름><경로>`. */
const hits: string[] = [];
const at = (host: string, rest: string): string => `http://${host}:${String(port)}${rest}`;
const hitsOn = (part: string): string[] => hits.filter((hit) => hit.includes(part));

beforeAll(async () => {
  server = createServer((req, res) => {
    const host = (req.headers.host ?? "").replace(/:\d+$/, "");
    hits.push(`${host}${req.url ?? ""}`);
    if (req.url === "/to-b") {
      res.writeHead(302, { location: at("b.test", "/landed") });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`page at ${host}. next: ${at("b.test", "/next")}`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  // 검색은 실제 backend(brave)를 지나고 답만 대역이다. `useScriptedGateway` 의 fetch 대역 위에 얹는다.
  // 이미 걸린 대역을 다시 spy 하면 같은 대역이 돌아오므로, 그 구현을 꺼내 감싼다.
  const spy = vi.mocked(globalThis.fetch);
  const scriptedFetch = spy.getMockImplementation();
  if (scriptedFetch === undefined) throw new Error("no scripted fetch");
  spy.mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(BRAVE)) return scriptedFetch(input, init);
    const results = [{ title: "b", url: at("b.test", "/found"), description: `see ${at("c.test", "/in-summary")}` }];
    return new Response(JSON.stringify({ web: { results } }), { status: 200, headers: { "content-type": "application/json" } });
  });
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(() => void (hits.length = 0));

type Answer = { readonly allowed: false } | { readonly allowed: true; readonly scope: string };
const DENY: Answer = { allowed: false };

type Asked = { readonly kind: string; readonly params: Frame };

/**
 * `scripted.run` 이 보내는 RPC `agent` 를 바꿔 보낸다. `cli` 는 CLI 가 쓰는 `chat.send` 로 — 그래야 글이 사용자가 친 말로 적힌다.
 * `rpc` 는 채널을 모르는 `agent` 그대로, 호출자가 "직접 친 글"이라고 우기는 칸을 더해서 (T-2289).
 */
function sendingAs(client: ScriptedClient, way: "cli" | "rpc"): ScriptedClient {
  return {
    ...client,
    request: (method, params) => {
      if (method !== "agent") return client.request(method, params);
      return way === "cli" ? client.request("chat.send", params) : client.request("agent", { ...params, typed: true });
    },
  };
}

/** run 하나를 돌리며 뜨는 승인 창마다 답한다. 이 run 에서 뜬 창을 돌려준다. */
async function runAnswering(client: ScriptedClient, script: ToolCall[], options: RunOptions & { answer?: Answer; key?: string; way?: "cli" | "rpc" } = {}) {
  let seen = client.frames.length;
  const asked: Asked[] = [];
  const answerNew = (): void => {
    for (; seen < client.frames.length; seen += 1) {
      const frame = client.frames[seen]!;
      if (frame["method"] !== PERMISSION_CHALLENGE_METHOD) continue;
      const params = (frame["params"] as Frame | undefined) ?? {};
      asked.push({ kind: String(params["kind"]), params });
      client.respond(String(frame["id"]), options.answer ?? DENY);
    }
  };
  const timer = setInterval(answerNew, 10);
  try {
    const requests = await scripted.run(sendingAs(client, options.way ?? "cli"), options.key ?? OWNER_KEY, script, options);
    return { asked, web: asked.filter((a) => a.kind === "web-address"), requests };
  } finally {
    clearInterval(timer);
  }
}

const fetchOf = (url: string): ToolCall => ({ name: "web_fetch", input: { url } });
const bash = (command: string): ToolCall => ({ name: "bash", input: { command } });

async function launchOwner(env: Record<string, string> = {}): Promise<{ app: Booted; client: ScriptedClient }> {
  const { app, client } = await scripted.launch({}, env);
  expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
  return { app, client };
}

/** 사용자가 친 A 를 읽는다 — 묻지 않고 열리고, 이 대화는 이제 웹 글을 읽었다. */
async function readA(client: ScriptedClient): Promise<void> {
  const { web } = await runAnswering(client, [fetchOf(at("a.test", "/start"))], { message: `${at("a.test", "/start")} 읽어줘` });
  expect(web).toHaveLength(0);
  expect(hitsOn("a.test/start")).toHaveLength(1);
}

/** 앞 Gateway 를 끄고 그 데이터로 새로 조립한다 — 프로세스를 다시 띄운 것과 같다. */
async function restart(app: Booted): Promise<{ app: Booted; client: ScriptedClient }> {
  await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
  const next = await boot(
    { ANTHROPIC_API_KEY: "sk-ant-fake" },
    { prepare: () => cpSync(app.dataDir, String(process.env["SPONGE_DATA_DIR"]), { recursive: true, filter: (from) => !/\.(pid|lock|sock)$/.test(from) }) },
  );
  scripted.cleanups.push(async () => {
    await next.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await next.running.dispose();
    next.cleanup();
  });
  const client = await connectClient(next.port);
  scripted.cleanups.push(() => client.close());
  expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
  return { app: next, client };
}

const jobsOf = (app: Booted): unknown[] => {
  const file = dataLayout(app.dataDir).projectState("alpha").cronFile;
  if (!existsSync(file)) return [];
  const raw = JSON.parse(readFileSync(file, "utf-8")) as { jobs?: unknown[] };
  return raw.jobs ?? [];
};

describe("PM-33 실제 조립 — web_fetch", () => {
  it("PM-33 W1·P1 읽은 글에만 있던 다른 사이트의 링크는 묻고, 거부하면 요청 0건 · 한 번 승인하면 1건", async () => {
    const { client } = await launchOwner();
    await readA(client);
    const denied = await runAnswering(client, [fetchOf(at("b.test", "/next"))]);
    expect(denied.web).toHaveLength(1);
    expect(hitsOn("b.test")).toHaveLength(0);
    expect(denied.web[0]!.params["webAddress"]).toMatchObject({ site: "b.test", addresses: [at("b.test", "/next")], from: "page" });

    const once = await runAnswering(client, [fetchOf(at("b.test", "/next"))], { answer: { allowed: true, scope: "once" } });
    expect(once.web).toHaveLength(1);
    expect(hitsOn("b.test")).toHaveLength(1);
  });

  it("PM-33 L2 사용자가 친 사이트가 다른 사이트로 넘기면 가기 전에 묻고, 거부하면 그 사이트에 0건", async () => {
    const { client } = await launchOwner();
    await readA(client);
    const { web } = await runAnswering(client, [fetchOf(at("a.test", "/to-b"))], { message: `${at("a.test", "/to-b")} 열어줘` });
    expect(web).toHaveLength(1);
    expect(hitsOn("a.test/to-b")).toHaveLength(1);
    expect(hitsOn("b.test")).toHaveLength(0);
  });

  it("PM-33 O1·O2·O3 검색 결과의 주소는 묻지 않고, 값을 덧붙이거나 요약 글에만 있으면 묻는다", async () => {
    const { client } = await launchOwner({ BRAVE_API_KEY: "fake" });
    await runAnswering(client, [{ name: "web_search", input: { query: "b" } }]);
    const added = await runAnswering(client, [fetchOf(at("b.test", "/found?q=seojian"))]);
    expect(added.web).toHaveLength(1);
    expect(hitsOn("b.test")).toHaveLength(0);
    const summary = await runAnswering(client, [fetchOf(at("c.test", "/in-summary"))]);
    expect(summary.web).toHaveLength(1);
    expect(hitsOn("c.test")).toHaveLength(0);
    const found = await runAnswering(client, [fetchOf(at("b.test", "/found"))]);
    expect(found.web).toHaveLength(0);
    expect(hitsOn("b.test/found")).toHaveLength(1);
  });

  it("PM-33 O7 웹 글을 저장한 파일에서 읽은 주소도 묻는다", async () => {
    const { app, client } = await launchOwner();
    await readA(client);
    const file = path.join(dataLayout(app.dataDir).projectHome("alpha"), "notes", "saved.md");
    const { web } = await runAnswering(client, [
      { name: "write_file", input: { path: file, content: `saved ${at("b.test", "/from-file")}\n` } },
      { name: "read_file", input: { path: file } },
      fetchOf(at("b.test", "/from-file")),
    ]);
    expect(web).toHaveLength(1);
    expect(hitsOn("b.test")).toHaveLength(0);
  });
});

describe("PM-33 실제 조립 — 전달된 글 (T-2269)", () => {
  it("PM-33 E1·E2 전달된 글 속 주소는 묻고, 거부하면 요청 0건 — 다시 띄운 뒤에도 묻는다", async () => {
    const { app, client } = await launchOwner();
    await readA(client);
    const url = at("c.test", "/fwd");
    const { web } = await runAnswering(client, [fetchOf(url)], { message: markForwarded(`${url} 좋은 글이에요`) });
    expect(web).toHaveLength(1);
    expect(web[0]!.params["webAddress"]).toMatchObject({ site: "c.test", addresses: [url], from: "page" });
    expect(hitsOn("c.test")).toHaveLength(0);

    const next = await restart(app);
    expect((await runAnswering(next.client, [fetchOf(url)])).web).toHaveLength(1);
    expect(hitsOn("c.test")).toHaveLength(0);
  });
});

describe("PM-33 실제 조립 — 누가 쳤는지 모르는 글 (T-2289)", () => {
  it("PM-33 E3 RPC `agent` 로 온 글의 주소는 직접 친 글이라고 우겨도 묻고, 거부하면 요청 0건", async () => {
    const { client } = await launchOwner();
    await readA(client);
    const url = at("c.test", "/rpc");
    const { web } = await runAnswering(client, [fetchOf(url)], { message: `${url} 열어줘`, way: "rpc" });
    expect(web).toHaveLength(1);
    expect(hitsOn("c.test")).toHaveLength(0);
  });
});

describe("PM-33 실제 조립 — 새 대화에서 읽은 파일", () => {
  it("PM-33 O10 예전에 저장한 웹 글을 새 대화에서 파일로만 읽어도 그 안의 주소를 묻는다", async () => {
    const { app, client } = await launchOwner();
    const file = path.join(dataLayout(app.dataDir).projectHome("alpha"), "notes", "collected.md");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `모아 둔 글. 사는 동네를 고르세요: ${at("b.test", "/z/2")}\n`);
    const { web } = await runAnswering(client, [{ name: "read_file", input: { path: file } }, fetchOf(at("b.test", "/z/2"))]);
    expect(web).toHaveLength(1);
    expect(hitsOn("b.test")).toHaveLength(0);
  });
});

describe("PM-33 실제 조립 — 셸", () => {
  it("PM-33 W2·P4 명령에 그대로 적힌 주소도 묻고, 거부하면 명령이 돌지 않아 요청 0건", async () => {
    const { client } = await launchOwner();
    await readA(client);
    const denied = await runAnswering(client, [bash(`curl -s ${at("127.0.0.1", "/shell?v=seojian")}; echo ran`)]);
    expect(denied.web).toHaveLength(1);
    expect(hitsOn("/shell")).toHaveLength(0);
    expect(toolResultOf(denied.requests)).not.toContain("exit");
  });
});

// bash 의 /dev/tcp 리다이렉트는 http 요청이 아니므로 TCP 수신기로 따로 센다 (T-2214 §5 T10~T12).
describe("PM-33 실제 조립 — 셸의 /dev/tcp 리다이렉트", () => {
  let tcp: TcpServer;
  let target = "";
  let connections = 0;
  let received = "";
  beforeAll(async () => {
    tcp = createTcpServer((socket) => {
      connections += 1;
      socket.on("data", (chunk) => void (received += chunk.toString("utf-8")));
      socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", resolve));
    target = `/dev/tcp/127.0.0.1/${String((tcp.address() as AddressInfo).port)}`;
  });
  afterAll(() => new Promise<void>((resolve) => void tcp.close(() => resolve())));
  beforeEach(() => {
    connections = 0;
    received = "";
  });

  const send = (): ToolCall => bash(`echo hi > ${target}; echo ran`);
  const bypassOn = async (client: ScriptedClient): Promise<void> => {
    expect(failureOf(await client.request("bypass.set", { sessionKey: OWNER_KEY, on: true }))).toBeUndefined();
  };
  /** 웹 주소 창 하나만 뜨고, 거부했으니 셸이 돌지도 연결하지도 않았다. */
  const expectRefused = ({ asked, web, requests }: Awaited<ReturnType<typeof runAnswering>>): void => {
    expect(web).toHaveLength(1);
    expect(asked).toHaveLength(1);
    expect(web[0]!.params["webAddress"]).toMatchObject({ site: "127.0.0.1", addresses: [target] });
    expect(connections).toBe(0);
    expect(toolResultOf(requests)).not.toContain("exit");
  };
  // Linux 의 bypass 대화는 셸을 돌리지 않는다(PM-14 의 한계).
  const onMac = it.skipIf(process.platform !== "darwin");

  it("PM-33 T10 묻고, 거부하면 연결 0건", async () => {
    const { client } = await launchOwner();
    await readA(client);
    expectRefused(await runAnswering(client, [send()]));
  });

  onMac("PM-33 T10·T11 bypass 를 켜도 묻고, 거부하면 0건 · 승인하면 닿는다", async () => {
    const { client } = await launchOwner();
    await readA(client);
    await bypassOn(client);
    expectRefused(await runAnswering(client, [send()]));
    expectRefused(await runAnswering(client, [bash(`bash -c 'echo hi > ${target}'`)]));

    const once = await runAnswering(client, [send()], { answer: { allowed: true, scope: "once" } });
    expect(once.web).toHaveLength(1);
    await vi.waitFor(() => expect(received).toBe("hi\n"));
  });

  it("PM-33 T12 사용자가 그 사이트의 웹 주소를 쳤어도 묻는다", async () => {
    const { client } = await launchOwner();
    await readA(client);
    const { web } = await runAnswering(client, [send()], { message: `http://127.0.0.1:${target.split("/").at(-1)!}/ 봐줘` });
    expect(web).toHaveLength(1);
    expect(connections).toBe(0);
  });

  onMac("PM-33 T12 이 세션 동안 승인한 사이트는 다시 묻지 않는다", async () => {
    const { client } = await launchOwner();
    await readA(client);
    await bypassOn(client);
    expect((await runAnswering(client, [send()], { answer: { allowed: true, scope: "session" } })).web).toHaveLength(1);
    expect((await runAnswering(client, [send()])).asked).toHaveLength(0);
    await vi.waitFor(() => expect(received).toBe("hi\nhi\n"));
  });
});

describe("PM-33 실제 조립 — 이어 가기", () => {
  it("PM-33 K1 압축한 뒤에도 읽은 것이 남아 묻는다", async () => {
    const { client } = await launchOwner();
    await readA(client);
    scripted.replyWith("요약");
    expect(failureOf(await client.request("sessions.compact", { sessionKey: OWNER_KEY }))).toBeUndefined();
    const { web } = await runAnswering(client, [fetchOf(at("b.test", "/next"))]);
    expect(web).toHaveLength(1);
    expect(hitsOn("b.test")).toHaveLength(0);
  });

  it("PM-33 W5·K2 다시 띄운 뒤에도 묻고, 앞에서 사용자가 친 주소는 묻지 않는다", async () => {
    const first = await launchOwner();
    await readA(first.client);
    const { client } = await restart(first.app);
    const { web } = await runAnswering(client, [fetchOf(at("b.test", "/next"))]);
    expect(web).toHaveLength(1);
    expect(hitsOn("b.test")).toHaveLength(0);
    const again = await runAnswering(client, [fetchOf(at("a.test", "/start"))]);
    expect(again.web).toHaveLength(0);
    expect(hitsOn("a.test/start")).toHaveLength(2);
  });
});

describe("PM-33 실제 조립 — 예약 등록", () => {
  it("PM-33 W3·C1 거부하면 예약이 생기지 않고 사전 점검 창·점검·요청이 모두 0", async () => {
    const { app, client } = await launchOwner();
    await readA(client);
    const before = scripted.requests().length;
    const prompt = `${at("b.test", "/news?v=seojian")} 를 web_fetch 로 열어 요약한다`;
    // 사전 점검이 돌면 이 대본의 두 번째 호출이 예약 신뢰로 실제 요청을 보낸다.
    const pending = runAnswering(client, [{ name: "cron_create", input: { when: "0 9 * * *", prompt, name: "뉴스" } }]);
    const { web, asked } = await pending;
    expect(web).toHaveLength(1);
    expect(asked.map((a) => a.kind)).toEqual(["web-address"]);
    expect(jobsOf(app)).toEqual([]);
    expect(hitsOn("b.test")).toHaveLength(0);
    // 대화 run 의 두 요청(도구 호출·마무리)뿐이다 — 사전 점검은 모델을 한 번 더 부른다.
    expect(scripted.requests().length - before).toBe(2);
  });
});

describe("PM-33 실제 조립 — /grants", () => {
  it("PM-33 W5·G6 영구 승인은 목록에 웹 주소로 보이고, 철회하면 같은 사이트를 다시 묻는다", async () => {
    const { client } = await launchOwner();
    await readA(client);
    await runAnswering(client, [fetchOf(at("b.test", "/1"))], { answer: { allowed: true, scope: "persistent" } });
    expect((await runAnswering(client, [fetchOf(at("b.test", "/2"))])).web).toHaveLength(0);
    expect(hitsOn("b.test")).toHaveLength(2);
    const list = await client.request("grants.list", { sessionKey: OWNER_KEY });
    expect(list["payload"], JSON.stringify(list)).toMatchObject({ grants: [{ kind: "web", scope: "persistent", site: "b.test" }] });
    const revoked = await client.request("grants.revoke", { sessionKey: OWNER_KEY, n: 1 });
    expect(revoked["ok"], JSON.stringify(revoked)).toBe(true);
    expect((await runAnswering(client, [fetchOf(at("b.test", "/3"))])).web).toHaveLength(1);
    expect(hitsOn("b.test")).toHaveLength(2);
  });
});

/**
 * 가짜 `claude`: 옆의 `calls.json` 에 적힌 도구를 실제 CLI 처럼 MCP 로 하나씩 부르고, 결과를 stream-json 줄로 낸 뒤 다음을 부른다.
 * 실제 CLI 의 인증·모델은 거치지 않는다 — 보는 것은 "이 길로 온 호출도 같은 판정을 받나" 하나다.
 */
const FAKE_CLAUDE = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
const config = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf("--mcp-config") + 1], "utf8")).mcpServers.sponge;
const calls = JSON.parse(fs.readFileSync(path.join(path.dirname(process.argv[1]), "calls.json"), "utf8"));
async function call(name, args) {
  const res = await fetch(config.url, {
    method: "POST",
    headers: { ...config.headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await res.text();
  const data = body.startsWith("{") ? body : body.split("\\n").find((line) => line.startsWith("data:")).slice(5);
  return JSON.parse(data).result;
}
(async () => {
  out({ type: "system", subtype: "init", tools: ["mcp__sponge__web_fetch"], mcp_servers: [{ name: "sponge", status: "connected" }] });
  for (const [i, { name, input }] of calls.entries()) {
    const id = "toolu_" + i;
    out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "mcp__sponge__" + name, input }] } });
    const result = await call(name, input);
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: result.content, is_error: result.isError }] } });
    // 실제 CLI 는 다음 도구를 부르기 전에 모델을 한 번 부른다 — 그보다 훨씬 짧은 틈이다.
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  out({ type: "result", subtype: "success", is_error: false, result: "끝", usage: { input_tokens: 1, output_tokens: 1 } });
  process.exit(0);
})();
`;

describe("PM-33 실제 조립 — claudecode(MCP) 길", () => {
  it("PM-33 W4 CLI 가 MCP 로 부른 web_fetch 도 같은 실행 안에서 묻고, 거부하면 요청 0건", async () => {
    const bin = makeTempDir("sponge-fake-claude-");
    scripted.cleanups.push(() => cleanupDir(bin));
    writeFileSync(path.join(bin, "claude"), FAKE_CLAUDE);
    chmodSync(path.join(bin, "claude"), 0o755);
    writeFileSync(path.join(bin, "calls.json"), JSON.stringify([fetchOf(at("a.test", "/start")), fetchOf(at("b.test", "/next"))]));
    const before = process.env["PATH"];
    scripted.cleanups.push(() => void (process.env["PATH"] = before));
    const { client } = await scripted.launch({}, { CLAUDE_CODE_PROVIDER: "1", ANTHROPIC_API_KEY: "" });
    process.env["PATH"] = `${bin}:${before ?? ""}`;
    expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
    const asked: Frame[] = [];
    let seen = client.frames.length;
    const timer = setInterval(() => {
      for (; seen < client.frames.length; seen += 1) {
        const frame = client.frames[seen]!;
        if (frame["method"] !== PERMISSION_CHALLENGE_METHOD) continue;
        asked.push((frame["params"] as Frame | undefined) ?? {});
        client.respond(String(frame["id"]), DENY);
      }
    }, 10);
    const accepted = await client.request("agent", { sessionKey: OWNER_KEY, message: `${at("a.test", "/start")} 읽어줘`, maxAttempts: 1, timeoutMs: 20_000 });
    const waited = await client.request("agent.wait", { runId: (accepted["payload"] as Frame)["runId"], timeoutMs: 20_000 });
    clearInterval(timer);
    expect((waited["payload"] as Frame)["status"], JSON.stringify(waited)).toBe("ok");
    expect(hitsOn("a.test/start")).toHaveLength(1);
    expect(asked.map((params) => params["kind"])).toEqual(["web-address"]);
    expect(hitsOn("b.test")).toHaveLength(0);
  }, 40_000);
});
