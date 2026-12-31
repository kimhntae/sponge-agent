/**
 * T-2430 E2·F2·H1·H2·H11 — 비밀 값 저장소가 실제 조립에서 도는지. 자리는 늘 전용 파일이고(`secrets.store: "file"`), 못 읽음은
 * 값 파일을 깨뜨려 만든다 — 실제 키체인에는 닿지 않는다(실행기 대역이 불리면 실패한다). 바깥 요청은 `fetch` 대역이 받는다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type MockInstance } from "vitest";
import { runtimeText } from "../../src/app/agent/runtime-text.js";
import { secretText } from "../../src/core/secrets/secret-text.js";
import { getDefaultConfigPath, getDefaultDataLayout } from "../../src/platform/config/default-paths.js";
import { needsSetup } from "../../src/platform/config/wizard-config-store.js";
import { openStoredSecrets } from "../../src/platform/secrets/open-stored-secrets.js";
import { boot, connectClient, type Booted, type Frame } from "../helpers/gateway-boot.js";

const LOCAL_URL = /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/;
const KEY = "FAKE-SECRET-gateway";
const noKeychain = async (): Promise<never> => {
  throw new Error("the keychain must not be asked in this test");
};

/** Anthropic 으로 나간 요청의 키 머리말. 모든 바깥 요청은 401 로 답한다. */
const sentKeys: string[] = [];
let fetchSpy: MockInstance<typeof fetch>;
beforeAll(() => {
  const realFetch = globalThis.fetch;
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (LOCAL_URL.test(url)) return realFetch(input, init);
    if (url.endsWith("/v1/messages")) sentKeys.push(new Headers(init?.headers).get("x-api-key") ?? "");
    return new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "x" } }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  });
});
afterAll(() => fetchSpy.mockRestore());

let app: Booted | undefined;
let client: Awaited<ReturnType<typeof connectClient>> | undefined;
afterEach(async () => {
  client?.close();
  client = undefined;
  if (app) {
    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
    app.cleanup();
  }
  app = undefined;
  sentKeys.length = 0;
});

function writeConfig(config: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(getDefaultConfigPath()), { recursive: true });
  fs.writeFileSync(getDefaultConfigPath(), JSON.stringify(config));
}
const save = (value: string) =>
  openStoredSecrets({ layout: getDefaultDataLayout(), runSecurity: noKeychain }).save(
    { name: "provider.anthropic", alias: "default" },
    value,
    "file",
  );

async function notices(): Promise<string> {
  const status = await client!.request("status");
  return JSON.stringify((status["payload"] as Frame)["notices"] ?? []);
}

async function runError(): Promise<string> {
  const attached = await client!.request("session.init", { cwd: "/tmp" });
  const sessionKey = String((attached["payload"] as Frame)["sessionKey"]);
  const accepted = await client!.request("agent", { sessionKey, message: "hi", maxAttempts: 1, timeoutMs: 15_000 });
  const waited = await client!.request("agent.wait", { runId: (accepted["payload"] as Frame)["runId"], timeoutMs: 15_000 });
  return String((waited["payload"] as Frame)["error"]);
}

describe("비밀 값 저장소 — 실제 조립 (T-2430)", () => {
  it("H1·H2·F2·G1 값 파일이 깨져도 뜨고 푸는 법을 말하며, 고치면 다시 띄우지 않고 그 값을 쓴다", { timeout: 60_000 }, async () => {
    const config = { secrets: { store: "file" }, defaultModel: "claude-sonnet-5-6", providers: { anthropic: { enabled: true } } };
    const whole = JSON.stringify({ version: 1, values: [{ name: "provider.anthropic", alias: "default", value: KEY }] });
    app = await boot({}, {
      prepare: () => {
        writeConfig(config);
        const again = getDefaultDataLayout();
        fs.mkdirSync(again.stateDir, { recursive: true });
        fs.writeFileSync(again.secretValuesFile, "{ broken FAKE-SECRET", { mode: 0o600 });
        fs.writeFileSync(
          again.secretListFile,
          JSON.stringify({ version: 1, secrets: [{ name: "provider.anthropic", alias: "default", place: "file", savedAt: "2026-12-29T00:00:00.000Z" }] }),
        );
      },
      runSecurity: noKeychain,
    });
    client = await connectClient(app.port);
    const broken = await notices();
    expect(broken).toContain("provider.anthropic");
    expect(broken).toContain("sponge secret list");
    expect(broken).not.toContain("FAKE-SECRET");
    expect(await needsSetup(getDefaultConfigPath(), openStoredSecrets({ layout: getDefaultDataLayout(), runSecurity: noKeychain }))).toBe(false);
    expect(await runError()).toContain(runtimeText("ko").keyUnreadable("Anthropic"));
    expect(sentKeys).toEqual([]);

    fs.writeFileSync(getDefaultDataLayout().secretValuesFile, whole, { mode: 0o600 });
    await runError();
    expect([...new Set(sentKeys)]).toEqual([KEY]);
    expect(await notices()).toBe("[]");

    // 도는 중에 다시 넣은 키도 다음 요청부터 쓰인다.
    expect((await save(`${KEY}-2`)).ok).toBe(true);
    sentKeys.length = 0;
    await runError();
    expect([...new Set(sentKeys)]).toEqual([`${KEY}-2`]);
    expect(JSON.stringify(app.logs())).not.toContain(KEY);
  });

  it("H11 저장소와 설정에 다 있으면 저장소의 값을 쓰고, 설정의 키가 쓰이지 않는다고 말한다", { timeout: 30_000 }, async () => {
    app = await boot({}, {
      prepare: () => {
        writeConfig({ secrets: { store: "file" }, providers: { anthropic: { apiKey: "FAKE-SECRET-old" } } });
        const layout = getDefaultDataLayout();
        fs.mkdirSync(layout.stateDir, { recursive: true });
        const item = { name: "provider.anthropic", alias: "default" };
        fs.writeFileSync(layout.secretValuesFile, JSON.stringify({ version: 1, values: [{ ...item, value: KEY }] }), { mode: 0o600 });
        fs.writeFileSync(layout.secretListFile, JSON.stringify({ version: 1, secrets: [{ ...item, place: "file", savedAt: "2026-12-29T00:00:00.000Z" }] }));
      },
      runSecurity: noKeychain,
    });
    client = await connectClient(app.port);
    await runError();
    expect([...new Set(sentKeys)]).toEqual([KEY]);
    expect(app.logs().map((line) => line.event)).toEqual(expect.arrayContaining(["secrets.kept_in_file", "secrets.config_value_unused"]));
    const said = JSON.parse(await notices()) as { text: string }[];
    expect(said.map((n) => n.text)).toEqual([secretText("ko").status.configUnused("provider.anthropic", getDefaultConfigPath())]);
    writeConfig({ secrets: { store: "file" } });
    expect(await notices()).toBe("[]");
  });

  it("E2 저장소를 쓰지 않으면 새 파일도 알림도 없고 설정 파일은 그대로이며, 로그만 평문 키의 이름을 말한다 (T-2433)", { timeout: 30_000 }, async () => {
    let before = "";
    app = await boot({}, {
      prepare: () => {
        writeConfig({ providers: { anthropic: { apiKey: KEY } } });
        before = fs.readFileSync(getDefaultConfigPath(), "utf-8");
      },
      runSecurity: noKeychain,
    });
    client = await connectClient(app.port);
    await runError();
    expect([...new Set(sentKeys)]).toEqual([KEY]);
    expect(await notices()).toBe("[]");
    const layout = getDefaultDataLayout();
    expect([layout.secretListFile, layout.secretValuesFile].filter((file) => fs.existsSync(file))).toEqual([]);
    expect(fs.readFileSync(getDefaultConfigPath(), "utf-8")).toBe(before);
    const said = app.logs().filter((line) => line.event.startsWith("secrets."));
    expect(said.map((line) => line.event)).toEqual(["secrets.config_value_plain"]);
    expect(JSON.stringify(said)).toContain("provider.anthropic");
    expect(JSON.stringify(app.logs())).not.toContain(KEY);
  });
});
