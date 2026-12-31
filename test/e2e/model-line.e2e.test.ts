/**
 * 모델 이름 줄의 **배선** — 실제 Gateway 를 지나 이번 사용자 메시지 앞에만 실리고 기록에는 남지 않으며, 대체 시도에는 그 시도의
 * 이름이 간다 (T-2402, run 20261228_telegram-model-command-2 §5 AM-E1~E3).
 *
 * 기대하는 이름은 그 시도의 `agent.run.attempt_started` 로그에서 읽는다 — 상태줄·대체 알림이 보여 주는 값과 같다.
 * 실제 모델이 그 이름으로 답하는지는 통합 TC 의 몫이다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { renderModelLine, renderTodayLine } from "../../src/core/projects/base-prompt.js";
import { ProjectStore } from "../../src/platform/projects/store.js";
import type { Booted, Frame } from "../helpers/gateway-boot.js";
import { realPrompts } from "../helpers/prompt-templates.js";
import { GROUP_KEY, OWNER_KEY, logsOf, systemOf, useScriptedGateway, type MessagesRequest } from "../helpers/scripted-gateway.js";

const { launch, run, failNext, requests } = useScriptedGateway();
const count = (text: string, needle: string): number => text.split(needle).length - 1;
const lineOf = (model: string): string => renderModelLine(realPrompts().base, model);
const attemptedModels = (app: Booted): string[] => logsOf(app, "agent.run.attempt_started").map((entry) => String(entry["model"]));

function textOf(message: unknown): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((part) => (part as { text?: string }).text ?? "").join("\n") : "";
}

function readAll(dir: string, suffix: string): string {
  if (!fs.existsSync(dir)) return "";
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(suffix))
    .map((name) => fs.readFileSync(path.join(dir, name), "utf8"))
    .join("\n");
}

/** 줄이 이번 메시지의 `<project_context>` 안에만 한 번 있다 — 지난 메시지와 system 에는 없다. */
function expectOnlyInThisTurn(request: MessagesRequest | undefined, line: string): void {
  const messages = (request?.messages ?? []).map(textOf);
  const last = messages.at(-1) ?? "";
  expect(count(systemOf(request), line)).toBe(0);
  expect(count(messages.slice(0, -1).join("\n"), line)).toBe(0);
  expect(count(last, line)).toBe(1);
  expect(count(last.slice(last.indexOf("<project_context>"), last.indexOf("</project_context>")), line)).toBe(1);
}

describe("모델 이름 줄이 모델에 닿는다 (T-2402)", () => {
  it.each([
    ["소유자", OWNER_KEY, true],
    ["그룹", GROUP_KEY, false],
  ] as const)("AM-E1 %s — 둘째 요청에서도 이번 메시지 앞에만 한 번 있고, transcript 와 일지에는 없다", async (_label, sessionKey, logged) => {
    const { app, client } = await launch();
    expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
    const first = (await run(client, sessionKey, [], { message: "첫째 사용자 글" })).at(-1);
    const second = (await run(client, sessionKey, [], { message: "둘째 사용자 글" })).at(-1);
    const [model] = attemptedModels(app);
    expect(model).toMatch(/^claude-/);
    const line = lineOf(model!);

    expect((second?.messages ?? []).map(textOf).slice(0, -1).join("\n")).toContain("첫째 사용자 글");
    expectOnlyInThisTurn(first, line);
    expectOnlyInThisTurn(second, line);
    expect(systemOf(second)).toBe(systemOf(first));

    const transcripts = readAll(path.join(app.dataDir, "state", "projects", "alpha", "sessions"), ".jsonl");
    expect(transcripts).toContain("둘째 사용자 글");
    expect(count(transcripts, line)).toBe(0);
    if (!logged) return;
    const logsDir = path.join(app.dataDir, "projects", "alpha", "memory", "logs");
    await vi.waitFor(() => expect(readAll(logsDir, ".md")).toContain("둘째 사용자 글"), { timeout: 5_000 });
    expect(count(readAll(logsDir, ".md"), line)).toBe(0);
  });

  it("AM-E2 늦게 도는 예약은 오늘 줄 없이 모델 줄만 한 번 받는다", async () => {
    const todayLine = (): string =>
      renderTodayLine(realPrompts().base, { atMs: Date.now(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    const before = todayLine();
    const { app } = await launch({
      prepare: () => {
        const dataDir = process.env["SPONGE_DATA_DIR"]!;
        expect(new ProjectStore({ dataDir }).createProject({ name: "beta", tone: "concise." }).ok).toBe(true);
        const file = dataLayout(dataDir).projectState("beta").cronFile;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const sessionKey = "project:beta:cli:main";
        const job = {
          id: "cron:late",
          name: "이름 확인",
          schedule: { kind: "at", at: new Date(Date.now() - 10 * 60_000).toISOString() },
          message: "예약이 시킨 글",
          sessionKey,
          origin: { channelType: "cli", sessionKey },
        };
        fs.writeFileSync(file, `${JSON.stringify({ version: 2, jobs: [job] }, null, 2)}\n`);
      },
    });
    const sessions = path.join(app.dataDir, "state", "projects", "beta", "sessions");
    await vi.waitFor(() => expect(readAll(sessions, ".jsonl")).toContain("끝"), { timeout: 10_000 });
    const request = requests().find((one) => JSON.stringify(one.messages).includes("예약이 시킨 글"));
    const line = lineOf(attemptedModels(app)[0]!);
    expectOnlyInThisTurn(request, line);
    const all = [systemOf(request), ...(request?.messages ?? []).map(textOf)].join("\n");
    for (const day of new Set([before, todayLine()])) expect(count(all, day)).toBe(0);
    expect(count(readAll(sessions, ".jsonl"), line)).toBe(0);
  });

  it("AM-E3 첫 후보가 실패하면 둘째 후보가 받는 요청에는 둘째 이름만 있다", async () => {
    const { app, client } = await launch();
    failNext();
    const accepted = await client.request("agent", { sessionKey: OWNER_KEY, message: "hi", maxAttempts: 2, timeoutMs: 30_000 });
    const { runId } = accepted["payload"] as Frame;
    const waited = await client.request("agent.wait", { runId, timeoutMs: 30_000 });
    expect((waited["payload"] as Frame)["status"]).toBe("ok");

    const [first, second, ...rest] = attemptedModels(app);
    expect(rest).toEqual([]);
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    expect(requests()).toHaveLength(2);
    expectOnlyInThisTurn(requests()[0], lineOf(first!));
    expectOnlyInThisTurn(requests()[1], lineOf(second!));
    expect(count(JSON.stringify(requests()[1]), lineOf(first!))).toBe(0);
  });
});
