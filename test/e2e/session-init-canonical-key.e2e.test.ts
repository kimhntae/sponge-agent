/**
 * `session.init` 은 요청 키를 정규화한 store 키로 붙는다 (T-207 1단계).
 *
 * run 은 정규화된 키로 세션을 찾는다. attach 가 클라이언트의 표기 그대로 owner 를 적으면, 비정규 키
 * (`project:Daily:cli:…`)로 붙은 소유자 연결이 그 키로 보낸 run 에서 owner 가 아니게 된다.
 *
 * 관측: 실제 조립을 가짜 Anthropic 키로 띄우고 `fetch` 를 대역으로 바꿔, run 이 provider 에 보낸 요청의
 * 도구 목록을 본다 — 도구 노출은 run 이 계산한 신뢰(`exposedRegistryFor`)로 정해지므로, attach 기록이 아니라
 * run 이 실제로 받은 신뢰가 드러난다. 같은 소유자 연결이 정규 키로 붙은 run 과 같아야 한다.
 */
import { afterAll, beforeAll, describe, expect, it, vi, type MockInstance } from "vitest";
import { chatIdToSessionKey } from "../../src/adapters/channels/telegram/session-key.js";
import { runtimeText } from "../../src/app/agent/runtime-text.js";
import { normalizeStoreSessionKey } from "../../src/core/routing/session-key.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { boot, connectClient, type Booted, type Frame } from "../helpers/gateway-boot.js";
import { assertRunEndedAs } from "../helpers/scripted-gateway-diagnostics.js";

const LOCAL_URL = /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/;
const RUN_TIMEOUT = { timeout: 20_000 };

/** Anthropic 요청 본문에 실린 도구 이름 — 요청 하나당 한 줄. */
const toolLists: string[][] = [];
let fetchSpy: MockInstance<typeof fetch>;

type Client = Awaited<ReturnType<typeof connectClient>>;

async function init(client: Client, sessionKey?: string): Promise<Frame> {
  const params = sessionKey === undefined ? { cwd: "/tmp" } : { sessionKey, cwd: "/tmp" };
  return (await client.request("session.init", params))["payload"] as Frame;
}

/** run 하나를 돌리고, 그 run 이 provider 에 보낸 도구 이름 목록을 돌려준다. */
async function toolsOfRun(app: Booted, client: Client, sessionKey: string): Promise<string[]> {
  const before = toolLists.length;
  const accepted = await client.request("agent", { sessionKey, message: "hi", maxAttempts: 1, timeoutMs: 15_000 });
  const runId = (accepted["payload"] as Frame)["runId"];
  const waited = await client.request("agent.wait", { runId, timeoutMs: 15_000 });
  // The fetch double answers Anthropic with 401, so the run ends in an error on purpose — this file reads the tool list the
  // run sent, not its outcome. Pinning the outcome makes a run that stalls or fails for another reason fail here instead.
  assertRunEndedAs(
    { runId: String(runId), waited, judgedAt: new Date().toISOString(), logSources: [() => app.logs()] },
    { status: "error", errorIncludes: runtimeText("ko").authRefused({ kind: "key", provider: "Anthropic" }) },
  );
  expect(toolLists.length).toBeGreaterThan(before);
  return toolLists[before]!;
}

describe("session.init — 비정규 키도 정규 store 키로 붙는다 (T-207)", () => {
  let app: Booted;
  let client: Client;

  beforeAll(async () => {
    const realFetch = globalThis.fetch;
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (LOCAL_URL.test(url)) return realFetch(input, init);
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { tools?: Array<{ name: string }> }) : {};
      toolLists.push((body.tools ?? []).map((tool) => tool.name).sort());
      return new Response(
        JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    });
    app = await boot({ ANTHROPIC_API_KEY: "sk-ant-fake" });
    client = await connectClient(app.port);
    // 키 없이 한 번 붙어 기본 프로젝트(daily)를 만든다. 아래 케이스는 이 키(cli:main)와 겹치지 않는 rest 를 쓴다.
    await init(client);
  });

  afterAll(async () => {
    client.close();
    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
    app.cleanup();
    fetchSpy.mockRestore();
  });

  it("T3 비정규 키로 init 한 소유자 연결은 그 키로 보낸 run 에서 정규 키로 붙은 run 과 같은 신뢰를 받는다", RUN_TIMEOUT, async () => {
    const odd = "project:Daily:cli:T207a";
    expect((await init(client, odd))["ok"]).toBe(true);
    const oddTools = await toolsOfRun(app, client, odd);

    const canonical = "project:daily:cli:t207b";
    expect((await init(client, canonical))["ok"]).toBe(true);
    const canonicalTools = await toolsOfRun(app, client, canonical);

    expect(canonicalTools.length).toBeGreaterThan(0);
    expect(oddTools).toEqual(canonicalTools);
  });

  it("T4 응답·로그·작업 폴더는 정규 키 하나를 쓴다", async () => {
    const odd = "project:Daily:cli:T207c";
    const canonical = normalizeStoreSessionKey(odd);
    expect(canonical).not.toBe(odd);
    const attached = await init(client, odd);
    expect(attached["sessionKey"]).toBe(canonical);
    expect(attached["trust"]).toEqual({ reach: "owner-only", trust: "live-owner" });
    expect(attached["workspaceDir"]).toBe(dataLayout(app.dataDir).projectHome("daily"));
    const logged = app.logs().filter((entry) => entry.event === "gateway.session.init");
    expect(logged.at(-1)?.["sessionKey"]).toBe(canonical);
  });

  it("T5 PM-14 PM-16 비정규 표기의 Telegram 키도 정규 표기와 똑같이 거부되고 경고 한 건을 남긴다", async () => {
    const canonical = chatIdToSessionKey(70707, "daily");
    const odd = canonical.replace("project:daily:", "project:DAILY:");
    expect(normalizeStoreSessionKey(odd)).toBe(canonical);
    const warnings = (): number =>
      app.logs().filter((entry) => entry.event === "gateway.session.init.channel_owned_key").length;

    const before = warnings();
    const rejectedCanonical = await init(client, canonical);
    const rejectedOdd = await init(client, odd);
    expect(rejectedCanonical["ok"]).toBe(false);
    expect(rejectedOdd).toEqual(rejectedCanonical);
    expect(warnings()).toBe(before + 2);
  });

  it("T6 PM-14 PM-16 비정규 표기의 cron 키로 붙어도 신뢰가 넓어지지 않는다 — 정규 표기와 같은 응답", async () => {
    const canonical = "project:daily:cron:t207-job";
    const odd = "project:Daily:Cron:T207-job";
    expect(normalizeStoreSessionKey(odd)).toBe(canonical);
    const viaCanonical = await init(client, canonical);
    const viaOdd = await init(client, odd);
    expect(viaOdd["ok"]).toBe(viaCanonical["ok"]);
    expect(viaOdd["trust"]).toEqual(viaCanonical["trust"]);
    if (viaCanonical["ok"] === true) expect(viaCanonical["trust"]).not.toEqual({ reach: "owner-only", trust: "live-owner" });

    const bypassCanonical = await client.request("bypass.set", { sessionKey: canonical, on: true });
    const bypassOdd = await client.request("bypass.set", { sessionKey: odd, on: true });
    expect(bypassOdd["ok"]).toBe(bypassCanonical["ok"]);
    expect((bypassOdd["payload"] as Frame | undefined)?.["ok"]).toBe((bypassCanonical["payload"] as Frame | undefined)?.["ok"]);
  });
});
