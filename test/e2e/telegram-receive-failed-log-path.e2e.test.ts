/**
 * T-1850 — Telegram 수신이 failed 로 굳었을 때의 소유자 알림이 가리키는 로그 파일이 **실제로 있고, 그 실패가 적힌 파일**이다.
 *
 * 실제 조립 + 진짜 grammy + 루프백 가짜 Bot API. 알림이 받는 로그 경로는 조립(`start.ts`)이 넘기므로 그 값을 주입하는
 * 단위 테스트(`receive-failed-notice.test.ts`)로는 볼 수 없다 — 여기서는 조립이 넘긴 경로를 Gateway 가 실제로 쓴 파일과 대조한다.
 *
 * - 두 실행 모드를 본다: 세션 모드(서비스 표식 없음)와 상시 모드(`GATEWAY_SERVICE_ENV` — 서비스 정의가 넣는 표식).
 *   Gateway 의 구조화 로그는 두 모드 모두 같은 파일로 가고, `daemon.log` 는 서비스 관리자가 stdout 을 받는 자리다.
 * - 재시작 간격(5초부터)은 기다리지 않는다: 어댑터를 감싸 재시작 정책만 "다시 시작하지 않음"으로 바꾼다 — 첫 409 에 바로 failed.
 *   알림을 만드는 쪽(조립이 넘긴 `onReceiveFailed`)은 그대로다.
 * - 창이 없으므로 알림은 기본 프로젝트의 보관함에 쌓인다(RFN-02) — 그 프로젝트를 기동 전에 만들어 두고, 보관함에서 문구를 읽는다.
 * - 기록은 조립에 기록 sink 를 넘기지 않고(`fileLog`) 운영처럼 gateway.log 로만 보낸다.
 */
import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { GATEWAY_SERVICE_ENV, GATEWAY_SERVICE_ENV_VALUE } from "../../src/core/daemon/service-definition.js";
import { DEFAULT_PROJECT_ID } from "../../src/core/routing/session-key.js";
import { gatewayText } from "../../src/entrypoints/gateway/gateway-text.js";
import { getDefaultGatewayLogPath } from "../../src/platform/config/default-paths.js";
import { ProjectStore } from "../../src/platform/projects/store.js";
import { TELEGRAM_ERRORS } from "../helpers/fake-telegram-api.js";
import { useTelegramFakeGateway } from "../helpers/telegram-fake-gateway.js";

vi.mock("../../src/adapters/channels/telegram/adapter.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/adapters/channels/telegram/adapter.js")>();
  class NoRestartAdapter extends real.TelegramChannelAdapter {
    constructor(options: ConstructorParameters<typeof real.TelegramChannelAdapter>[0]) {
      super({ ...options, pollingRestart: { maxRestarts: 0, baseDelayMs: 1, maxDelayMs: 1 } });
    }
  }
  return { ...real, TelegramChannelAdapter: NoRestartAdapter };
});

const gw = useTelegramFakeGateway();

/** 문구 함수에 표식을 넣어 만든 줄에서 경로 자리를 정규식으로 바꾼다 — 문구를 이 파일에 옮겨 적지 않는다. */
function pathIn(line: string): string | undefined {
  const marker = "\u0000PATH\u0000";
  const [before, after] = gatewayText("ko").channelReceiveFailed("Telegram", marker).split(marker) as [string, string];
  const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escape(before)}(.+)${escape(after)}$`).exec(line)?.[1];
}

type Seen = { readonly dataDir: string; readonly logPath: string; readonly statusLogPath: string };

/** 첫 409 로 failed 가 되게 띄우고, 보관함의 알림에서 경로를 뽑는다. */
async function failAndReadNotice(serviceMode: boolean): Promise<Seen> {
  let statusLogPath = "";
  const t = await gw.launchTelegram({
    createAlpha: false,
    waitForPolling: false,
    boot: {
      fileLog: true,
      prepare: () => {
        if (serviceMode) vi.stubEnv(GATEWAY_SERVICE_ENV, GATEWAY_SERVICE_ENV_VALUE);
        // 보관함은 있는 프로젝트에만 쌓인다 — 기본 프로젝트를 기동 전에 만들어 둔다.
        const dataDir = process.env["SPONGE_DATA_DIR"];
        if (dataDir === undefined) throw new Error("SPONGE_DATA_DIR is not set");
        expect(new ProjectStore({ dataDir }).createProject({ name: DEFAULT_PROJECT_ID, tone: "concise and natural." }).ok).toBe(true);
        // `sponge gateway status` 가 같은 데이터 폴더에서 폴링 경고에 쓰는 로그 경로(`gatewayLogPath` 기본값).
        statusLogPath = getDefaultGatewayLogPath();
      },
    },
    beforeLaunch: (api) => api.fail("getUpdates", { with: TELEGRAM_ERRORS.conflict }),
  });
  const { dataDir } = t.app;
  const inboxFile = dataLayout(dataDir).projectState(DEFAULT_PROJECT_ID).missedInboxFile;
  const notice = await vi.waitFor(
    () => {
      const inbox = JSON.parse(fs.readFileSync(inboxFile, "utf-8")) as { items: Array<{ kind: string; text?: string }> };
      const item = inbox.items.find((i) => i.kind === "notice" && i.text !== undefined && pathIn(i.text) !== undefined);
      if (!item?.text) throw new Error("보관함에 폴링 멈춤 알림이 아직 없다");
      return item.text;
    },
    { timeout: 20_000, interval: 50 },
  );
  const logPath = pathIn(notice);
  expect(logPath, "① 알림 문구에 로그 경로가 있다").toBeDefined();
  // 실패는 알림보다 먼저 로그에 적힌다 — 파일 sink 의 쓰기가 끝날 때까지만 기다린다.
  await vi.waitFor(
    () => {
      expect(fs.readFileSync(logPath!, "utf-8")).toContain("telegram.polling.failed");
    },
    { timeout: 10_000, interval: 50 },
  );
  return { dataDir, logPath: logPath!, statusLogPath };
}

describe("폴링 멈춤 알림의 로그 경로 (T-1850)", () => {
  it("RFN-05 세션 모드 — 알림이 가리킨 파일은 Gateway 로그이고 실패가 적혀 있다. daemon.log 는 없다", async () => {
    const seen = await failAndReadNotice(false);
    const layout = dataLayout(seen.dataDir);
    expect(seen.logPath, "② 알림 경로는 Gateway 로그").toBe(layout.gatewayLogFile);
    expect(fs.existsSync(seen.logPath), "③ 가리킨 파일이 있다").toBe(true);
    // ④ 는 failAndReadNotice 의 대기 — 가리킨 파일에 telegram.polling.failed 가 있다.
    expect(fs.existsSync(layout.daemonLogFile), "⑤ 세션 모드에는 daemon.log 가 없다").toBe(false);
    expect(seen.logPath, "status 폴링 경고와 같은 파일").toBe(seen.statusLogPath);
  });

  it("RFN-06 상시 모드 — 알림이 가리킨 파일은 같은 Gateway 로그이고 실패가 적혀 있으며, status 폴링 경고와 같은 파일이다", async () => {
    const seen = await failAndReadNotice(true);
    const layout = dataLayout(seen.dataDir);
    expect(seen.logPath, "② 알림 경로는 Gateway 로그").toBe(layout.gatewayLogFile);
    expect(fs.existsSync(seen.logPath), "③ 가리킨 파일이 있다").toBe(true);
    expect(seen.logPath, "⑥ status 폴링 경고와 같은 파일").toBe(seen.statusLogPath);
  });
});
