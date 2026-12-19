/**
 * 연결 실패로 끝난 예약 회차의 재실행 **배선**(T-1974) — 실제 Gateway 조립을 띄워, 모델 호출의 연결 실패가 런타임 → 배달 → 스케줄러를
 * 거쳐 보류되고, 복귀 신호(Telegram 폴링 성공 · 컴퓨터의 주소)가 스케줄러에 닿아 같은 회차가 한 번 더 도는지 본다.
 *
 * 판정·기록·안내의 갈래는 단위 테스트가 지킨다(`scheduler-network-retry*`·`network-signal`·`run-delivery-network-retry`). 여기서는
 * 조립의 한 줄(신호 전달·배달 연결)이 빠지면 실패하는 것만 본다.
 *
 * 시간: 다시 실행은 실패 30초 뒤부터라 타이머와 시계를 가짜로 두고 건너뛴다. 소켓은 실제이고 `shouldAdvanceTime` 이 평소 시간을 흘린다.
 * `performance` 도 함께 바꾼다 — 실제로 두면 건너뛴 시간이 어긋나 잠들었던 것으로 읽힌다.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { CLI_MAIN_SESSION_REST, DEFAULT_PROJECT_ID, storeSessionKey } from "../../src/core/routing/session-key.js";
import { ProjectStore } from "../../src/platform/projects/store.js";
import type { Booted } from "../helpers/gateway-boot.js";
import { logsOf } from "../helpers/scripted-gateway.js";
import { DM, MODEL_REPLY, OWNER, telegramKey, useTelegramFakeGateway } from "../helpers/telegram-fake-gateway.js";

/** 소유자의 1:1 대화가 처음 보는 프로젝트 — 다른 프로젝트면 글 대신 보관 안내가 간다. */
const PROJECT = DEFAULT_PROJECT_ID;
const JOB_ID = "cron:outage-once";
const SEC = 1_000;
const CLI_KEY = storeSessionKey({ projectId: PROJECT, rest: CLI_MAIN_SESSION_REST });

const gw = useTelegramFakeGateway();
let lineIsDown = true;

beforeEach(() => {
  vi.useFakeTimers({
    shouldAdvanceTime: true,
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
  });
  lineIsDown = true;
  // 모델 호출만 끊는다 — 루프백(가짜 Bot API·WS)은 그대로다.
  const answering = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (lineIsDown && url.startsWith("https://")) return Promise.reject(new TypeError("fetch failed"));
    return answering(input, init);
  });
});
afterEach(() => {
  vi.useRealTimers();
});

/** 프로젝트와 이미 지난 1회성 예약을 심는다 — 기동하자마자 발화한다. */
function seed(channelType: "telegram" | "cli", sessionKey: string): void {
  const dataDir = process.env["SPONGE_DATA_DIR"]!;
  expect(new ProjectStore({ dataDir }).createProject({ name: PROJECT, tone: "concise." }).ok).toBe(true);
  const file = dataLayout(dataDir).projectState(PROJECT).cronFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const job = {
    id: JOB_ID,
    name: "끊김 확인",
    schedule: { kind: "at", at: new Date(Date.now() - 60 * SEC).toISOString() },
    message: "한 줄로 답해",
    sessionKey,
    origin: { channelType, sessionKey },
  };
  fs.writeFileSync(file, `${JSON.stringify({ version: 2, jobs: [job] }, null, 2)}\n`);
}

const starts = (app: Booted): number => logsOf(app, "cron.job.start").filter((e) => e["jobId"] === JOB_ID).length;

/** 로그가 나올 때까지 이벤트 루프를 돈다. 끝내 안 나오면 vitest 의 한도가 멈춘다. */
async function logged(app: Booted, event: string): Promise<void> {
  while (logsOf(app, event).length === 0) await vi.advanceTimersByTimeAsync(50);
}

describe("연결 실패 회차의 재실행 배선 (T-1974)", () => {
  it("G1·G2 연결 실패는 안내 없이 보류되고, Telegram 폴링이 성공하면 한 번 더 돌아 결과 하나만 온다", async () => {
    const t = await gw.launchTelegram({ prepare: () => seed("telegram", telegramKey(OWNER, PROJECT)) });
    await logged(t.app, "cron.retry.held");
    // 실패 뒤 45초가 지나도 근거가 없으면 돌지 않는다 — 기다림이 끝날 시간은 이미 지났다.
    await vi.advanceTimersByTimeAsync(45 * SEC);
    expect(starts(t.app)).toBe(1);
    expect(t.everythingTo(DM.chatId)).toEqual([]);

    lineIsDown = false;
    t.api.endPoll();
    await t.api.until("답을 받은 뒤의 다음 폴링", () => t.api.isPolling());
    await logged(t.app, "cron.retry.start");
    await logged(t.app, "cron.job.completed");
    expect(starts(t.app)).toBe(2);
    const told = t.everythingTo(DM.chatId);
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(MODEL_REPLY);
  });

  it("G3 Telegram 이 없으면 사라졌던 주소가 돌아온 것으로 알고 한 번 더 돈다", async () => {
    const address = { address: "192.168.0.10", netmask: "255.255.255.0", family: "IPv4", mac: "", internal: false, cidr: null } as const;
    const interfaces = vi.spyOn(os, "networkInterfaces").mockReturnValue({});
    const { app } = await gw.launch({ prepare: () => seed("cli", CLI_KEY) });
    await logged(app, "cron.retry.held");
    await vi.advanceTimersByTimeAsync(45 * SEC);
    expect(starts(app)).toBe(1);

    lineIsDown = false;
    interfaces.mockReturnValue({ en0: [address] });
    await logged(app, "cron.retry.start");
    await logged(app, "cron.job.completed");
    expect(starts(app)).toBe(2);
  });

  it("G1 끝내 돌아오지 않으면 보류했던 실패 안내가 대화에 한 번 온다", async () => {
    const t = await gw.launchTelegram({ prepare: () => seed("telegram", telegramKey(OWNER, PROJECT)) });
    await logged(t.app, "cron.retry.held");
    expect(t.everythingTo(DM.chatId)).toEqual([]);
    // 깨어 1시간을 기다려도 근거가 없으면 포기한다.
    for (let waited = 0; waited < 62; waited += 1) await vi.advanceTimersByTimeAsync(60 * SEC);
    await logged(t.app, "cron.job.completed");
    expect(logsOf(t.app, "cron.retry.given_up").map((e) => e["reason"])).toEqual(["waited-too-long"]);
    expect(starts(t.app)).toBe(1);
    const told = t.everythingTo(DM.chatId);
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("끊김 확인");
  });
});
