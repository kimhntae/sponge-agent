/**
 * E-기동 — Gateway 가 뜨는 순간의 상태를 실제 조립 + 진짜 grammy + 루프백 가짜 Bot API + 대본 모델로 본다(T-1788).
 *
 * 밀린 업데이트·실패 응답·깨진 파일은 기동할 때 한 번만 읽히므로 조건마다 Gateway 를 따로 띄운다(한 Gateway 에서 파일을
 * 바꿔 가며 보면 기동 때만 읽는 경로를 지나지 않는다). 같은 기동에서 볼 수 있는 줄은 한 `it` 에 묶었다 — 기동 6번.
 *
 * - 409·송신 실패는 가짜 서버에 주입한 응답이다. 테스트는 그 응답을 **받은 뒤 우리 코드가 하는 일**만 본다.
 * - 폴링 재시작 간격(5초)과 보관분 다시 보내기(30초)는 기다리지 않는다 — 그 뒤에만 보이는 것은 이 파일이 보지 않는다.
 * - 화면 문장(`sponge gateway status`·`sponge chat` 접속 안내·`sponge doctor`)은 실제 Gateway 의 `status` 응답과 실제 데이터
 *   폴더로 명령 함수를 직접 불러 만든다. 별도 프로세스의 `sponge` 는 띄우지 않는다.
 * - 기대 문장은 심은 파일의 경로로 문구 함수를 불러 만든다. Gateway 가 고른 목록을 되받아 쓰지 않는다.
 *
 * 겹침: 깨진 설정·더 새 설정으로 뜨는지와 그때의 바이트·`.corrupt-` 는 `gateway-boot-config-corrupt`(CS-20~24·GB1·E2E-1)가,
 * 옮기지 못한 옛 판의 기동·바이트·`.bak`·`persisted.upgrade.failed` 는 `gateway-boot-older-format`(GB-UP1)이 본다 — 여기서는
 * 다시 쓰지 않고 Telegram 에 간 글과 화면 문장, 도구로 저장을 시도한 **뒤**의 바이트만 더한다. 되돌린 뒤 status 에서 빠지는
 * 것은 E2E-1 이 WS 응답으로 보고, 여기서는 화면 문장으로 본다(겹침).
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { telegramText } from "../../src/adapters/channels/telegram/telegram-text.js";
import { telegramBindingKey } from "../../src/adapters/channels/telegram/session-key.js";
import { queryGatewayStatus, handleGatewayCommand } from "../../src/entrypoints/sponge/commands/gateway.js";
import { runChatFlow } from "../../src/entrypoints/sponge/commands/chat.js";
import type { ChatConnectNotice } from "../../src/contracts/channels/chat-connect-notices.js";
import { runDoctorCommand } from "../../src/entrypoints/sponge/commands/doctor.js";
import { spongeText } from "../../src/entrypoints/sponge/sponge-text.js";
import { gatewayText } from "../../src/entrypoints/gateway/gateway-text.js";
import { ownerCommandText } from "../../src/core/commands/owner-command-text.js";
import { newerFormatFilesText } from "../../src/core/text/newer-format-notice.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { ProjectStore } from "../../src/platform/projects/store.js";
import { getDefaultConfigPath } from "../../src/platform/config/default-paths.js";
import { readConfigSnapshot } from "../../src/platform/config/config-file.js";
import { readConfigEntryIssues } from "../../src/platform/config/wizard-config-store.js";
import { collectNewerFormatFiles } from "../../src/platform/config/newer-format-files.js";
import { readUserTextSources } from "../../src/platform/doctor/user-text-sources.js";
import { FAKE_TOKEN, TELEGRAM_ERRORS } from "../helpers/fake-telegram-api.js";
import type { Booted, Frame } from "../helpers/gateway-boot.js";
import { DM, MODEL_REPLY, OWNER, inGroup, telegramKey, useTelegramFakeGateway, type TelegramGateway } from "../helpers/telegram-fake-gateway.js";
import { startGateway } from "../../src/entrypoints/gateway/start.js";
import { LOG, harness } from "../entrypoints/sponge/gateway-world.js";

const gw = useTelegramFakeGateway();

const KO = spongeText("ko");
const PROJECT = "alpha";
/** 허용 목록에 넣은, 아무 프로젝트에도 묶이지 않은 그룹. */
const GROUP = -100_1788;
/** 그 그룹의 소유자가 아닌 사람. */
const MEMBER = 4242;

/** `haystack` 에 `needle` 이 몇 번 나오는가. */
const occurrences = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

/** 기동 직전(`prepare`)의 데이터 폴더 — `boot` 가 이 기동의 임시 폴더로 돌려 놓았다. */
function dataDirNow(): string {
  const dataDir = process.env["SPONGE_DATA_DIR"];
  if (dataDir === undefined) throw new Error("SPONGE_DATA_DIR is not set");
  return dataDir;
}

/** 프로젝트 `alpha` 를 만든다 — 기동 전에 있어야 하므로 WS 대신 저장소로. 목록 파일 경로를 돌려준다. */
function seedProject(dataDir: string): string {
  expect(new ProjectStore({ dataDir }).createProject({ name: PROJECT, tone: "concise and natural." }).ok).toBe(true);
  return dataLayout(dataDir).projectRegistryFile;
}

const cronFileOf = (dataDir: string): string => dataLayout(dataDir).projectState(PROJECT).cronFile;

function writeFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** 그 파일 옆에 생긴, 이름이 그 파일로 시작하는 것(`.corrupt-*`·`.rejected-*`·`.v1.bak` 등). */
const besides = (file: string): string[] =>
  fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith(path.basename(file)) && name !== path.basename(file));

/** `chmod -R` without a child process: applies `change` to the folder and everything under it. */
function chmodTree(target: string, change: (mode: number) => number): void {
  const stat = fs.statSync(target);
  fs.chmodSync(target, change(stat.mode & 0o7777));
  if (stat.isDirectory()) fs.readdirSync(target).forEach((name) => chmodTree(path.join(target, name), change));
}

/**
 * 모델 요청을 붙잡아 둔다 — 기동하자마자 도는 예약 run 이 Telegram 이 붙기 전에 끝나 "받을 곳 없음" 으로 보관되는 경주를
 * 없앤다. 대본 대역(`scripted-gateway`)의 구현을 감싸고, `release` 가 그 구현을 되돌린다.
 */
function holdModelRequests(): { readonly held: () => number; readonly release: () => void } {
  const spy = vi.mocked(globalThis.fetch);
  const inner = spy.getMockImplementation();
  if (inner === undefined) throw new Error("대본 대역의 fetch 가 없다");
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let held = 0;
  spy.mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://api.anthropic.com/v1/messages")) {
      held += 1;
      await gate;
    }
    return inner(input, init);
  });
  return {
    held: () => held,
    release: () => {
      open();
      spy.mockImplementation(inner);
    },
  };
}

/**
 * 실제 Gateway 의 `status` 로 두 화면을 만든다 — `sponge gateway status` 의 출력과 `sponge chat` 접속 안내.
 * 접속 안내는 `sponge chat` 의 stderr 에 CLI 화면에 넘긴 줄(접속 줄·⚠ — T-1849 뒤로 화면만 그린다)을 이은 글이다.
 * 둘을 합쳐 세므로 같은 줄이 두 자리에 다시 나오면 "한 번" 단언이 잡는다.
 * 프로세스·서비스 매니저는 `gateway-world` 대역이고, `status` 응답만 실제 Gateway 에서 받는다. 데이터 폴더는 이 기동의 것이다.
 */
async function screens(app: Booted): Promise<{ readonly status: string; readonly chat: string; readonly channels: unknown }> {
  const url = `ws://127.0.0.1:${String(app.port)}`;
  const query = await queryGatewayStatus(url);
  if (query.kind !== "ok") throw new Error(`실제 Gateway 의 status 를 읽지 못했다: ${query.kind}`);
  const make = () =>
    harness(
      { pid: query.status.pid, query },
      { queryStatus: () => queryGatewayStatus(url), env: { HOME: "/home/u", SPONGE_DATA_DIR: app.dataDir }, homeDir: "/home/u" },
    );
  const status = make();
  expect(await handleGatewayCommand(["status"], status.deps)).toBe(0);
  const chat = make();
  const handed: ChatConnectNotice[] = [];
  const runCli = async (notices: readonly ChatConnectNotice[]): Promise<number> => {
    handed.push(...notices);
    return 0;
  };
  expect(await runChatFlow({ gateway: chat.deps, runCli, stderr: (text) => void chat.err.push(text) })).toBe(0);
  const screen = handed.map((n) => `${n.text}\n`).join("");
  return { status: status.out.join(""), chat: chat.err.join("") + screen, channels: query.status.channels };
}

/** `sponge doctor` 를 진입점과 같은 재료(설정 파일·데이터 폴더)로 부른다. */
async function doctor(dataDir: string): Promise<{ readonly out: string; readonly code: number }> {
  const configPath = getDefaultConfigPath();
  const { raw } = await readConfigSnapshot(configPath);
  const out: string[] = [];
  const code = runDoctorCommand({
    dataDir,
    scan: (dir) => readUserTextSources(dir, "ko"),
    text: KO.doctor,
    stdout: (text) => void out.push(text),
    configIssues: { file: configPath, issues: await readConfigEntryIssues(configPath) },
    newerFormat: collectNewerFormatFiles({ layout: dataLayout(dataDir), config: { path: configPath, raw } }),
  });
  return { out: out.join(""), code };
}

/**
 * 실제 진입점 `sponge` 를 자식 프로세스로 — 이 기동의 데이터 폴더·홈·포트는 `boot` 가 `process.env` 에 둔 것이다. 서비스 관리자는
 * 가짜라 이 계정의 서비스에 닿지 않는다. Gateway 가 이 프로세스에서 돌므로 비동기로 띄운다.
 */
async function spongeCommand(...args: string[]): Promise<{ readonly out: string; readonly code: number }> {
  const fake = path.join(process.env["HOME"]!, "fake-bin");
  fs.mkdirSync(fake, { recursive: true });
  for (const name of ["launchctl", "systemctl", "claude"]) fs.writeFileSync(path.join(fake, name), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  const env = { ...process.env, PATH: `${fake}:${process.env["PATH"] ?? ""}` };
  const bin = path.resolve(import.meta.dirname, "../../bin/sponge.js");
  return new Promise((resolve) => {
    execFile(process.execPath, [bin, ...args], { env, timeout: 90_000 }, (error, stdout, stderr) => {
      resolve({ out: `${stdout}${stderr}`, code: error === null ? 0 : typeof error.code === "number" ? error.code : -1 });
    });
  });
}

/** 이 글을 담은 `sendMessage` 가 소유자 1:1 로 몇 번 갔는가. */
const noticesOf = (t: TelegramGateway, text: string): number => t.sent(DM).filter((sent) => sent === text).length;

/** 소유자 1:1 로 간 글이 `n` 건이 될 때까지. */
const untilSentToOwner = (t: TelegramGateway, n: number, what: string) => t.api.until(what, () => t.sent(DM).length >= n);

/**
 * 소유자 1:1 에서 예약 하나를 만들게 한다 — 대본 모델이 `cron_create` 를 부르고, 뜬 "점검 없이 등록" 창의 버튼을 누른다.
 * run 이 끝날 때까지 기다린다.
 */
async function scheduleFromTelegram(t: TelegramGateway, label: string): Promise<void> {
  const button = telegramText("ko").approval.skipDryRunOnce;
  const completed = t.count("agent.run.completed");
  gw.queue([{ name: "cron_create", input: { when: "0 9 * * *", prompt: "아침 브리핑을 한 줄로" } }]);
  await t.say(DM, "매일 아침 9시에 브리핑해 줘");
  await t.api.until(`${label}: 예약 등록 창의 버튼`, () =>
    t.api.visible(DM).some((message) => message.buttons.flat().some((b) => b.text === button)),
  );
  await t.press(DM, button);
  await t.untilRunsCompleted(completed + 1);
  expect(gw.pending(), `${label}: 대본의 cron_create 가 나갔다`).toEqual([]);
  expect(t.count("cron.tool.registered"), `${label}: 예약 도구까지 갔다(양성 장벽)`).toBe(1);
}

describe("E-기동 — 기동 순간의 상태가 Telegram 과 화면에 닿는다 (T-1788)", () => {
  it("TG-17 Gateway 가 꺼진 동안 쌓인 소유자 DM 3건 — 뜨면 한 묶음으로 받아 offset 을 넘기고, 세 run 이 각각 답과 telegram.stream.finalized 로 끝난다", async () => {
    const updateIds: number[] = [];
    const t = await gw.launchTelegram({
      createAlpha: false,
      prepare: () => void seedProject(dataDirNow()),
      beforeLaunch: (api) => {
        for (const text of ["첫째", "둘째", "셋째"]) updateIds.push(api.say(DM, text).updateId);
      },
    });
    await t.untilFinalized(3);
    await t.api.handled(updateIds[2]!);

    const batches = t.api
      .calls("getUpdates")
      .map((call) => call.result)
      .filter((result): result is { update_id: number }[] => Array.isArray(result) && result.length > 0);
    expect(batches.map((batch) => batch.map((u) => u.update_id)), "TG-17 밀린 3건을 첫 응답 한 묶음으로 받았다").toEqual([updateIds]);
    expect(
      t.api.calls("getUpdates").some((call) => Number(call.payload["offset"]) === updateIds[2]! + 1),
      "TG-17 offset 이 마지막 업데이트 다음으로 넘어갔다",
    ).toBe(true);

    const completed = t.app.logs().filter((e) => e.event === "agent.run.completed").map((e) => String(e["runId"]));
    const finalized = t.app.logs().filter((e) => e.event === "telegram.stream.finalized").map((e) => String(e["runId"]));
    expect(new Set(completed).size, "TG-17 run 세 개가 끝났다").toBe(3);
    expect(t.count("agent.run.accepted"), "TG-17 업데이트 하나에 run 하나 — 다시 받은 것이 없다").toBe(3);
    expect([...finalized].sort(), "TG-17 끝난 run 마다 telegram.stream.finalized").toEqual([...completed].sort());
    expect(
      t.api.messages.filter((m) => m.chatId === OWNER && m.text.includes(MODEL_REPLY)),
      "TG-17 소유자 1:1 에 답 3개",
    ).toHaveLength(3);
    t.expectIdle("TG-17");
  });

  it("B0 · TG-54 · TG-58 송신이 끊긴 예약 결과는 보관함 1건과 다시 보내기 예약 로그로, 409 를 받은 뒤 우리 코드는 Gateway 를 살려 두고 health·status·chat 에 같은 경고 한 줄 — 정리 뒤 로그·stderr 에 가짜 토큰 0건", async () => {
    // 예약 run 의 모델 요청을 Telegram 이 붙을 때까지 붙잡는다. 놓으면 결과가 Telegram 으로 간다.
    const hold = holdModelRequests();
    gw.cleanups.push(() => hold.release());
    const tgKey = telegramKey(OWNER, PROJECT);
    let inboxFile = "";
    const t = await gw.launchTelegram({
      createAlpha: false,
      prepare: () => {
        const dataDir = dataDirNow();
        seedProject(dataDir);
        // 소유자 1:1 이 이미 alpha 에 있다 — 결과가 보관 한 줄이 아니라 본문으로 그 방에 간다.
        expect(new ProjectStore({ dataDir }).setBinding(telegramBindingKey(OWNER), PROJECT)).toBe(true);
        inboxFile = dataLayout(dataDir).projectState(PROJECT).missedInboxFile;
        const at = new Date(new Date().getTime() - 60_000).toISOString();
        const job = {
          id: "cron:t1788-boot",
          name: "기동 결과",
          schedule: { kind: "at", at },
          message: "한 줄로 답해",
          sessionKey: tgKey,
          origin: { channelType: "telegram", sessionKey: tgKey },
        };
        writeFile(cronFileOf(dataDir), `${JSON.stringify({ version: 2, jobs: [job] }, null, 2)}\n`);
      },
      // 소유자에게 가는 첫 sendMessage 만 연결을 끊는다 — 받기(getUpdates)는 그대로다.
      beforeLaunch: (api) => api.fail("sendMessage", { times: 1, with: "drop", when: (p) => p["chat_id"] === OWNER }),
    });
    await t.logged("telegram.started");
    await t.api.until("예약 run 의 모델 요청", () => hold.held() >= 1);
    hold.release();

    // TG-54 5 — 결과 송신만 실패: 보관함 1건과 다시 보내기 예약(30초는 기다리지 않는다).
    await t.logged("gateway.oob.queued_missed");
    await t.logged("telegram.missed.repush_scheduled");
    expect(t.api.calls("sendMessage").filter((r) => r.outcome === "dropped"), "TG-54 5 끊긴 송신 1건(양성 장벽)").toHaveLength(1);
    const inbox = JSON.parse(fs.readFileSync(inboxFile, "utf-8")) as { items: { kind: string }[] };
    expect(inbox.items, "TG-54 5 끊긴 결과가 보관함에 1건").toEqual([expect.objectContaining({ kind: "cronResult" })]);
    expect(t.count("telegram.polling.fetch_failed"), "TG-54 5 받기는 실패하지 않았다").toBe(0);

    // B0 — 소유자 DM 한 건이 답의 마지막 전송까지 간다.
    await t.say(DM, "안녕");
    await t.untilFinalized(1);

    // TG-58 4 의 대조 — running 이면 두 화면에 폴링 경고가 없다.
    const restartingLine = KO.gateway.status.pollingRestarting("telegram", LOG);
    const failedLine = KO.gateway.status.pollingFailed("telegram", LOG);
    const healthOf = async (): Promise<Frame> => {
      const response = await t.client.request("health");
      expect(response["ok"]).toBe(true);
      return (response["payload"] as Frame)["channels"] as Frame;
    };
    expect(await healthOf(), "TG-58 기동 뒤 health 는 running").toMatchObject({ telegram: { polling: "running" } });
    const calm = await screens(t.app);
    for (const [name, text] of [["status", calm.status], ["chat", calm.chat]] as const) {
      expect(occurrences(text, restartingLine) + occurrences(text, failedLine), `TG-58 4 running 이면 ${name} 에 경고가 없다`).toBe(0);
    }

    // TG-54 — 409 를 받은 뒤 우리 코드는 폴링을 재시작 대기로 두고 Gateway 는 계속 응답한다(재시작 간격은 기다리지 않는다).
    await t.api.until("어댑터의 롱폴링", () => t.api.isPolling());
    t.api.fail("getUpdates", { times: 1, with: TELEGRAM_ERRORS.conflict });
    t.api.endPoll();
    await t.logged("telegram.polling.restarting");
    const health = await healthOf();
    expect(health, "TG-54 409 를 받은 뒤 health 는 restarting·restarts 1").toMatchObject({
      telegram: { polling: "restarting", restarts: 1 },
    });
    expect(t.app.exits, "TG-54 409 를 받은 뒤에도 Gateway 는 끝나지 않는다").toEqual([]);

    // TG-58 2·3 — 같은 Gateway 의 status 로 만든 두 화면에 같은 ⚠ 줄(채널 이름·로그 경로) 한 번.
    const warned = await screens(t.app);
    expect(warned.channels, "TG-58 status 의 channels 는 health 와 같은 값").toEqual(health);
    expect(occurrences(warned.status, restartingLine), "TG-58 2 status 에 restarting 경고 한 줄").toBe(1);
    expect(occurrences(warned.chat, restartingLine), "TG-58 3 chat 접속 안내에 같은 줄 한 번").toBe(1);

    // B0 — 정리: Gateway 를 멈춘 뒤 가짜 서버가 닫힌다. 범위 밖 요청·남은 기다림이 있으면 닫기가 던진다.
    const drain = async (): Promise<void> => {
      while (gw.cleanups.length > 0) await gw.cleanups.pop()!();
    };
    await expect(drain(), "B0 정리 순서 — Gateway 를 멈춘 뒤 서버를 닫아도 범위 밖 요청·기다리던 요청이 없다").resolves.toBeUndefined();
    expect(t.api.unknownCalls, "B0 범위 밖 요청 0건").toEqual([]);
    const logs = t.app.logs();
    expect(
      logs.some((e) => e.event === "telegram.polling.restarting" && String(e["errorMessage"]).includes("409")),
      "B0 409 오류 글이 로그에 실렸다(양성 장벽)",
    ).toBe(true);
    const written = JSON.stringify(logs) + t.app.stderr.join("");
    const secret = FAKE_TOKEN.slice(FAKE_TOKEN.indexOf(":") + 1);
    expect(written.includes(FAKE_TOKEN) || written.includes(secret), "B0 로그·stderr 에 가짜 토큰 0건").toBe(false);
  });

  it("TG-60 1~4 projects.json 이 깨진 채 뜨면 소유자에게 알림 한 번(모델 요청 0건), status·chat 에 같은 경로의 ⚠ 줄, /project·그룹은 못 읽음 문구, 비소유자에게는 0건, 되돌리면 경고가 빠지고 다시 깨지면 알림이 한 번 더 — 파일은 그대로", async () => {
    let registry = "";
    let original = "";
    let broken = "";
    const t = await gw.launchTelegram({
      createAlpha: false,
      telegram: { allowedChatIds: [GROUP] },
      prepare: () => {
        registry = seedProject(dataDirNow());
        original = fs.readFileSync(registry, "utf-8");
        broken = original.trimEnd().slice(0, -1);
        fs.writeFileSync(registry, broken);
      },
    });
    const notice = gatewayText("ko").projectRegistryUnreadable(registry);
    const unreadable = ownerCommandText("ko").project.unreadable;

    // 1 — 기동 직후 소유자 1:1 에 알림 한 줄, 모델은 부르지 않았다.
    await untilSentToOwner(t, 1, "TG-60 1 못 읽음 알림");
    expect(t.sent(DM), "TG-60 1 소유자 채팅에 못 읽음 알림 한 줄").toEqual([notice]);
    expect(gw.requests(), "TG-60 1 모델 요청 0건").toEqual([]);

    // 2 — status·chat 에 같은 ⚠ 줄(이 데이터 폴더의 경로).
    const line = KO.gateway.status.projectRegistryUnreadable(registry);
    const bad = await screens(t.app);
    expect(occurrences(bad.status, line), "TG-60 2 status 에 경로를 담은 ⚠ 줄 한 번").toBe(1);
    expect(occurrences(bad.chat, line), "TG-60 2 chat 접속 안내에 같은 줄 한 번").toBe(1);

    // 2 (T-1617·B19) — /project 와 /project delete 는 못 읽음 문구, 새 프로젝트 버튼 없음.
    await t.say(DM, "/project");
    await untilSentToOwner(t, 2, "TG-60 2 /project 의 답");
    await t.say(DM, `/project delete ${PROJECT}`);
    await untilSentToOwner(t, 3, "TG-60 2 /project delete 의 답");
    expect(t.sent(DM).slice(1), "TG-60 2 /project·/project delete 는 못 읽음 문구").toEqual([unreadable, unreadable]);
    expect(t.api.visible(DM).flatMap((m) => m.buttons.flat()), "TG-60 2 새 프로젝트 버튼이 없다").toEqual([]);

    // 2 (B19) — 묶이지 않은 그룹의 소유자 글에는 문구 한 줄, 모델 답 없음, daily 가 생기지 않는다.
    const group = { chatId: GROUP };
    await t.say(inGroup(GROUP, OWNER), "안녕");
    await t.api.until("TG-60 2 그룹의 답", () => t.sent(group).length >= 1);
    expect(t.sent(group), "TG-60 2 묶이지 않은 그룹의 소유자 글에 못 읽음 문구 한 줄(양성 장벽)").toEqual([unreadable]);
    // 2 (C4) — 같은 그룹의 소유자가 아닌 사람에게는 아무것도 가지 않는다(처리 경계 뒤에 센다).
    const toGroup = t.everythingTo(GROUP).length;
    await t.say(inGroup(GROUP, MEMBER), "안녕");
    expect(t.everythingTo(GROUP).length, "TG-60 2 비소유자의 글에는 보낸 글 0건").toBe(toGroup);
    expect(gw.requests(), "TG-60 2 모델 요청 0건").toEqual([]);
    expect(t.count("agent.run.accepted"), "TG-60 2 run 0건").toBe(0);
    expect(fs.existsSync(dataLayout(t.app.dataDir).projectHome("daily")), "TG-60 2 daily 가 만들어지지 않았다").toBe(false);

    // 3 — 같은 상태에서 다시 읽어도(명령 셋·status 두 번) 알림은 그대로 한 번. 1~3 내내 파일은 그대로.
    expect(noticesOf(t, notice), "TG-60 3 알림은 한 번").toBe(1);
    expect(fs.readFileSync(registry, "utf-8"), "TG-60 1~3 깨진 파일의 바이트가 그대로").toBe(broken);
    expect(besides(registry), "TG-60 1~3 옮긴 사본이 없다").toEqual([]);

    // 4 — 되돌리면 경고가 빠지고, 다시 깨면 status 에 돌아오고 알림이 한 번 더 온다.
    fs.writeFileSync(registry, original);
    const fixed = await screens(t.app);
    expect(occurrences(fixed.status, line) + occurrences(fixed.chat, line), "TG-60 4 되돌리면 status·chat 에 경고가 없다").toBe(0);
    fs.writeFileSync(registry, broken);
    const again = await screens(t.app);
    expect(occurrences(again.status, line), "TG-60 4 다시 깨면 status 에 ⚠ 줄").toBe(1);
    await t.api.until("TG-60 4 두 번째 알림", () => noticesOf(t, notice) >= 2);
    expect(noticesOf(t, notice), "TG-60 4 다시 깨지면 알림이 한 번 더").toBe(2);
    expect(fs.readFileSync(registry, "utf-8"), "TG-60 4 다시 깬 파일의 바이트가 그대로").toBe(broken);
    expect(besides(registry), "TG-60 4 옮긴 사본이 없다").toEqual([]);
  });

  it("TG-60 5·8 더 새 cron.json 과 모르는 칸이 있는 projects.json — 소유자에게 두 묶음을 담은 알림 한 번, /project 는 되고 예약은 저장되지 않으며 두 파일은 그대로, status·chat·doctor 가 알림과 같은 문장", async () => {
    let registry = "";
    let cronFile = "";
    let registryBytes = "";
    let registryOriginal = "";
    const cronBytes = JSON.stringify({ version: 9, jobs: [] });
    const t = await gw.launchTelegram({
      createAlpha: false,
      prepare: () => {
        const dataDir = dataDirNow();
        registry = seedProject(dataDir);
        registryOriginal = fs.readFileSync(registry, "utf-8");
        registryBytes = JSON.stringify({ ...(JSON.parse(registryOriginal) as object), futureField: 1 });
        fs.writeFileSync(registry, registryBytes);
        cronFile = cronFileOf(dataDir);
        writeFile(cronFile, cronBytes);
      },
    });
    const expected = newerFormatFilesText("ko", [
      { path: cronFile, newer: { kind: "version" } },
      { path: registry, newer: { kind: "fields" } },
    ]);

    await untilSentToOwner(t, 1, "TG-60 5 기동 알림");
    expect(t.sent(DM), "TG-60 5 알림 한 번 — 더 새 묶음(cron.json)과 모르는 칸 묶음(projects.json)").toEqual([expected]);
    expect(noticesOf(t, gatewayText("ko").projectRegistryUnreadable(registry)), "TG-60 5 못 읽음 알림은 없다").toBe(0);

    // 5 — 프로젝트 목록과 고르기는 된다.
    await t.say(DM, "/project");
    await untilSentToOwner(t, 2, "TG-60 5 /project 의 답");
    const picker = t.api.visible(DM)[0];
    expect(picker?.buttons.flat().map((b) => b.text).join(" "), "TG-60 5 /project 목록(버튼)에 alpha").toContain(PROJECT);
    await t.say(DM, `/project use ${PROJECT}`);
    await untilSentToOwner(t, 3, "TG-60 5 /project use 의 답");
    const [listed, picked] = t.sent(DM).slice(1);
    for (const reply of [listed, picked]) {
      expect(reply, "TG-60 5 못 읽음 문구가 아니다").not.toBe(ownerCommandText("ko").project.unreadable);
    }

    // 5 — 예약을 만들게 해도 저장되지 않고, 두 파일은 바이트 그대로·옆에 사본이 없다.
    await scheduleFromTelegram(t, "TG-60 5");
    expect(t.count("cron.tool.save_failed"), "TG-60 5 예약은 저장되지 않았다").toBe(1);
    expect(fs.readFileSync(cronFile, "utf-8"), "TG-60 5 cron.json 바이트 그대로").toBe(cronBytes);
    expect(fs.readFileSync(registry, "utf-8"), "TG-60 5 projects.json 바이트 그대로").toBe(registryBytes);
    expect([...besides(cronFile), ...besides(registry)], "TG-60 5 .corrupt-*·.rejected-* 없음").toEqual([]);

    // 8 — status·chat·doctor 가 Telegram 에 간 알림과 같은 문장, doctor 는 1.
    const shown = await screens(t.app);
    const report = await doctor(t.app.dataDir);
    expect(occurrences(shown.status, expected), "TG-60 8 status 에 알림과 같은 문장").toBe(1);
    expect(occurrences(shown.chat, expected), "TG-60 8 chat 접속 안내에 같은 문장").toBe(1);
    expect(occurrences(report.out, expected), "TG-60 8 doctor 에 같은 문장").toBe(1);
    expect(report.code, "TG-60 8 doctor 종료 코드 1").toBe(1);

    // 8 — 되돌리면 status 에서 빠지고, 알림은 더 오지 않는다.
    fs.writeFileSync(registry, registryOriginal);
    fs.writeFileSync(cronFile, JSON.stringify({ version: 2, jobs: [] }));
    const restored = await screens(t.app);
    const lead = expected.split("\n")[0]!;
    expect(occurrences(restored.status, lead), "TG-60 8 되돌린 뒤 status 에 그 문장이 없다").toBe(0);
    expect(noticesOf(t, expected), "TG-60 5·8 알림은 한 번").toBe(1);
  });

  it("TG-60 6·8 더 새 설정 파일(version 2) — 뜨고 소유자에게 설정 경로를 담은 알림 한 번, 다음 글에 답하고, status·chat·doctor 가 알림과 같은 문장", async () => {
    const t = await gw.launchTelegram({
      createAlpha: false,
      config: { version: 2 },
      prepare: () => void seedProject(dataDirNow()),
    });
    const configPath = getDefaultConfigPath();
    const expected = newerFormatFilesText("ko", [{ path: configPath, newer: { kind: "version" } }]);

    await untilSentToOwner(t, 1, "TG-60 6 기동 알림");
    expect(t.sent(DM), "TG-60 6 알림 한 번, 첫 줄 다음에 설정 경로").toEqual([expected]);
    expect(expected.split("\n")[1], "TG-60 6 알림의 첫 파일이 설정 파일").toBe(`- ${configPath}`);

    await t.say(DM, "안녕");
    await t.untilFinalized(1);
    expect(t.api.messages.filter((m) => m.chatId === OWNER && m.text.includes(MODEL_REPLY)), "TG-60 6 봇이 답한다").toHaveLength(1);

    const shown = await screens(t.app);
    const report = await doctor(t.app.dataDir);
    expect(occurrences(shown.status, expected), "TG-60 8 status 에 알림과 같은 문장").toBe(1);
    expect(occurrences(shown.chat, expected), "TG-60 8 chat 접속 안내에 같은 문장").toBe(1);
    expect(occurrences(report.out, expected), "TG-60 8 doctor 에 같은 문장").toBe(1);
    expect(report.code, "TG-60 8 doctor 종료 코드 1").toBe(1);

    fs.writeFileSync(configPath, JSON.stringify({ channels: { telegram: { ownerId: OWNER } } }));
    const restored = await screens(t.app);
    expect(occurrences(restored.status, expected.split("\n")[0]!), "TG-60 8 되돌린 뒤 status 에 그 문장이 없다").toBe(0);
    expect(noticesOf(t, expected), "TG-60 6·8 알림은 한 번").toBe(1);
  });

  it("TG-60 7·8 옮기지 못한 옛 판 cron.json — 소유자 알림 한 번의 '옛 판' 묶음에만 있고, 예약을 만들게 해도 저장되지 않아 파일은 그대로, status·chat·doctor 가 알림과 같은 문장", async () => {
    let cronFile = "";
    const cronBytes = JSON.stringify({ version: 1, jobs: [] });
    const t = await gw.launchTelegram({
      createAlpha: false,
      prepare: () => {
        const dataDir = dataDirNow();
        seedProject(dataDir);
        cronFile = cronFileOf(dataDir);
        writeFile(cronFile, cronBytes);
      },
    });
    const expected = newerFormatFilesText("ko", [{ path: cronFile, newer: { kind: "older" } }]);

    await untilSentToOwner(t, 1, "TG-60 7 기동 알림");
    expect(t.sent(DM), "TG-60 7 알림 한 번 — 옛 판 묶음에만 그 cron.json").toEqual([expected]);

    await scheduleFromTelegram(t, "TG-60 7");
    expect(t.count("cron.tool.save_failed"), "TG-60 7 예약은 저장되지 않았다").toBe(1);
    expect(fs.readFileSync(cronFile, "utf-8"), "TG-60 7 예약 도구를 지난 뒤에도 cron.json 바이트 그대로").toBe(cronBytes);
    expect(besides(cronFile), "TG-60 7 예약 도구를 지난 뒤에도 .corrupt-*·.v1.bak 없음").toEqual([]);

    const shown = await screens(t.app);
    const report = await doctor(t.app.dataDir);
    expect(occurrences(shown.status, expected), "TG-60 8 status 에 알림과 같은 문장").toBe(1);
    expect(occurrences(shown.chat, expected), "TG-60 8 chat 접속 안내에 같은 문장").toBe(1);
    expect(occurrences(report.out, expected), "TG-60 8 doctor 에 같은 문장").toBe(1);
    expect(report.code, "TG-60 8 doctor 종료 코드 1").toBe(1);

    fs.writeFileSync(cronFile, JSON.stringify({ version: 2, jobs: [] }));
    const restored = await screens(t.app);
    expect(occurrences(restored.status, expected.split("\n")[0]!), "TG-60 8 되돌린 뒤 status 에 그 문장이 없다").toBe(0);
    expect(noticesOf(t, expected), "TG-60 7·8 알림은 한 번").toBe(1);
  });

  it.skipIf(process.getuid?.() === 0)(
    "TG-60 9~11 대화 기록 쓰기가 실패해도 봇은 답하고 알림은 기동당 한 번, status·chat 접속 안내와 실제 `sponge doctor` 가 같은 ⚠ 줄을 낸다",
    async () => {
      const t = await gw.launchTelegram();
      const replies = (): number => t.api.messages.filter((m) => m.chatId === OWNER && m.text.includes(MODEL_REPLY)).length;
      // 먼저 한 번 대화해 대화 기록 폴더를 만든다.
      await t.say(DM, "첫 글");
      await t.untilFinalized(1);
      const states = path.join(t.app.dataDir, "state", "projects");
      const sessionDirs = fs.readdirSync(states).map((name) => path.join(states, name, "sessions")).filter((dir) => fs.existsSync(dir));
      expect(sessionDirs, "대화 기록 폴더가 있다").not.toEqual([]);
      for (const dir of sessionDirs) chmodTree(dir, (mode) => mode & ~0o222);
      gw.cleanups.push(() => sessionDirs.forEach((dir) => chmodTree(dir, (mode) => mode | 0o200)));

      const logFile = dataLayout(t.app.dataDir).gatewayLogFile;
      const notices = (): string[] => t.sent(DM).filter((text) => text.startsWith("⚠️ 대화 기록 쓰기가 실패해"));
      await t.say(DM, "막힌 뒤 글");
      await t.untilFinalized(2);
      await t.api.until("TG-60 9 쓰기 실패 알림", () => notices().length >= 1);
      expect(notices(), "TG-60 9 알림 한 번").toHaveLength(1);
      expect(notices()[0]).toContain(logFile);
      expect(replies(), "TG-60 9 봇은 답한다").toBe(2);

      const lineOf = (text: string): string | undefined => text.split("\n").find((line) => line.includes("⚠ 대화 기록 쓰기 실패"));
      const shown = await screens(t.app);
      const report = await spongeCommand("doctor");
      const line = lineOf(shown.status);
      expect(line, shown.status).toBeDefined();
      expect(line).toContain(logFile);
      expect(lineOf(shown.chat), "TG-60 9 chat 접속 안내에 같은 줄").toBe(line);
      expect(report.out).toContain("실행 중인 Gateway 가 알리는 문제:");
      expect(lineOf(report.out.slice(report.out.indexOf("실행 중인 Gateway 가 알리는 문제:"))), "TG-60 9 doctor 에 같은 줄").toBe(line);
      expect(report.code, "TG-60 9 doctor 종료 코드 1").toBe(1);

      await t.say(DM, "한 번 더");
      await t.untilFinalized(3);
      expect(replies(), "TG-60 10 봇은 답한다").toBe(3);
      expect(notices(), "TG-60 10 알림은 더 오지 않는다").toHaveLength(1);

      await t.app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await t.app.running.dispose();
      const second = await startGateway({ exit: () => undefined, stderr: () => undefined, telegramLoopbackApiRoot: t.api.root });
      gw.cleanups.push(async () => {
        await second.shutdown({ reason: "signal", signal: "SIGTERM" });
        await second.dispose();
      });
      await t.api.until("TG-60 11 재기동 뒤 폴링", () => t.api.isPolling());
      await t.say(DM, "재기동 뒤 글");
      await t.api.until("TG-60 11 답", () => replies() >= 4);
      await t.api.until("TG-60 11 알림이 다시", () => notices().length >= 2);
      expect(notices(), "TG-60 11 재기동 뒤 첫 글에 알림이 다시 한 번").toHaveLength(2);
    },
  );
});
