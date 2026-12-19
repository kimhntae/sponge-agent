/**
 * 세션 모드 Gateway 의 상주·종료 판정 **배선** — 실제 조립을 띄우고 모델만 대본으로 바꿔, CLI 가 나간 뒤에도 실행 중인 run·남은
 * 예약이 Gateway 를 붙들고, 그것이 끝나면 CLI 없이 꺼지는지 본다(옛 통합 TC-DAEMON-17·TC-DAEMON-19 의 판정).
 *
 * 판정 함수는 `idle-policy.test.ts`, 재판정 훅의 배선은 `idle-recheck-wiring.test.ts`(V-27~V-30), 첫 예약 안내 문구는
 * `registration-notice.test.ts` 가 본다. 여기는 실제 bash run·실제 `cron_create` 가 그 경로를 끝까지 타는지 — 응답 저장과
 * 종료 코드까지. 실제 프로세스가 포트를 놓는 것(`lsof`)은 종료 절차 호출(`exits`)로 대신 본다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PERMISSION_CHALLENGE_METHOD } from "../../src/contracts/gateway/payloads.js";
import { gatewayText } from "../../src/entrypoints/gateway/gateway-text.js";
import { OWNER_KEY, logsOf, useScriptedGateway, type ScriptedClient } from "../helpers/scripted-gateway.js";
import { failureOf, type Booted, type Frame } from "../helpers/gateway-boot.js";

const { launch, queue, requests, run } = useScriptedGateway();

/** The scripted model's answer when its script is empty. */
const REPLY = "끝";

async function until<T>(what: string, probe: () => T | undefined | false, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`기다림 초과: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const keptAlive = (app: Booted): string[][] => logsOf(app, "gateway.idle.kept-alive").map((entry) => entry["reasons"] as string[]);
const shutdowns = (app: Booted) => logsOf(app, "gateway.shutdown");
const confirmFrames = (client: ScriptedClient): Frame[] =>
  client.frames.filter((frame) => frame["method"] === PERMISSION_CHALLENGE_METHOD);

function transcripts(dataDir: string): string {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".jsonl")) found.push(fs.readFileSync(full, "utf-8"));
    }
  };
  walk(dataDir);
  return found.join("\n");
}

async function submit(client: ScriptedClient, message: string): Promise<string> {
  const accepted = await client.request("agent", { sessionKey: OWNER_KEY, message, maxAttempts: 1, timeoutMs: 60_000 });
  expect(failureOf(accepted), "agent").toBeUndefined();
  return String((accepted["payload"] as Frame)["runId"]);
}

describe("세션 모드 상주·종료 (옛 TC-DAEMON-17·19)", () => {
  it("V-27 실행 중인 run 은 CLI 가 나가도 끝까지 돌고 응답이 저장된 뒤, 그 run 의 종료 재판정으로 꺼진다", async () => {
    const { app, client } = await launch();
    expect(failureOf(await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))).toBeUndefined();
    queue([{ name: "bash", input: { command: "sleep 2" } }]);
    await submit(client, "sleep 2 를 돌리고 답해 줘");
    await until("bash 가 시작됐다", () => logsOf(app, "bash.exec.start").length > 0);

    client.close();
    // The run holds the gateway: the close is judged, the run is a reason, nothing exits.
    await until("연결 종료 판정", () => keptAlive(app).some((reasons) => reasons.includes("run")));
    expect(app.exits).toEqual([]);

    await until("종료 절차", () => app.exits.length > 0, 30_000).catch((error: unknown) => {
      const trail = app.logs().filter((entry) => /^(gateway\.(idle|shutdown)|run\.|bash\.exec)/.test(String(entry.event)));
      throw new Error(`${String(error)} — ${JSON.stringify(trail)}`);
    });
    expect(app.exits).toEqual([0]);
    expect(shutdowns(app)).toHaveLength(1);
    expect(shutdowns(app)[0]).toMatchObject({ reason: "idle", trigger: "run-ended" });
    // The run's final answer was saved before the gateway went down.
    expect(transcripts(app.dataDir)).toContain(REPLY);
  });

  it("V-28 D6 첫 1회성 예약만 안내가 모델·화면 양쪽에 한 번 가고, CLI 없이 예약 시각까지 남았다가 마지막 예약이 끝나면 꺼진다", async () => {
    const { app, client } = await launch();
    expect(failureOf(await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))).toBeUndefined();
    const forUser = gatewayText("ko").sessionModeCronNotice;
    const forModel = gatewayText("en").sessionModeCronNotice;
    const at = (seconds: number): string => new Date(Date.now() + seconds * 1000).toISOString();

    // Each registration asks first whether to skip the pre-check (T-079); refusing — "check, then register" — ends the run.
    // The run is started first and only finishes after the choice window is answered; `run` judges that it completed.
    const schedule = async (when: string, prompt: string): Promise<string> => {
      const seen = confirmFrames(client).length;
      const pending = run(client, OWNER_KEY, [{ name: "cron_create", input: { when, prompt } }], { message: "예약을 하나 걸어 줘" });
      const challenge = await until("점검 선택 창", () => confirmFrames(client)[seen]);
      client.respond(String(challenge["id"]), { allowed: false });
      const sent = await pending;
      // The tool result the model got back for this registration — the last message only, since the session's history
      // (an earlier registration's result) rides along in every later request.
      return JSON.stringify(
        sent
          .map((request) => request.messages.at(-1))
          .filter((message) => JSON.stringify(message).includes("tool_result")),
      );
    };

    const first = await schedule(at(20), "ping-19");
    expect(first).toContain("tool_result");
    expect(first).toContain(forModel);

    const second = await schedule(at(28), "ping-19b");
    expect(second).toContain("tool_result");
    expect(second).not.toContain(forModel);
    // The user sees the notice exactly once — on the first schedule only.
    expect(JSON.stringify(client.frames).split(forUser).length - 1).toBe(1);

    const closedAt = requests().length;
    client.close();
    await until("연결 종료 판정", () => keptAlive(app).some((reasons) => reasons.includes("cron")));
    expect(app.exits).toEqual([]);

    await until("두 예약이 끝나고 종료", () => app.exits.length > 0, 70_000);
    expect(app.exits).toEqual([0]);
    expect(shutdowns(app)).toHaveLength(1);
    expect(shutdowns(app)[0]).toMatchObject({ reason: "idle" });
    // Both scheduled runs fired with no CLI attached and reached the model before the gateway went down.
    const prompts = JSON.stringify(requests().slice(closedAt));
    expect(prompts).toContain("ping-19");
    expect(prompts).toContain("ping-19b");
  });
});
