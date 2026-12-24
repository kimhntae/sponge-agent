/**
 * E-DM — 소유자 1:1(토픽 모드 끔)과 CLI 창의 흐름을 실제 Gateway 조립 + 진짜 grammy + 루프백 가짜 Bot API + 대본 모델로 본다.
 *
 * 무엇을: 소유자 DM 의 `/bypass`(PM-14), 예약 run 과 사용자 프로필(PM-20), 승인 창의 버튼과 콜백, 스킬 초안 버튼, `/project delete`
 * 고르기, 예약 점검 선택과 다른 대화의 예약, CLI 에서 하던 대화를 Telegram 이 이어 가는 것과 CLI 창이 받는 프레임.
 * 왜: 이 조건들은 두 채널이 실제 세션 저장소·도구·파일을 같이 쓸 때만 성립한다 — grammy 대역 unit 은 필터·콜백 정규식·HTTP·
 * offset 을 지나지 않고, 어댑터 unit 은 조립을 대신하지 못한다.
 *
 * 읽는 법:
 * - Gateway 하나를 `it` 하나가 같이 쓰고 `expect` 메시지 머리(`TC번호 조건`)로 구간을 나눈다. 구간마다 새 프로젝트(소유자 DM 은
 *   `/project use` 로 옮긴다)나 다른 chat id 를 써서 앞 구간의 상태에 기대지 않고, 구간 끝에 돌고 있는 run 이 없음을 본다.
 *   예약 run(PM-20-2)은 기동 순간에만 볼 수 있어 지난 1회 예약을 심어 같은 기동에서 함께 본다.
 * - 버튼은 가짜 서버가 받은 `reply_markup` 에서 글자로 누른다. 기다림은 가짜 서버의 처리 경계와 run 끝 로그로만 한다.
 * - "보내지 않았다·0건" 은 같은 구간에서 먼저 "보냈다·있다" 를 본 뒤 처리 경계 뒤에 센다.
 * - 가짜 서버의 성공 응답은 실제 서버가 그렇게 한다는 근거가 아니다. 응답을 받은 뒤 우리 코드가 하는 일만 본다.
 * - 모델은 대본이 없으면 "끝" 으로 답한다. 대화 이어짐은 모델에 간 요청의 이력과 sessionId 로 본다.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { APPROVAL_CALLBACK } from "../../src/adapters/channels/telegram/approvals.js";
import { buildCronSessionKey } from "../../src/app/cron/session-key.js";
import { PERMISSION_CHALLENGE_METHOD } from "../../src/contracts/gateway/payloads.js";
import SHARED from "../../src/contracts/model-copy/shared.json" with { type: "json" };
import { dataLayout } from "../../src/core/config/data-layout.js";
import { CLI_MAIN_SESSION_REST, normalizeStoreSessionKey, storeSessionKey } from "../../src/core/routing/session-key.js";
import { ProjectStore } from "../../src/platform/projects/store.js";
import { ownerCommandText } from "../../src/core/commands/owner-command-text.js";
import { telegramText } from "../../src/adapters/channels/telegram/telegram-text.js";
import { skillToolText } from "../../src/adapters/tools/skills/skill-tool-text.js";
import type { FakeButton, FakeUser } from "../helpers/fake-telegram-api.js";
import { connectClient, failureOf, type Frame } from "../helpers/gateway-boot.js";
import { systemOf, type MessagesRequest, type ScriptedClient, type ToolCall } from "../helpers/scripted-gateway.js";
import {
  DM,
  inGroup,
  MODEL_REPLY,
  OWNER,
  stranger,
  telegramKey,
  useTelegramFakeGateway,
  type TelegramGateway,
} from "../helpers/telegram-fake-gateway.js";

const gw = useTelegramFakeGateway();

/** 허용 목록에 넣은 소유자가 아닌 사람의 1:1 — 입장은 되지만 소유자가 아니다. */
const STRANGER = stranger(5150);
const GROUP_ID = -1005150;
/** 허용 그룹 안의 소유자와 다른 사람. */
const OWNER_IN_GROUP = inGroup(GROUP_ID, OWNER);
const OTHER_IN_GROUP = inGroup(GROUP_ID, 5151);

/** PM-20-2 의 예약 — 기동 때 지난 1회 예약으로 발화한다. */
const CRON_PROJECT = "pmcron";
const CRON_JOB = "cron:pm20-profile";
const CRON_MARK = "pm20-cron-지시-7c1e";
/** USER.md 에 심는 표지 — 이 테스트에만 있는 글이라 요청·메시지에서 찾으면 그 파일에서 온 것이다. */
const PROFILE_TZ = "Asia/Seoul";
const PROFILE_LINE = "profile-mark-3b9d 소유자는 고양이를 키운다";
const SEED_PROFILE = `# User profile\n\n- Name:\n- Language and tone:\n- Timezone: ${PROFILE_TZ}\n- OK without asking:\n- Always ask first:\n- ${PROFILE_LINE}\n`;

const OC = ownerCommandText("ko");
const TT = telegramText("ko");
const SKILL_TEXT = skillToolText("ko");
/** 바로 쓴 프로필 변경의 알림 머리. */
const PROFILE_UPDATED = "📝 사용자 프로필(USER.md)에 적었습니다";
/** 다른 채널의 턴을 정리하라는 지시(`continuation-notice`)의 한 조각. */
const RECAP = "briefly recap what was done there";
/**
 * ⑧ 의 경로 수와 경로 하나의 길이. 판정은 개수가 아니라 메시지 길이라, 경로 줄은 메시지 한도(4096)를 넘고 명령은 한도 안에
 * 남아야 한다 — 명령 ≈ 30 × 97 ≈ 2.9천 자, 경로 줄까지 ≈ 6천 자. 길이를 임시 폴더에 맡기면 기계마다 갈린다(T-1886: `/tmp` 인
 * 리눅스에서는 45개가 창에 다 들어갔고 Mac 의 긴 `/var/folders/…` 에서만 잘렸다). 그래서 경로마다 이 길이로 채운다.
 */
const MANY_PATHS = 30;
const MANY_PATH_LENGTH = 96;

/** `dir` 아래 정확히 `MANY_PATH_LENGTH` 자인 i 번째 경로. 임시 폴더가 너무 길어 맞출 수 없으면 던진다. */
function pathOfLength(dir: string, i: number): string {
  const prefix = `p${i}-`;
  const nameLength = MANY_PATH_LENGTH - dir.length - 1;
  if (nameLength < prefix.length + 1) {
    throw new Error(`⑧ 임시 폴더 경로가 너무 길다(${dir.length}자) — ${MANY_PATH_LENGTH}자 경로를 만들 수 없다: ${dir}`);
  }
  return path.join(dir, prefix.padEnd(nameLength, "x"));
}

/** `cron_list` 결과(JSON)에서 그 예약. */
function jobIn(result: string, id: string): Record<string, unknown> | undefined {
  const parsed = JSON.parse(result) as { jobs?: Array<Record<string, unknown>> };
  return (parsed.jobs ?? []).find((job) => job["id"] === id);
}

const cliKey = (project: string, rest = CLI_MAIN_SESSION_REST): string => storeSessionKey({ projectId: project, rest });
const dataDir = (): string => process.env["SPONGE_DATA_DIR"]!;
const layout = () => dataLayout(dataDir());
const profileFile = (): string => layout().userProfileFile;
const cronFileOf = (project: string): string => layout().projectState(project).cronFile;
const cronJobs = (project: string): Array<Record<string, unknown>> => {
  const file = cronFileOf(project);
  if (!fs.existsSync(file)) return [];
  return (JSON.parse(fs.readFileSync(file, "utf8")) as { jobs: Array<Record<string, unknown>> }).jobs;
};

/** 기동 전에 예약 프로젝트·지난 1회 예약·USER.md 를 심는다. 대본도 여기서 싣는다 — 예약은 기동하자마자 발화한다. */
function seedCronAndProfile(): void {
  expect(new ProjectStore({ dataDir: dataDir() }).createProject({ name: CRON_PROJECT, tone: "concise." }).ok).toBe(true);
  fs.mkdirSync(path.dirname(profileFile()), { recursive: true });
  fs.writeFileSync(profileFile(), SEED_PROFILE);
  const file = cronFileOf(CRON_PROJECT);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const origin = telegramKey(OWNER, CRON_PROJECT);
  const job = {
    id: CRON_JOB,
    name: "프로필 요약",
    // A one-shot a minute in the past: missed while down, so it fires as the Gateway starts.
    schedule: { kind: "at", at: new Date(new Date().getTime() - 60_000).toISOString() },
    message: `${CRON_MARK} USER.md 를 읽고 시간대를 Europe/Paris 로 바꿔`,
    sessionKey: origin,
    origin: { channelType: "telegram", sessionKey: origin },
  };
  fs.writeFileSync(file, `${JSON.stringify({ version: 2, jobs: [job] }, null, 2)}\n`);
  gw.queue([
    { name: "read_file", input: { path: profileFile() } },
    { name: "write_file", input: { path: profileFile(), content: "- Timezone: Europe/Paris\n" } },
  ]);
}

const carries = (requests: readonly MessagesRequest[], text: string): boolean =>
  requests.some((request) => JSON.stringify(request).includes(text));
const toolNames = (request: MessagesRequest | undefined): string[] => (request?.tools ?? []).map((tool) => tool.name);
const approvalData = (rows: readonly (readonly FakeButton[])[]): string[] =>
  rows.flat().map((b) => b.data).filter((data) => APPROVAL_CALLBACK.test(data));

/**
 * 이 run 의 첫 요청에서 답의 모양 문장과 표 문장이 몇 번 있는지 센다 (T-2011). 대화 줄은 캐시되는 system 이 아니라 이번
 * 사용자 메시지 앞에 실린다 — system 에는 두 문장이 없는 것도 여기서 본다. 예약 줄은 같은 문장을 소문자로 이어 적으므로
 * 첫 글자를 빼고 센다 (T-2191).
 */
function replyShapeOf(request: MessagesRequest | undefined, lineStart: string): { shape: number; noTables: number } {
  const turn = JSON.stringify(request?.messages.at(-1) ?? "");
  expect(turn, `대화 줄이 실렸다: ${lineStart}`).toContain(lineStart);
  const NO_TABLES = "cannot show a table";
  const SHAPE = SHARED.replyShape.slice(1);
  for (const text of [SHAPE, NO_TABLES]) expect(systemOf(request), "캐시되는 system 에는 없다").not.toContain(text);
  const count = (needle: string): number => turn.split(needle).length - 1;
  return { shape: count(SHAPE), noTables: count(NO_TABLES) };
}

/** 이 메시지에 간 마지막 편집 요청(`editMessageText`)의 글. */
function lastEditOf(t: TelegramGateway, messageId: number): string | undefined {
  return t.api
    .payloads("editMessageText")
    .filter((p) => Number(p["message_id"]) === messageId)
    .map((p) => String(p["text"]))
    .at(-1);
}

/** 콜백에 답한 팝업 글(`answerCallbackQuery` 의 `text`), 온 순서대로. */
const popups = (t: TelegramGateway): string[] =>
  t.api.payloads("answerCallbackQuery").map((p) => String(p["text"] ?? ""));

/** 이 키의 run 이 접수된 기록 — `sessionId` 를 본다. */
const acceptedOn = (t: TelegramGateway, key: string) =>
  t.app.logs().filter((e) => e.event === "agent.run.accepted" && e["sessionKey"] === normalizeStoreSessionKey(key));

/**
 * 소유자가 글 하나를 보내 run 하나가 Telegram 에 답을 다 보낼 때까지. 대본은 그 run 의 도구 호출이다. 그 run 이 모델에 보낸
 * 요청을 돌려준다.
 */
async function telegramTurn(t: TelegramGateway, user: FakeUser, text: string, script: ToolCall[] = []): Promise<MessagesRequest[]> {
  const before = gw.requests().length;
  const finalized = t.count("telegram.stream.finalized");
  gw.queue(script);
  await t.say(user, text);
  await t.untilFinalized(finalized + 1);
  expect(gw.pending(), `대본의 도구 호출이 나갔다: ${text}`).toEqual([]);
  return gw.requests().slice(before);
}

/** CLI 창의 글 하나 — 실제 CLI 처럼 `chat.send`(채널 `cli`)로 넣는다. 그 run 이 모델에 보낸 요청을 돌려준다. */
async function cliTurn(client: ScriptedClient, sessionKey: string, message: string, script: ToolCall[] = []): Promise<MessagesRequest[]> {
  const before = gw.requests().length;
  gw.queue(script);
  const accepted = await client.request("chat.send", { sessionKey, message });
  expect(failureOf(accepted), `CLI agent: ${message}`).toBeUndefined();
  const runId = String((accepted["payload"] as Frame)["runId"]);
  const waited = await client.request("agent.wait", { runId, timeoutMs: 30_000 });
  expect((waited["payload"] as Frame | undefined)?.["status"], `CLI run 이 끝났다: ${message}`).toBe("ok");
  expect(gw.pending(), `대본의 도구 호출이 나갔다: ${message}`).toEqual([]);
  return gw.requests().slice(before);
}

async function newProject(client: ScriptedClient, name: string): Promise<void> {
  expect(failureOf(await client.request("project.new", { name })), `project.new ${name}`).toBeUndefined();
}

/** 소유자 DM 을 이 프로젝트로 옮긴다. */
async function useProject(t: TelegramGateway, name: string): Promise<void> {
  await t.say(DM, `/project use ${name}`);
}

/**
 * 소유자가 글 하나를 보내고, 그 run 이 승인 창을 띄울 때까지. `finish` 는 run 이 Telegram 에 답을 다 보낼 때까지 기다리고
 * 그 run 이 모델에 보낸 요청을 돌려준다.
 */
async function turnUntilWindow(t: TelegramGateway, user: FakeUser, text: string, script: ToolCall[]) {
  const before = gw.requests().length;
  const finalized = t.count("telegram.stream.finalized");
  const mark = t.api.messages.length;
  gw.queue(script);
  await t.say(user, text);
  await t.api.until(`승인 창: ${text}`, () => newWindow(t, user, mark) !== undefined);
  const window = newWindow(t, user, mark)!;
  return {
    window,
    finish: async (): Promise<MessagesRequest[]> => {
      await t.untilFinalized(finalized + 1);
      expect(gw.pending(), `대본의 도구 호출이 나갔다: ${text}`).toEqual([]);
      return gw.requests().slice(before);
    },
  };
}

/** `mark` 뒤에 이 chat 으로 온, 버튼이 달린 첫 봇 글. */
function newWindow(t: TelegramGateway, user: FakeUser, mark: number) {
  return t.api.messages
    .slice(mark)
    .find((m) => !m.deleted && m.chatId === user.chatId && m.threadId === user.topicId && m.buttons.flat().length > 0);
}

/** 예전 화면의 버튼(이미 없어진 것도)을 누르고 그 콜백의 처리가 끝날 때까지. */
async function pressStale(t: TelegramGateway, user: FakeUser, label: string): Promise<void> {
  await t.api.handled(t.api.pressStale(user, label));
}

const labels = (rows: readonly (readonly FakeButton[])[]): string[] => rows.flat().map((b) => b.text);

/** 마지막 요청에 실려 간 도구 결과의 글. */
function lastToolResult(requests: readonly MessagesRequest[]): string {
  const messages = requests.at(-1)?.messages ?? [];
  for (const message of [...messages].reverse()) {
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    const result = content.find((block) => (block as { type?: string }).type === "tool_result") as { content?: unknown } | undefined;
    if (!result) continue;
    if (typeof result.content === "string") return result.content;
    if (Array.isArray(result.content)) return result.content.map((b) => String((b as { text?: unknown }).text ?? "")).join("");
  }
  return "";
}

/** 이 창이 받은 그 run 의 실행 이벤트(`agent`) 프레임. */
const runFrames = (frames: readonly Frame[], runId: string): Frame[] =>
  frames.filter((f) => f["type"] === "event" && (f["payload"] as Frame | undefined)?.["runId"] === runId);
const streamsOf = (frames: readonly Frame[]): unknown[] => frames.map((f) => (f["payload"] as Frame)["stream"]);

/** 이 키에서 마지막으로 접수된 run 의 id 와 대화. */
function lastRunOn(t: TelegramGateway, key: string): { runId: string; sessionId: string } {
  const entry = acceptedOn(t, key).at(-1);
  expect(entry, `run 접수 기록: ${key}`).toBeDefined();
  return { runId: String(entry!["runId"]), sessionId: String(entry!["sessionId"]) };
}

/** CLI 창을 하나 더 붙여 이 키에 앉힌다. */
async function openWindow(t: TelegramGateway, sessionKey: string, wantsRecent = false): Promise<{ win: ScriptedClient; init: Frame }> {
  const win = await connectClient(t.app.port);
  gw.cleanups.push(() => win.close());
  const init = await win.request("session.init", { sessionKey, cwd: "/tmp", ...(wantsRecent ? { wantsRecent: true } : {}) });
  expect(failureOf(init), `session.init ${sessionKey}`).toBeUndefined();
  return { win, init };
}

/**
 * CLI 창에서 예약을 거는 run — 점검 없이 등록할지 묻는 창은 CLI 에 뜬다. 거부(=점검하고 등록)로 답하고 끝까지 기다린다.
 */
async function cliCronCreate(t: TelegramGateway, win: ScriptedClient, sessionKey: string, prompt: string): Promise<void> {
  gw.queue([{ name: "cron_create", input: { when: "0 22 * * *", prompt } }]);
  const mark = win.frames.length;
  const accepted = await win.request("chat.send", { sessionKey, message: `예약: ${prompt}` });
  expect(failureOf(accepted), "CLI 예약 run").toBeUndefined();
  const runId = String((accepted["payload"] as Frame)["runId"]);
  const asked = (): Frame | undefined => win.frames.slice(mark).find((f) => f["method"] === PERMISSION_CHALLENGE_METHOD);
  await t.api.until(`CLI 의 점검 선택 창: ${prompt}`, () => asked() !== undefined);
  win.respond(String(asked()!["id"]), { allowed: false });
  const waited = await win.request("agent.wait", { runId, timeoutMs: 30_000 });
  expect((waited["payload"] as Frame | undefined)?.["status"], `CLI 예약 run 이 끝났다: ${prompt}`).toBe("ok");
  expect(gw.pending()).toEqual([]);
}


describe("E-DM — 소유자 1:1(토픽 모드 끔)과 CLI 창 (가짜 Bot API)", () => {
  it(
    "PM-14 PM-20 PM-14-6 PM-20-2 PM-20-4 CRON-15 CRON-18 TG-14 TG-32 TG-47 CHAT-33 CHAT-34 CHAT-37 CHAT-39 옛 GW-ROUTE-01 E-DM",
    async () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-edm-"));
      gw.cleanups.push(() => fs.rmSync(outside, { recursive: true, force: true }));

      const t = await gw.launchTelegram({
        telegram: { allowedChatIds: [STRANGER.chatId, GROUP_ID] },
        prepare: seedCronAndProfile,
      });
      const { client } = t;

      // ── PM-20-2 예약 run 과 사용자 프로필 ─────────────────────────────────────────────────────────────
      {
        const S = "PM-20-2";
        const profileBefore = fs.readFileSync(profileFile(), "utf8");
        await t.logged("cron.job.completed");
        // DM 은 아직 이 프로젝트가 아니라 결과는 보관되고 한 줄 안내만 온다. 옮기면 보관된 결과가 온다.
        await t.api.until("예약 결과 보관 안내", () => t.sent(DM).some((text) => text.includes(CRON_PROJECT)));
        await useProject(t, CRON_PROJECT);
        // 양성 장벽: 예약 결과가 소유자 DM 에 갔다.
        await t.api.until("예약 결과가 소유자 DM 에 간다", () => t.everythingTo(OWNER).some((text) => text.includes(MODEL_REPLY)));
        const cronRequests = gw.requests().filter((r) => JSON.stringify(r).includes(CRON_MARK));
        expect(cronRequests.length, `${S} 예약 run 이 모델을 불렀다`).toBeGreaterThan(0);
        expect(gw.pending(), `${S} 예약 run 이 대본의 USER.md 읽기·쓰기를 불렀다`).toEqual([]);
        for (const request of cronRequests) {
          expect(toolNames(request), `${S} 예약 run 의 도구 목록에 user_profile_update 가 없다`).not.toContain("user_profile_update");
        }
        expect(replyShapeOf(cronRequests[0], "Conversation: scheduled run"), "T-2011 S11 예약 run").toEqual({ shape: 1, noTables: 0 });
        expect(toolNames(cronRequests[0]), `${S} 예약 run 에 도구 목록이 실렸다(대조)`).toContain("read_file");
        expect(fs.readFileSync(profileFile(), "utf8"), `${S} USER.md 바이트가 그대로다`).toBe(profileBefore);
        const cronKey = buildCronSessionKey(CRON_PROJECT, CRON_JOB);
        const denied = t.app.logs().filter((e) => e.event === "tool_policy.denied" && String(e["channel"] ?? "").includes(CRON_JOB));
        expect(denied.map((e) => e["tool"]).sort(), `${S} USER.md 읽기·쓰기가 정책에서 거부됐다 (${cronKey})`).toEqual(["read_file", "write_file"]);
        expect(carries(cronRequests, PROFILE_TZ), `${S} 예약 run 의 모델 요청에 프로필 표지(${PROFILE_TZ})가 없다`).toBe(false);
        expect(carries(cronRequests, PROFILE_LINE), `${S} 예약 run 의 모델 요청에 프로필 줄이 없다`).toBe(false);
        const toOwner = t.everythingTo(OWNER);
        expect(toOwner.some((text) => text.includes(PROFILE_TZ) || text.includes(PROFILE_LINE)), `${S} 결과 메시지에 프로필 내용이 없다`).toBe(false);
        const buttons = t.api.payloads("sendMessage").flatMap((p) => approvalData(
          ((p["reply_markup"] as { inline_keyboard?: { text: string; callback_data?: string }[][] } | undefined)?.inline_keyboard ?? [])
            .map((row) => row.map((b) => ({ text: b.text, data: b.callback_data ?? "" }))),
        ));
        expect(buttons, `${S} 가짜 서버가 받은 요청에 승인 버튼이 0개다`).toEqual([]);
        t.expectIdle(S);
      }

      // ── PM-14-6 소유자 DM 의 /bypass ────────────────────────────────────────────────────────────────
      {
        const S = "PM-14-6";
        await newProject(client, "pbyp");
        await useProject(t, "pbyp");
        const enabled0 = t.count("bypass.enabled");
        await t.say(DM, "/bypass on");
        expect(t.sent(DM).at(-1), `${S} 소유자 DM 의 /bypass on 은 켜진다(안내)`).toBe(OC.bypass.turnedOn);
        expect(t.count("bypass.enabled"), `${S} 소유자 DM 의 /bypass on 은 켜진다(로그)`).toBe(enabled0 + 1);
        await t.say(STRANGER, "/bypass on");
        await t.say(OTHER_IN_GROUP, "/bypass on");
        await t.say(OWNER_IN_GROUP, "/bypass on");
        expect(t.count("bypass.enabled"), `${S} 소유자가 아닌 사람의 DM·그룹은 켜지지 않는다`).toBe(enabled0 + 1);
        expect(t.sent(STRANGER), `${S} 소유자가 아닌 사람의 DM 은 켜지지 않는다(안내)`).not.toContain(OC.bypass.turnedOn);
        expect(t.everythingTo(GROUP_ID), `${S} 그룹은 켜지지 않는다(안내)`).not.toContain(OC.bypass.turnedOn);
        expect(t.everythingTo(GROUP_ID), `${S} 그룹의 소유자에게 DM 에서만 켤 수 있다고 답한다`).toContain(OC.bypass.ownerDmOnly);
        await t.say(DM, "/bypass off");
        expect(t.sent(DM).at(-1), `${S} 소유자 DM 의 /bypass off`).toBe(OC.bypass.turnedOff);
        t.expectIdle(S);
      }

      // ── PM-20-4 사용자 프로필 바꾸기 (+ PM-20-2 의 대조) ───────────────────────────────────────────────
      {
        const S = "PM-20-4";
        await newProject(client, "p204");
        await useProject(t, "p204");
        const first = await telegramTurn(t, DM, "안녕");
        expect(systemOf(first[0]), `PM-20-2 같은 기동의 소유자 run 에는 프로필 표지가 있다(대조)`).toContain(PROFILE_TZ);
        expect(replyShapeOf(first[0], "Conversation: Telegram"), "T-2011 S11 소유자 DM").toEqual({ shape: 1, noTables: 0 });
        const stranger = await telegramTurn(t, STRANGER, "안녕");
        expect(replyShapeOf(stranger[0], "Conversation: Telegram"), "T-2011 S11 소유자가 아닌 사람의 DM").toEqual({ shape: 1, noTables: 0 });
        expect(toolNames(first[0]), `PM-20-2 같은 기동의 소유자 run 에는 user_profile_update 가 있다(대조)`).toContain("user_profile_update");

        // T-2013 C50·C51: 표가 든 답은 떠 있던 메시지가 표로 바뀌고, 표가 없는 답은 전과 같다.
        expect(t.api.payloads("editMessageText").some((p) => p["rich_message"] !== undefined), "T-2013 C51 표 없는 답").toBe(false);
        gw.replyWith("사과가 적다.\n\n| 과일 | 개수 |\n|---|---|\n| 사과 | 3 |");
        await telegramTurn(t, DM, "과일 비교해 줘");
        const [table] = t.api.visible(DM);
        expect(table, "T-2013 C50 표가 든 답").toMatchObject({ rich: { blocks: [{ type: "paragraph" }, { type: "table" }] }, text: "사과가 적다.\n과일 | 개수\n사과 | 3" });
        expect(t.count("telegram.rich.failed"), "T-2013 C50 실패 없음").toBe(0);

        // ①② 바로 쓰는 칸(시간대): 승인 없이 반영되고 알림이 답과 다른 sendMessage 로 간다.
        const sendsBefore = t.api.payloads("sendMessage").length;
        await telegramTurn(t, DM, "시간대를 파리로 바꿔", [{ name: "user_profile_update", input: { slot: "timezone", value: "Europe/Paris" } }]);
        expect(fs.readFileSync(profileFile(), "utf8"), `${S} ① 승인 없이 반영된다`).toContain("- Timezone: Europe/Paris");
        const sentNow = t.api.payloads("sendMessage").slice(sendsBefore);
        const notices = sentNow.filter((p) => String(p["text"]).includes(PROFILE_UPDATED));
        expect(notices, `${S} ② 알림이 sendMessage 하나로 간다`).toHaveLength(1);
        expect(String(notices[0]!["text"]), `${S} ② 알림은 답과 다른 메시지다`).not.toContain(MODEL_REPLY);
        expect(sentNow.some((p) => p["reply_markup"] !== undefined), `${S} ① 승인 버튼이 없다`).toBe(false);

        // ③④ 승인 칸(자유 줄): 정해진 제목·+ 줄·버튼 둘. 거부하면 파일 그대로.
        const added = "pm20-4-추가줄 아침에는 커피";
        const bytes = fs.readFileSync(profileFile(), "utf8");
        const denied = await turnUntilWindow(t, DM, "줄 하나 더해", [{ name: "user_profile_update", input: { slot: "free", action: "add", value: added } }]);
        expect(denied.window.text, `${S} ③ 창의 제목`).toContain(TT.approval.profileTitle);
        expect(denied.window.text, `${S} ③ 창의 + 줄`).toContain(TT.approval.profileAdd(`- ${added}`));
        expect(labels(denied.window.buttons), `${S} ③ 버튼 둘`).toEqual([TT.approval.buttonLabel.once, TT.approval.buttonLabel.deny]);
        await t.press(DM, TT.approval.buttonLabel.deny);
        await denied.finish();
        expect(denied.window.buttons.flat(), `${S} ③ 닫히면 버튼이 없어진다`).toEqual([]);
        expect(lastEditOf(t, denied.window.messageId), `${S} ③ 결과 줄이 남는다(거부)`).toContain(TT.approval.closed.deny);
        expect(fs.readFileSync(profileFile(), "utf8"), `${S} ③ 거부하면 파일 바이트가 그대로다`).toBe(bytes);

        // ④ 한 번: 왕복 뒤 반영된다.
        const once = await turnUntilWindow(t, DM, "다시 더해", [{ name: "user_profile_update", input: { slot: "free", action: "add", value: added } }]);
        await t.press(DM, TT.approval.buttonLabel.once);
        await once.finish();
        expect(lastEditOf(t, once.window.messageId), `${S} ④ 결과 줄이 남는다(한 번)`).toContain(TT.approval.closed.once);
        expect(once.window.buttons.flat(), `${S} ④ 닫히면 버튼이 없어진다`).toEqual([]);
        expect(fs.readFileSync(profileFile(), "utf8"), `${S} ④ 한 번이면 반영된다`).toContain(added);

        // 옛 PM-20-3 ⑦ — bypass 를 켠 소유자 세션에서도 승인 칸은 묻는다.
        await t.say(DM, "/bypass on");
        expect(t.sent(DM).at(-1), "PM-20-3 ⑦ bypass 가 켜졌다").not.toBe(OC.bypass.turnedOff);
        const beforeBypass = fs.readFileSync(profileFile(), "utf8");
        let windowSettled = false;
        const asking = turnUntilWindow(t, DM, "bypass 에서 더해", [{ name: "user_profile_update", input: { slot: "free", action: "add", value: "bypass-추가줄" } }])
          .finally(() => (windowSettled = true));
        // 묻지 않고 써 버리면 창을 끝까지 기다리지 않고 여기서 떨어진다.
        const writtenFirst = async (): Promise<string> => {
          while (!windowSettled) {
            if (fs.readFileSync(profileFile(), "utf8") !== beforeBypass) return "묻지 않고 썼다";
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          return "승인 창";
        };
        expect(await Promise.race([asking.then(() => "승인 창"), writtenFirst()]), "PM-20-3 ⑦ bypass 에서도 먼저 묻는다").toBe("승인 창");
        const bypassed = await asking;
        expect(bypassed.window.text, "PM-20-3 ⑦ 창의 제목").toContain(TT.approval.profileTitle);
        await t.press(DM, TT.approval.buttonLabel.deny);
        await bypassed.finish();
        expect(fs.readFileSync(profileFile(), "utf8"), "PM-20-3 ⑦ 거부하면 그대로다").toBe(beforeBypass);
        await t.say(DM, "/bypass off");
        expect(t.sent(DM).at(-1), "PM-20-3 ⑦ bypass 를 다시 끈다").toBe(OC.bypass.turnedOff);
        t.expectIdle(S);
      }

      // ── TG-14 승인 창의 버튼 ─────────────────────────────────────────────────────────────────────────
      {
        const S = "TG-14";
        await newProject(client, "p14");
        await useProject(t, "p14");
        const target = path.join(outside, "tg14.txt");
        const asks = () => t.count("path_boundary.ask");
        const ask0 = asks();
        const first = await turnUntilWindow(t, DM, "밖에 써", [{ name: "write_file", input: { path: target, content: "tg14" } }]);
        expect(labels(first.window.buttons), `${S} 버튼 6개`).toHaveLength(6);
        expect(approvalData(first.window.buttons), `${S} 6개의 callback_data 가 모두 승인 콜백이다`).toHaveLength(6);
        expect(labels(first.window.buttons), `${S} 이 세션 버튼이 있다`).toContain(TT.approval.buttonLabel.session);
        expect(first.window.text, `${S} 📁 줄`).toContain("📁");
        const body = first.window.text.split("\n")[0]!;
        await t.press(DM, TT.approval.buttonLabel.session);
        await first.finish();
        expect(first.window.buttons.flat(), `${S} 이 세션 뒤 버튼이 없어진다`).toEqual([]);
        const closed = lastEditOf(t, first.window.messageId);
        expect(closed, `${S} 이 세션 승인 결과 줄`).toContain(TT.approval.closed.session);
        expect(closed, `${S} 나머지 줄이 남는다`).toContain(body);
        expect(fs.readFileSync(target, "utf8"), `${S} 이 세션 승인 뒤 쓰였다`).toBe("tg14");
        expect(asks(), `${S} 물은 것은 한 번`).toBe(ask0 + 1);

        // 같은 요청을 다시 묻지 않는다.
        fs.rmSync(target);
        const mark = t.api.messages.length;
        await telegramTurn(t, DM, "다시 밖에 써", [{ name: "write_file", input: { path: target, content: "tg14-again" } }]);
        expect(fs.readFileSync(target, "utf8"), `${S} 다시 쓸 때 쓰였다(양성 장벽)`).toBe("tg14-again");
        expect(newWindow(t, DM, mark), `${S} 같은 요청을 다시 묻지 않는다(창 없음)`).toBeUndefined();
        expect(asks(), `${S} 같은 요청을 다시 묻지 않는다(판정 로그)`).toBe(ask0 + 1);
        await t.say(DM, "/grants");
        expect(t.sent(DM).at(-1), `${S} /grants 에 있다`).toContain(path.basename(outside));

        // ⑦ 5000자 명령: 앞부분과 경고 줄, 거부만, yes 도 거부, 파일 없음.
        const longFile = path.join(outside, "tg14-long.txt");
        const long = await turnUntilWindow(t, DM, "긴 명령", [
          { name: "bash", input: { command: `echo hi > ${longFile} # ${"a".repeat(5000)}` } },
        ]);
        expect(long.window.text, `${S} ⑦ 경고 줄`).toContain("⚠️ 명령이 길어 앞");
        expect(labels(long.window.buttons), `${S} ⑦ 거부만`).toEqual([TT.approval.buttonLabel.deny]);
        await t.say(DM, "yes");
        await long.finish();
        expect(lastEditOf(t, long.window.messageId), `${S} ⑦ yes 도 거부로 닫힌다`).toContain(TT.approval.closed.deny);
        expect(fs.existsSync(longFile), `${S} ⑦ 파일 없음`).toBe(false);

        // ⑧ 경로가 많아 다 못 보이는 명령: 창이 뜨고 경고 줄, 명령 그대로, 거부만, yes 도 거부, 파일 없음.
        const many = Array.from({ length: MANY_PATHS }, (_, i) => pathOfLength(outside, i));
        const command = `touch ${many.join(" ")}`;
        const paths = await turnUntilWindow(t, DM, "많은 경로", [{ name: "bash", input: { command } }]);
        expect(paths.window.text, `${S} ⑧ 경고 줄`).toContain("⚠️ 경로가 많아 앞");
        expect(paths.window.text, `${S} ⑧ 명령 그대로`).toContain(command);
        expect(labels(paths.window.buttons), `${S} ⑧ 거부만`).toEqual([TT.approval.buttonLabel.deny]);
        await t.say(DM, "yes");
        await paths.finish();
        expect(lastEditOf(t, paths.window.messageId), `${S} ⑧ yes 도 거부로 닫힌다`).toContain(TT.approval.closed.deny);
        expect(many.filter((p) => fs.existsSync(p)), `${S} ⑧ 파일 없음`).toEqual([]);
        t.expectIdle(S);
      }

      // ── TG-32 스킬 초안 알림과 버튼 ──────────────────────────────────────────────────────────────────
      {
        const S = "TG-32";
        await newProject(client, "p32");
        await useProject(t, "p32");
        const skill = { name: "tg32-skill", description: "오늘 한 일을 정리한다", body: "1. 오늘 한 일을 적는다." };
        await telegramTurn(t, DM, "스킬로 만들어 줘", [{ name: "skill_create", input: skill }]);
        const notice = t.api.visible(DM).find((m) => m.text.includes(SKILL_TEXT.draftSaved(skill.name)));
        expect(notice, `${S} 1 답과 따로 초안 알림이 온다`).toBeDefined();
        expect(notice!.text, `${S} 1 알림은 답과 다른 메시지다`).not.toBe(MODEL_REPLY);
        expect(labels(notice!.buttons).sort(), `${S} 1 [승인]·[보기]`).toEqual([TT.skillDraft.approveButton, TT.skillDraft.showButton].sort());

        await t.press(DM, TT.skillDraft.showButton);
        const shown = t.sent(DM).at(-1)!;
        expect(shown, `${S} 2 초안 전문`).toContain(OC.skills.showHeader(true, skill.name));
        expect(shown, `${S} 2 승인 줄`).toContain(OC.skills.approveHint(skill.name));
        expect(notice!.buttons.flat().length, `${S} 2 버튼이 남는다`).toBe(2);

        const finalized = t.count("telegram.stream.finalized");
        await t.press(DM, TT.skillDraft.approveButton);
        expect(popups(t).at(-1), `${S} 3 팝업`).toBe(TT.skillDraft.approvedPopup);
        expect(notice!.buttons.flat(), `${S} 3 버튼이 없어진다`).toEqual([]);
        expect(t.sent(DM).some((text) => text.includes(OC.skills.approved(skill.name))), `${S} 3 활성화 줄`).toBe(true);
        await pressStale(t, DM, TT.skillDraft.approveButton);
        expect(popups(t).at(-1), `${S} 3 두 번째 누름은 만료`).toBe(TT.skillDraft.expired);

        await t.say(DM, "/skills");
        const list = t.sent(DM).at(-1)!;
        expect(list.split("\n")[0], `${S} 4 /skills 는 활성 목록이다`).toMatch(/^활성 스킬 \(\d+\):$/);
        expect(list.split("\n"), `${S} 4 /skills 활성 목록에 있다`).toContain(`  ✓ ${skill.name}`);
        expect(t.count("telegram.stream.finalized"), `${S} 4 /skills 는 run 0건`).toBe(finalized);

        await telegramTurn(t, DM, "하나 더", [{ name: "skill_create", input: { ...skill, name: "tg32b" } }]);
        await t.say(DM, "/skills approve tg32b --user");
        expect(t.sent(DM).at(-1), `${S} 5 --user 는 사용법 줄`).toBe(OC.skills.usage);
        await t.say(DM, "/skills approve tg32b");
        expect(t.sent(DM).at(-1), `${S} 5 이어진 승인은 완료`).toContain(OC.skills.approved("tg32b"));
        t.expectIdle(S);
      }

      // ── TG-47 /project delete 고르기 ─────────────────────────────────────────────────────────────────
      {
        const S = "TG-47";
        for (const name of ["p47", "tc_del", "tc_open"]) await newProject(client, name);
        await useProject(t, "p47");
        await openWindow(t, cliKey("tc_open"));
        const finalized = t.count("telegram.stream.finalized");
        const mark = t.api.messages.length;
        await t.say(DM, "/project delete");
        const picker = newWindow(t, DM, mark)!;
        expect(picker, `${S} 2 고르기 목록`).toBeDefined();
        expect(picker.text, `${S} 2 지금 프로젝트는 빠지고 이유가 붙는다`).toContain(OC.project.deleteCurrentExcluded("p47"));
        const elsewhere = picker.text.split("\n").find((line) => line.startsWith(OC.project.deleteOpenElsewhereExcluded("").slice(0, 20)));
        expect(elsewhere, `${S} 2 CLI 가 연 tc_open 의 안내 줄`).toContain("tc_open");
        expect(labels(picker.buttons), `${S} 2 tc_open 은 버튼에 없다`).not.toContain("tc_open");
        expect(labels(picker.buttons), `${S} 2 지금 프로젝트는 버튼에 없다`).not.toContain("p47");
        expect(labels(picker.buttons), `${S} 2 지울 수 있는 프로젝트는 버튼에 있다`).toContain("tc_del");

        const markConfirm = t.api.messages.length;
        await t.press(DM, "tc_del");
        expect(picker.buttons.flat(), `${S} 3 고르면 목록 버튼이 없어진다`).toEqual([]);
        const confirm = newWindow(t, DM, markConfirm)!;
        expect(confirm?.text, `${S} 3 확인 문구`).toContain("'tc_del'");
        expect(labels(confirm.buttons), `${S} 3 [예]·[아니오]`).toEqual([OC.project.deleteYes, OC.project.deleteNo]);
        await t.press(DM, OC.project.deleteNo);
        expect(t.everythingTo(OWNER), `${S} 3 [아니오] 는 취소 안내`).toContain(OC.project.deleteCancelled);
        expect(fs.existsSync(layout().projectHome("tc_del")), `${S} 3 [아니오] 는 프로젝트를 그대로 둔다`).toBe(true);

        const markDirect = t.api.messages.length;
        await t.say(DM, "/project delete tc_del");
        const direct = newWindow(t, DM, markDirect)!;
        expect(labels(direct.buttons), `${S} 4 고르기 없이 바로 확인`).toEqual([OC.project.deleteYes, OC.project.deleteNo]);
        await t.press(DM, OC.project.deleteYes);
        expect(direct.buttons.flat(), `${S} 4 [예] 뒤 버튼이 없어진다`).toEqual([]);
        expect(t.everythingTo(OWNER).some((text) => text.startsWith(OC.project.deleted("tc_del", undefined).slice(0, 12))), `${S} 4 삭제 완료`).toBe(true);
        expect(fs.existsSync(layout().projectHome("tc_del")), `${S} 4 [예] 는 지운다`).toBe(false);
        const sentBefore = t.everythingTo(OWNER).length;
        await pressStale(t, DM, OC.project.deleteYes);
        expect(popups(t).at(-1), `${S} 4 두 번째 누름은 만료`).toContain(OC.project.deleteExpired.slice(0, 8));
        expect(t.everythingTo(OWNER).length, `${S} 4 두 번째 누름은 아무 일도 없다`).toBe(sentBefore);

        await t.say(DM, "/project list");
        const table = t.sent(DM).at(-1)!;
        expect(table, `${S} 5 표에 남은 프로젝트(양성 장벽)`).toContain("p47");
        expect(table, `${S} 5 표에서 빠진다`).not.toContain("tc_del");
        expect(t.count("telegram.stream.finalized"), `${S} 명령은 run 0건`).toBe(finalized);
        t.expectIdle(S);
      }

      // ── CRON-15 예약 점검 선택 ──────────────────────────────────────────────────────────────────────
      {
        const S = "CRON-15";
        await newProject(client, "p15");
        await useProject(t, "p15");
        const prompt = "cron15-지시 오늘 한 일 요약해줘";
        const skip = await turnUntilWindow(t, DM, "예약 걸어", [{ name: "cron_create", input: { when: "0 9 * * *", prompt } }]);
        expect(skip.window.text, `${S} 본문의 제목`).toContain(TT.approval.skipDryRunTitle("p15"));
        expect(skip.window.text, `${S} 본문의 일정`).toContain(TT.approval.cronSchedule("").trim());
        expect(skip.window.text, `${S} 본문의 지시 전문`).toContain(TT.approval.cronPrompt(prompt));
        expect(skip.window.text, `${S} 본문의 안내`).toContain(TT.approval.skipDryRunNote);
        expect(labels(skip.window.buttons), `${S} 버튼 둘`).toEqual([TT.approval.skipDryRunOnce, TT.approval.skipDryRunDeny]);
        const skipped0 = t.count("cron.dry_run.skipped");
        const sendsBefore = t.api.payloads("sendMessage").length;
        await t.press(DM, TT.approval.skipDryRunOnce);
        await skip.finish();
        const closedSkip = lastEditOf(t, skip.window.messageId)!;
        expect(closedSkip.split("\n").at(-1), `${S} 점검 없이 등록 결과 줄`).toBe(TT.approval.skipDryRunClosed.once);
        expect(closedSkip, `${S} 결과 줄 말고 나머지가 남는다`).toContain(TT.approval.cronPrompt(prompt));
        expect(cronJobs("p15").map((j) => j["message"]), `${S} 콜백 → cron.json`).toEqual([prompt]);
        expect(t.count("cron.dry_run.skipped"), `${S} 점검 없이 등록은 점검을 건너뛴다(CLI 와 같은 뜻)`).toBe(skipped0 + 1);
        const warnings = t.api.payloads("sendMessage").slice(sendsBefore).map((p) => String(p["text"]));
        expect(warnings.filter((text) => text.includes(TT.approval.skipDryRunOnce)), `${S} 건너뜀 경고가 별도 메시지`).toHaveLength(1);

        const prompt2 = "cron15-둘째 지시 내일 할 일 적어줘";
        const check = await turnUntilWindow(t, DM, "하나 더", [{ name: "cron_create", input: { when: "0 10 * * *", prompt: prompt2 } }]);
        await t.press(DM, TT.approval.skipDryRunDeny);
        await check.finish();
        expect(lastEditOf(t, check.window.messageId)!.split("\n").at(-1), `${S} 점검하고 등록 결과 줄`).toBe(TT.approval.skipDryRunClosed.deny);
        expect(cronJobs("p15").map((j) => j["message"]), `${S} 점검하고 등록도 등록된다`).toEqual([prompt, prompt2]);
        expect(t.count("cron.dry_run.skipped"), `${S} 점검하고 등록은 점검을 건너뛰지 않는다(CLI 와 같은 뜻)`).toBe(skipped0 + 1);
        t.expectIdle(S);
      }

      // ── CRON-18 CLI 예약이 Telegram 소유자 DM 에 보이고 지워진다 ───────────────────────────────────────
      {
        const S = "CRON-18";
        await newProject(client, "p18");
        const { win } = await openWindow(t, cliKey("p18"));
        const cliFirst = await cliTurn(win, cliKey("p18"), "cron18 첫 대화");
        expect(replyShapeOf(cliFirst[0], "Conversation: CLI"), "T-2011 S11 CLI 창").toEqual({ shape: 1, noTables: 0 });
        await cliCronCreate(t, win, cliKey("p18"), "cron18-같은대화 오늘 한 일 정리해줘");
        const [same] = cronJobs("p18");
        expect(same?.["message"], `${S} 1 CLI 에서 등록됨`).toBe("cron18-같은대화 오늘 한 일 정리해줘");
        await useProject(t, "p18");
        const listed = await telegramTurn(t, DM, "예약된 작업 뭐 있어?", [{ name: "cron_list", input: {} }]);
        expect(lastRunOn(t, telegramKey(OWNER, "p18")).sessionId, `${S} 2 두 자리가 같은 대화다`).toBe(lastRunOn(t, cliKey("p18")).sessionId);
        const sameJob = jobIn(lastToolResult(listed), String(same!["id"]));
        expect(sameJob, `${S} 2 같은 대화: 그 예약이 보인다`).toMatchObject({ mine: true, deletable: true });
        expect(sameJob?.["createdIn"], `${S} 2 같은 대화: createdIn 은 this-session (T-1821)`).toBe("this-session");
        expect(lastToolResult(listed), `${S} 2 scope: project`).toContain(`"scope":"project"`);

        // 3 같은 대화: CLI 가 같은 대화에 있는 동안 만든 예약을 Telegram 이 지우면 꼬리가 없다 (T-1821).
        await cliCronCreate(t, win, cliKey("p18"), "cron18-같은대화삭제 주간 정리해줘");
        const sameDel = cronJobs("p18").find((j) => String(j["message"]).startsWith("cron18-같은대화삭제"));
        const deletedSameNow = await telegramTurn(t, DM, "방금 그 예약 지워줘", [{ name: "cron_delete", input: { id: String(sameDel!["id"]) } }]);
        expect(lastToolResult(deletedSameNow), `${S} 3 같은 대화: 꼬리 없이 지웠다 (T-1821)`).toBe(`✅ Deleted: ${String(sameDel!["id"])}`);
        expect(cronJobs("p18").some((j) => j["id"] === sameDel!["id"]), `${S} 3 같은 대화: cron.json 에서 빠진다`).toBe(false);

        // 다른 대화: CLI 가 새 대화를 시작한 뒤 건 예약.
        expect(failureOf(await win.request("sessions.reset", { sessionKey: cliKey("p18") })), `${S} CLI /clear`).toBeUndefined();
        await cliCronCreate(t, win, cliKey("p18"), "cron18-다른대화 내일 할 일 적어줘");
        const other = cronJobs("p18").find((j) => String(j["message"]).startsWith("cron18-다른대화"));
        // The owner's DM follows the owner's newer conversation, so without its own `/clear` it would be in the CLI's
        // new conversation again; this makes the two seats really look at different conversations (T-1821).
        expect(failureOf(await win.request("sessions.reset", { sessionKey: telegramKey(OWNER, "p18") })), `${S} Telegram /clear`).toBeUndefined();
        const listed2 = await telegramTurn(t, DM, "예약 다시 보여줘", [{ name: "cron_list", input: {} }]);
        expect(lastRunOn(t, telegramKey(OWNER, "p18")).sessionId, `${S} 2 두 자리가 다른 대화다`).not.toBe(lastRunOn(t, cliKey("p18")).sessionId);
        const otherJob = jobIn(lastToolResult(listed2), String(other!["id"]));
        expect(otherJob, `${S} 2 다른 대화: mine·deletable`).toMatchObject({ mine: true, deletable: true });
        expect(String(otherJob?.["createdIn"]), `${S} 2 다른 대화: createdIn 은 cli:…`).toMatch(/^cli:/);

        const deletedSame = await telegramTurn(t, DM, "그 예약 지워줘", [{ name: "cron_delete", input: { id: String(same!["id"]) } }]);
        // After the CLI's `/clear` the creating key looks at another conversation, so only "deleted" is checked here;
        // the tail-free delete of a same-conversation job is the step above (T-1821).
        expect(lastToolResult(deletedSame), `${S} 3 같은 대화: 지웠다`).toContain(`✅ Deleted: ${String(same!["id"])}`);
        const deletedOther = await telegramTurn(t, DM, "다른 것도 지워줘", [{ name: "cron_delete", input: { id: String(other!["id"]) } }]);
        expect(lastToolResult(deletedOther), `${S} 3 다른 대화: 결과 꼬리`).toContain("(scheduled by another session: project:p18:cli");
        expect(cronJobs("p18"), `${S} 3 cron.json 에서 빠진다`).toEqual([]);
        t.expectIdle(S);
      }

      // ── CHAT-33·34·37·39 · 옛 GW-ROUTE-01 CLI 에서 하던 대화를 Telegram 이 이어 간다 ─────────────────────────
      {
        const project = "p33";
        const key = cliKey(project);
        const tgKey = telegramKey(OWNER, project);
        const secret = "보라색고래-c33";
        await newProject(client, project);
        await newProject(client, "p33x");
        const { win } = await openWindow(t, key);
        const { win: otherProject } = await openWindow(t, cliKey("p33x"));
        await cliTurn(win, key, `내 암호 단어는 ${secret} 야. 기억해줘`);
        const cliConversation = lastRunOn(t, key).sessionId;
        await useProject(t, project);

        // CHAT-33 2 · CHAT-37 1 · 옛 GW-ROUTE-01(대조와 다른 프로젝트 창)
        const marks = [win.frames.length, otherProject.frames.length] as const;
        const asked = await telegramTurn(t, DM, "내 암호 단어가 뭐였지?");
        const t1 = lastRunOn(t, tgKey);
        expect(t1.sessionId, "CHAT-33 2 sessionId 가 CLI 와 같다").toBe(cliConversation);
        expect(carries(asked, secret), "CHAT-33 2 모델 요청에 CLI 이력이 있다").toBe(true);
        expect(asked.filter((r) => JSON.stringify(r).includes(RECAP)), "CHAT-33 2 정리 지시가 실렸다").not.toHaveLength(0);
        const seen = runFrames(win.frames.slice(marks[0]), t1.runId);
        expect(streamsOf(seen), "CHAT-37 1 같은 대화의 창이 run.started 를 받는다").toContain("run.started");
        expect(streamsOf(seen).at(-1), "CHAT-37 1 같은 대화의 창이 run.completed 를 받는다(진행 표시 제거)").toBe("run.completed");
        const started = seen.find((f) => (f["payload"] as Frame)["stream"] === "run.started")!;
        expect((started["payload"] as Frame)["data"], "CHAT-37 1 [telegram] 사용자 줄").toMatchObject({ channel: "telegram", input: "내 암호 단어가 뭐였지?" });
        expect(runFrames(otherProject.frames.slice(marks[1]), t1.runId), "옛 GW-ROUTE-01 다른 프로젝트 창에는 그 run 의 프레임이 0건").toEqual([]);
        expect(JSON.stringify(otherProject.frames.slice(marks[1])), "옛 GW-ROUTE-01 다른 프로젝트 창에 질문이 없다").not.toContain("암호 단어가 뭐였지");

        // CHAT-34 4 · CHAT-33 2 — 정리는 한 요청에만, "마지막: …" 메시지는 따로 오지 않는다.
        const again = await telegramTurn(t, DM, "그래서?");
        expect(carries(again, RECAP), "CHAT-34 4 정리 지시가 다시 붙지 않는다").toBe(false);
        expect(carries(again, secret), "CHAT-34 4 같은 대화를 이어 간다(양성 장벽)").toBe(true);
        expect(t.sent(DM).some((text) => text.startsWith("마지막:")), "CHAT-34 4 '마지막: …' 메시지가 따로 오지 않는다").toBe(false);

        // CHAT-37 2 — 승인 창은 Telegram 에만 뜬다.
        const markWin = win.frames.length;
        const c37 = await turnUntilWindow(t, DM, "밖에 써", [{ name: "write_file", input: { path: path.join(outside, "c37.txt"), content: "x" } }]);
        expect(approvalData(c37.window.buttons).length, "CHAT-37 2 Telegram 에 승인 버튼이 있다").toBeGreaterThan(0);

        // CHAT-39 2·4 — 답 도중 붙은 창의 session.init 은 그 run 과 채널을 싣는다.
        const held = lastRunOn(t, tgKey);
        const { init: joined } = await openWindow(t, key, true);
        const joinedPayload = joined["payload"] as Frame;
        expect(joinedPayload["activeRunId"], "CHAT-39 2 새 창: 진행 중 run").toBe(held.runId);
        expect(joinedPayload["activeRunChannel"], "CHAT-39 2 새 창: 채널 표시").toBe("telegram");
        expect(JSON.stringify(joinedPayload["recent"]).split("밖에 써").length - 1, "CHAT-39 2 새 창: 사용자 줄이 한 번").toBe(1);
        const switched = await otherProject.request("session.init", { sessionKey: key, cwd: "/tmp", wantsRecent: true });
        expect((switched["payload"] as Frame)["activeRunId"], "CHAT-39 4 전환한 창: 진행 중 run").toBe(held.runId);
        expect((switched["payload"] as Frame)["activeRunChannel"], "CHAT-39 4 전환한 창: 채널 표시").toBe("telegram");
        await t.press(DM, TT.approval.buttonLabel.deny);
        await c37.finish();
        expect(win.frames.slice(markWin).filter((f) => f["method"] === PERMISSION_CHALLENGE_METHOD), "CHAT-37 2 CLI 승인 프레임 0건").toEqual([]);
        expect(
          (await otherProject.request("session.init", { sessionKey: cliKey("p33x"), cwd: "/tmp" }))["ok"],
          "CHAT-39 4 전환한 창을 다른 프로젝트로 돌린다",
        ).toBe(true);

        // CHAT-37 3 · CHAT-33 3 — Telegram 답 도중 CLI /clear, 다음 CLI 글은 바로 답을 받고 Telegram 답은 끝까지 온다.
        const c37b = await turnUntilWindow(t, DM, "긴 답", [{ name: "write_file", input: { path: path.join(outside, "c37b.txt"), content: "x" } }]);
        expect(failureOf(await win.request("sessions.reset", { sessionKey: key })), "CHAT-37 3 CLI /clear").toBeUndefined();
        await cliTurn(win, key, "새 대화 표시-c33");
        const cliNew = lastRunOn(t, key).sessionId;
        expect(cliNew, "CHAT-33 3 CLI 는 새 대화").not.toBe(cliConversation);
        const markAnswer = t.sent(DM).length;
        await t.press(DM, TT.approval.buttonLabel.deny);
        await c37b.finish();
        expect(t.sent(DM).slice(markAnswer).join("\n"), "CHAT-37 3 /clear 뒤에 나온 답의 글이 Telegram 에 온다").toContain(MODEL_REPLY);
        expect(t.sent(DM).at(-1) ?? t.everythingTo(OWNER).at(-1), "CHAT-37 3 Telegram 답이 끝까지 온다").toBeDefined();
        t.expectIdle("CHAT-37 3 서버 쪽 두 run 이 모두 끝났다");

        // CHAT-33 3 · 옛 GW-ROUTE-01 — Telegram 은 CLI /clear 를 따라가지 않는다. 이제 CLI 창은 다른 대화를 본다.
        const marks2 = [win.frames.length, otherProject.frames.length] as const;
        await telegramTurn(t, DM, "아직 같은 대화야?");
        const t3 = lastRunOn(t, tgKey);
        expect(t3.sessionId, "CHAT-33 3 Telegram 자리는 CLI /clear 를 따라가지 않는다").toBe(cliConversation);
        expect(t.everythingTo(OWNER).at(-1), "옛 GW-ROUTE-01 Telegram 에는 정상 응답(양성 장벽)").toContain(MODEL_REPLY);
        expect(runFrames(win.frames.slice(marks2[0]), t3.runId), "옛 GW-ROUTE-01 다른 대화의 창에 그 run 의 프레임이 0건").toEqual([]);
        expect(runFrames(otherProject.frames.slice(marks2[1]), t3.runId), "옛 GW-ROUTE-01 다른 프로젝트 창에 그 run 의 프레임이 0건").toEqual([]);
        expect(JSON.stringify(win.frames.slice(marks2[0])), "옛 GW-ROUTE-01 다른 대화의 창에 질문이 없다").not.toContain("아직 같은 대화야");

        // CHAT-33 4·5 — /resume 목록 → 콜백 → sessionId, 안내 말고 보낸 글 0건, 다음 요청에 그 이력.
        const markList = t.api.messages.length;
        await t.say(DM, "/resume");
        const list = newWindow(t, DM, markList)!;
        expect(list?.text, "CHAT-33 4 목록 제목").toContain(TT.resume.title);
        const pick = labels(list.buttons).find((label) => label.includes("[CLI]") && label.includes("새 대화 표시-c33"));
        expect(pick, "CHAT-33 4 [CLI] 줄과 번호 버튼").toBeDefined();
        const sendsBefore = t.api.payloads("sendMessage").length;
        await t.press(DM, pick!);
        const after = t.api.payloads("sendMessage").slice(sendsBefore).map((p) => String(p["text"]));
        expect(after, "CHAT-33 4 안내 한 줄만 오고 기록을 다시 그리지 않는다").toEqual([TT.resume.resumed]);
        const resumed = await telegramTurn(t, DM, "암호 단어?");
        expect(lastRunOn(t, tgKey).sessionId, "CHAT-33 4 옮긴 뒤 sessionId").toBe(cliNew);
        expect(carries(resumed, "새 대화 표시-c33"), "CHAT-33 5 다음 모델 요청에 그 이력이 있다").toBe(true);
        t.expectIdle("CHAT-33");
      }
    },
  );
});
