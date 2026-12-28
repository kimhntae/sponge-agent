/**
 * T-2289 — 전달된 글 속 주소가 앨범과 보류된 턴을 지나서도 "사용자가 준 주소"가 되지 않는다 (PM-33).
 * 진짜 어댑터·런타임이 남긴 기록을 진짜 `WebAddressGate` 에 읽힌다. 전달 표시를 여기서 붙이지 않는다 — 붙이는 쪽
 * (`adapter-forwarded-text`)과 읽는 쪽(`web-address-gate`·`web-address-origins`)이 어긋나는 것을 잡는 테스트다.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { mayReturnExternalText } from "../../../../src/app/security/tool-capability-tables.js";
import { WebAddressGate } from "../../../../src/app/security/web-address-gate.js";
import { WebGrantStore } from "../../../../src/app/security/web-grant-store.js";
import type { ProfilesAccessor } from "../../../../src/contracts/models/profiles-accessor.js";
import type { TranscriptEntryShape } from "../../../../src/contracts/runtime.js";
import type { ApprovalRequest } from "../../../../src/contracts/security/approval.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { readWebAddress } from "../../../../src/core/security/web-address.js";
import { saveDefaultModel } from "../../../../src/platform/config/model-config.js";
import type { FakeUser } from "../../../helpers/fake-telegram-api.js";
import { jpeg } from "../../../helpers/photo-bytes.js";
import { DM, OWNER, startTelegram, topic, type Telegram } from "../../../helpers/telegram-fake-api-adapter.js";

const T = telegramText("ko");
const NEW = topic(700);
const ORIGIN = { type: "user", date: 1, sender_user: { id: 9, is_bot: false, first_name: "글쓴이" } };
const ADDRESS = "https://fwd.test/x";
const TEXT = `좋은 글이에요 ${ADDRESS}`;

const ASKED = {
  outcome: { ok: false, reason: "denied", site: "fwd.test" },
  windows: [{ kind: "web-address", webAddress: { site: "fwd.test", addresses: [ADDRESS], from: "page" } }],
};
const NOT_ASKED = { outcome: { ok: true }, windows: [] };

const send = (t: Telegram, forwarded: boolean, user: FakeUser) =>
  t.api.handled(t.api.sendFromUser(user, { text: TEXT, ...(forwarded ? { forward_origin: ORIGIN } : {}) }).updateId);

/** 하나뿐인 실행이 남긴 기록에서 그 주소를 연다. 창에는 거부로 답한다. */
async function openAddress(t: Telegram, readWeb: boolean) {
  const run = t.runs[0]!;
  const key = normalizeStoreSessionKey(run.sessionKey);
  const trust = run.input.sessionTrust;
  if (trust === undefined) throw new Error("실행에 신뢰 판정이 없다");
  const record = t.runtime.getSessionTranscript(key);
  const said = record.filter((entry) => entry.role === "user" && entry.text.includes(ADDRESS));
  expect(said).toHaveLength(1);
  const page: TranscriptEntryShape = {
    role: "tool",
    toolName: "web_fetch",
    input: { url: "https://a.test/" },
    result: { text: "주소가 없는 본문" },
    runId: record[0]!.runId,
  };
  const gate = new WebAddressGate({
    grants: new WebGrantStore({ file: { read: () => [], update: () => true } }),
    loadRecord: async () => ({ entries: readWeb ? [...record, page] : record, complete: true }),
    carriesOthersText: mayReturnExternalText,
  });
  const windows: ApprovalRequest[] = [];
  const outcome = await gate.authorize(
    {
      key,
      getTrust: () => trust,
      getRunId: () => "next",
      getChannelType: () => "telegram",
      getConversation: () => ({ sessionKey: key, sessionId: "s1" }),
      requestApproval: async (request) => {
        windows.push(request);
        return "deny";
      },
    },
    { toolName: "web_fetch", uses: [readWebAddress(ADDRESS)!] },
  );
  return { outcome, windows, typed: "typed" in said[0]! ? said[0].typed : "키 없음" };
}

/** 웹 글을 읽기 전에는 묻지 않고, 읽은 뒤에는 `expected` 다. */
async function expectAfterReading(t: Telegram, expected: typeof ASKED | typeof NOT_ASKED): Promise<void> {
  expect(t.runs).toHaveLength(1);
  // 직접 친 글의 줄에만 칸이 있다 — 묻는지와 짝이 맞아야 한다 (T-2289).
  const typed = expected === NOT_ASKED ? true : "키 없음";
  expect(await openAddress(t, false)).toEqual({ ...NOT_ASKED, typed });
  const after = await openAddress(t, true);
  expect(after.windows).toHaveLength(expected.windows.length);
  expect(after).toMatchObject({ ...expected, typed });
}

/** 저장된 기본 모델이 사라진 설정. `state.gone` 을 끄면 멀쩡해진다. */
async function goneModel() {
  const dir = await mkdtemp(path.join(tmpdir(), "forwarded-address-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, "sponge.config.json");
  await saveDefaultModel(configPath, "anthropic/gone");
  const state = { gone: true };
  const profiles = ["claude-a", "claude-b"].map((model) => ({ profileId: `anthropic/${model}`, provider: "anthropic", model, isDefault: false }));
  const profilesAccessor = {
    getProfiles: async () => ({
      profiles,
      defaultModelMismatch: state.gone
        ? { matched: false, savedProfileId: "anthropic/gone", fallbackProfileId: "anthropic/claude-a" }
        : { matched: true },
    }),
    getCachedProfiles: () => undefined,
    getContextWindow: () => undefined,
    pickerProfiles: (all: readonly unknown[]) => [...all],
    refreshForPicker: async () => undefined,
    refreshIfStale: async () => undefined,
  } as unknown as ProfilesAccessor;
  return { state, adapter: { profilesAccessor, configPath } };
}

describe("앨범 캡션 속 주소 (T-2289)", () => {
  it.each([
    ["PM-33 A1 전달된 앨범의 캡션 속 주소는 묻는다 — 캡션 장만 전달", [true, false], ASKED],
    ["PM-33 A1 전달된 앨범의 캡션 속 주소는 묻는다 — 캡션 없는 장만 전달", [false, true], ASKED],
    ["PM-33 A2 직접 보낸 앨범의 캡션 속 주소는 묻지 않는다", [false, false], NOT_ASKED],
  ] as const)("%s", async (_name, [first, second], expected) => {
    const t = await startTelegram();
    t.api.sendPhoto(DM, { files: [{ bytes: jpeg("a") }], caption: TEXT, group: "g", ...(first ? { forwardOrigin: ORIGIN } : {}) });
    await t.api.handled(
      t.api.sendPhoto(DM, { files: [{ bytes: jpeg("b") }], group: "g", ...(second ? { forwardOrigin: ORIGIN } : {}) }).updateId,
    );
    while (t.timers.length > 0) t.fireTimer();
    await t.finalized(1);
    expect(t.runs[0]!.input.pictures).toHaveLength(2);
    await expectAfterReading(t, expected);
  });
});

describe("보류됐다 풀린 글 속 주소 (T-2289)", () => {
  it.each([
    ["PM-33 A3 모델 질문에 보류됐다 풀린 전달 글 속 주소는 묻는다", true, ASKED],
    ["PM-33 A4 모델 질문에 보류됐다 풀린 직접 친 글 속 주소는 묻지 않는다", false, NOT_ASKED],
  ] as const)("%s", async (_name, forwarded, expected) => {
    const model = await goneModel();
    const t = await startTelegram({ adapter: model.adapter });
    await send(t, forwarded, DM);
    expect(t.runs).toHaveLength(0);
    model.state.gone = false;
    await t.api.handled(t.api.say(DM, "2").updateId);
    await t.finalized(1);
    await expectAfterReading(t, expected);
  });

  it.each([
    ["PM-33 A5 프로젝트 고르기에 보류됐다 풀린 전달 글 속 주소는 묻는다", true, ASKED],
    ["PM-33 A6 프로젝트 고르기에 보류됐다 풀린 직접 친 글 속 주소는 묻지 않는다", false, NOT_ASKED],
  ] as const)("%s", async (_name, forwarded, expected) => {
    const t = await startTelegram({ projects: { names: ["daily", "crawl"] } });
    await send(t, forwarded, NEW);
    expect(t.runs).toHaveLength(0);
    expect(t.texts(NEW).at(-1)).toBe(T.project.topicPick);
    await t.api.handled(t.api.press(NEW, "crawl"));
    await t.finalized(1);
    await expectAfterReading(t, expected);
  });
});

describe("바로 도는 글의 직접 친 글 칸 (T-2289)", () => {
  const GROUP: FakeUser = { chatId: -1001, chatType: "supergroup", fromId: OWNER };
  const lineOf = (t: Telegram, run: number) => t.runtime.getSessionTranscript(normalizeStoreSessionKey(t.runs[run]!.sessionKey)).filter((e) => e.role === "user").at(-1)!;

  it.each([
    ["PM-33 A7 1:1 에 직접 친", DM],
    ["PM-33 A8 프로젝트에 묶인 토픽에 직접 친", topic(400)],
  ])("%s 주소는 묻지 않는다", async (_name, user) => {
    const t = await startTelegram({ projects: { names: ["home"], bindings: { [telegramBindingKey(OWNER, 400)]: "home" } } });
    await send(t, false, user);
    await t.finalized(1);
    await expectAfterReading(t, NOT_ASKED);
  });

  it("A9 그룹에서는 직접 친 글에만 칸이 있다 — 전달한 글에는 표시도 없다", async () => {
    const t = await startTelegram({ adapter: { allowedChatIds: [-1001] } });
    await send(t, false, GROUP);
    await t.settled();
    expect(lineOf(t, 0)).toMatchObject({ text: TEXT, typed: true });
    await send(t, true, GROUP);
    await t.settled();
    expect(t.runs).toHaveLength(2);
    expect(lineOf(t, 1).text).toBe(TEXT);
    expect(lineOf(t, 1)).not.toHaveProperty("typed");
  });

  it("A10 새 프로젝트의 첫 실행은 sponge 가 쓴 글이라 칸이 없다", async () => {
    const t = await startTelegram();
    await t.api.handled(t.api.say(DM, "/project new x").updateId);
    await t.finalized(1);
    expect(lineOf(t, 0).text).toBe("첫 실행 x");
    expect(lineOf(t, 0)).not.toHaveProperty("typed");
  });
});
