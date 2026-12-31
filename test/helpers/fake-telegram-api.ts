/**
 * 루프백 가짜 Telegram Bot API (T-1787). 진짜 grammy 가 `127.0.0.1` 의 빈 포트로 실제 HTTP 를 보낸다. 밖으로는 아무것도
 * 보내지 않는다.
 *
 * - **모르는 메서드는 성공으로 넘기지 않는다.** 404 로 답하고 기록하며, `close()` 가 그 기록으로 던진다.
 * - **업데이트**: `getUpdates` 의 offset 으로 확인된 것만 지운다. 새 것이 없으면 응답을 붙잡아 둔다. 타이머는 없다 —
 *   롱폴링 시간이 다 된 것처럼 빈 배열을 주려면 `endPoll()` 을 부른다.
 * - **버튼**: 이 서버가 받은 `reply_markup` 에서 글자로 고른다(`press`). 편집·삭제로 없어진 버튼은 누를 수 없다. 예전 화면의
 *   버튼은 `pressStale`, 지어낸 값은 `pressForged`(위조 거부 테스트만)로 따로 누른다.
 * - **실패**: 테스트가 `fail` 로 정한 것만 낸다. 서버는 토픽이 지워졌는지, HTML 이 맞는지 판단하지 않는다.
 * - **기다리기**: `until` 은 조건이 참이 될 때까지 이벤트 루프를 돈다. 시간 상한은 두지 않는다(부하에 흔들린다) — 끝내 참이
 *   안 되면 vitest 의 테스트 제한이 멈추고, 그때 `close()` 가 무엇을 기다리고 있었는지와 마지막 요청을 말하며 던진다.
 * - **"보내지 않았다"**: `handled(updateId)` 로 처리 경계를 지난 뒤 센다. grammy 는 한 묶음의 핸들러가 모두 끝난 다음에야
 *   더 큰 offset 으로 `getUpdates` 를 부르기 때문이다. run 의 전송은 핸들러 뒤에 나가므로 run 이 끝난 로그를 먼저 기다린다.
 *
 * **끝낼 때**: 어댑터를 먼저 멈추고 서버를 닫는다 — grammy 의 `stop()` 은 `getUpdates` 를 한 번 더 부른다.
 *
 * - **새 방식 글**(`rich_message`): 블록이 맞는지 판단하지 않는다. `rich` 에 받은 그대로, `text` 에 글자만 이어 둔다. 새 방식으로 바뀐
 *   글을 보통 글로 고치면 `rich` 가 없어진다. 응답에는 실제처럼 `text` 가 없다(실측 2026-12-14, T-2013).
 *
 * - **사진**: `sendPhoto` 가 파일을 두고 사진 업데이트를 넣는다. `getFile` 과 `/file/bot<token>/<경로>` 로 내준다. 받은 경로는
 *   `fileRequests` 에 쌓이고(파일은 `sendDocument`, 경로는 `documents/`), `holdFiles()` 는 풀어 줄 때까지 내려받기를 붙잡는다. 크기 판의 모양은 실측이 아니다.
 *
 * 응답 모양은 `@grammyjs/types` 5.2.0 에 맞췄고 **실측이 아니다**. 실측한 오류 글은 `TELEGRAM_ERRORS` 에 날짜와 함께 있다.
 * 이 서버의 성공 응답은 실제 Telegram 이 그렇게 한다는 근거가 아니다(이름이 바뀌었는지, 👀 를 받는지 등).
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** 오류 응답. `source` 는 그 글의 출처다. */
export type FakeApiError = {
  readonly code: number;
  readonly description: string;
  readonly retryAfter?: number;
  readonly source: string;
};

export const TELEGRAM_ERRORS = {
  conflict: { code: 409, description: "Conflict: terminated by other getUpdates request", source: "실측 2026-11-23" },
  replyNotFound: { code: 400, description: "Bad Request: message to be replied not found", source: "실측 2026-11-08 (T-943): 살아 있는 토픽" },
  threadNotFound: { code: 400, description: "Bad Request: message thread not found", source: "실측 2026-11-08 (T-943): 지운 토픽" },
  textEmpty: { code: 400, description: "Bad Request: message text is empty", source: "실측 2026-11-08 (T-943)" },
  queryTooOld: { code: 400, description: "Bad Request: query is too old", source: "실측 2026-11-18 (F-12): 글의 앞부분만" },
  fileTooBig: { code: 400, description: "Bad Request: file is too big", source: "실측 아님 — 알려진 문구 (T-2398)" },
  badRequest: { code: 400, description: "Bad Request", source: "실측 아님" },
  unauthorized: { code: 401, description: "Unauthorized", source: "실측 아님" },
  tooManyRequests: { code: 429, description: "Too Many Requests: retry after 1", retryAfter: 1, source: "실측 아님" },
  messageToEditNotFound: { code: 400, description: "Bad Request: message to edit not found", source: "실측 아님" },
  messageToDeleteNotFound: { code: 400, description: "Bad Request: message to delete not found", source: "실측 아님" },
  unknownMethod: { code: 404, description: "Not Found", source: "실측 아님" },
} as const satisfies Record<string, FakeApiError>;

type Payload = Record<string, unknown>;
export type FakeButton = { readonly text: string; readonly data: string };

/** 서버가 받은 요청 하나. `result` 는 답한 뒤에 채워진다. */
export type FakeRequest = {
  readonly method: string;
  readonly payload: Payload;
  outcome: "pending" | "ok" | "error" | "dropped" | "aborted";
  result?: unknown;
};

/** 화면의 글 하나 — 봇이 보낸 것만. `buttons` 는 지금 달린 버튼, `pastButtons` 는 예전에 달렸던 것까지. */
export type FakeMessage = {
  readonly chatId: number;
  readonly messageId: number;
  readonly threadId: number | undefined;
  text: string;
  rich?: { readonly blocks: readonly Record<string, unknown>[] } | undefined;
  buttons: FakeButton[][];
  readonly pastButtons: FakeButton[];
  deleted: boolean;
};

export type FakeFailure = {
  /** 이 요청에만. 없으면 그 메서드의 모든 요청. */
  readonly when?: (payload: Payload) => boolean;
  /** 몇 번 실패할지. 없으면 `clearFailures()` 까지 계속. */
  readonly times?: number;
  /** `drop` 은 처리하지 않고 연결을 끊는다. `dropAfter` 는 처리한 뒤 답만 잃는다. */
  readonly with: FakeApiError | "drop" | "dropAfter";
};

export type FakeTelegramOptions = {
  readonly username?: string;
  /** `getMe` 의 `has_topics_enabled`. */
  readonly topicsEnabled?: boolean;
};

export type FakeUser = { readonly chatId: number; readonly fromId?: number; readonly chatType?: "private" | "group" | "supergroup"; readonly topicId?: number };

/** 사진의 크기 판 하나. `announce` 는 업데이트에 적는 `file_size` 다 — `null` 이면 적지 않고, 없으면 실제 크기다. */
export type FakePhotoFile = {
  readonly bytes: Buffer;
  readonly width?: number;
  readonly announce?: number | null;
  readonly status?: number;
  readonly contentType?: string;
};
export type FakePhoto = {
  readonly files: readonly FakePhotoFile[];
  readonly caption?: string;
  readonly group?: string;
  readonly messageId?: number;
  /** 전달된 사진이면 그 출처(`forward_origin`). */
  readonly forwardOrigin?: Payload;
};

/** 파일로 보낸 메시지 하나. `name`·`type`·`announce` 가 `null` 이면 그 칸을 적지 않는다. */
export type FakeDocument = {
  readonly file: FakePhotoFile;
  readonly name?: string | null;
  readonly type?: string | null;
  readonly caption?: string;
  readonly group?: string;
  readonly forwardOrigin?: Payload;
  /** 메시지에 함께 싣는 다른 칸(GIF 의 `animation` 등). */
  readonly extra?: Payload;
};

const BOT_ID = 123456;
/** 진짜 토큰이 아니다. */
export const FAKE_TOKEN = `${BOT_ID}:FAKE-LOOPBACK-ONLY`;
/** 응답의 `date`. 시각을 보는 테스트는 없다. */
const DATE = 1_800_000_000;

/** 새 방식 글의 글자만, 읽는 순서대로 — 블록·항목·행은 줄바꿈, 칸은 ` | ` 로 잇는다. */
export function richText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const blocks = value.some((v) => typeof v === "object" && v !== null && !Array.isArray(v) && ["blocks", "items", "cells"].some((k) => k in v));
    const isBlocks = blocks || value.some((v) => ["paragraph", "pre"].includes((v as { type?: string } | null)?.type ?? ""));
    return value.map(richText).join(isBlocks ? "\n" : "");
  }
  const node = value as { text?: unknown; blocks?: unknown; items?: unknown; cells?: unknown[][] };
  if (node.cells) return node.cells.map((row) => row.map((cell) => richText(cell)).join(" | ")).join("\n");
  return richText(node.text ?? node.blocks ?? node.items ?? "");
}

export type FakeTelegramApi = Awaited<ReturnType<typeof startFakeTelegramApi>>;

export async function startFakeTelegramApi(options: FakeTelegramOptions = {}) {
  const requests: FakeRequest[] = [];
  const unknownCalls: string[] = [];
  const messages: FakeMessage[] = [];
  const failures: { method: string; left: number; rule: FakeFailure }[] = [];
  const waiting = new Set<string>();
  let queue: { update_id: number; [kind: string]: unknown }[] = [];
  let heldPoll: { request: FakeRequest; res: ServerResponse } | undefined;
  let nextUpdateId = 1000;
  let nextMessageId = 1;
  let nextTopicId = 500;
  let nextCallbackId = 1;
  let closed = false;
  let webhookInfo: { readonly result: unknown } | undefined;
  const files = new Map<string, FakePhotoFile & { readonly path?: string }>();
  const fileRequests: string[] = [];
  let filesHeld: Promise<void> | undefined;

  const bot = { id: BOT_ID, is_bot: true, first_name: "Fake", username: options.username ?? "fake_sponge_bot" };
  const chatOf = (id: number, type?: string) => ({ id, type: type ?? (id > 0 ? "private" : "supergroup") });

  // ── 답하기 ────────────────────────────────────────────────────────────────

  function answer(request: FakeRequest, res: ServerResponse, result: unknown): void {
    request.outcome = "ok";
    request.result = result;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result }));
  }

  function answerError(request: FakeRequest, res: ServerResponse, error: FakeApiError): void {
    request.outcome = "error";
    const parameters = error.retryAfter === undefined ? {} : { parameters: { retry_after: error.retryAfter } };
    res
      .writeHead(error.code, { "content-type": "application/json" })
      .end(JSON.stringify({ ok: false, error_code: error.code, description: error.description, ...parameters }));
  }

  /** 정해 둔 실패가 이 요청에 걸리면 그대로 답하고 `true`. */
  function answerFailure(request: FakeRequest, res: ServerResponse): boolean {
    const hit = failures.find((f) => f.method === request.method && f.left > 0 && (f.rule.when?.(request.payload) ?? true));
    if (!hit) return false;
    hit.left -= 1;
    if (hit.rule.with === "drop" || hit.rule.with === "dropAfter") {
      if (hit.rule.with === "dropAfter") methods[request.method]?.(request.payload);
      request.outcome = "dropped";
      res.destroy();
    } else {
      answerError(request, res, hit.rule.with);
    }
    return true;
  }

  // ── getUpdates ────────────────────────────────────────────────────────────

  function readyUpdates(payload: Payload) {
    const offset = Number(payload["offset"] ?? 0);
    queue = queue.filter((u) => u.update_id >= offset);
    return queue.slice(0, Number(payload["limit"] ?? 100));
  }

  function onGetUpdates(request: FakeRequest, res: ServerResponse): void {
    const ready = readyUpdates(request.payload);
    if (ready.length > 0 || !request.payload["timeout"]) {
      answer(request, res, ready);
      return;
    }
    // 같은 봇의 폴링이 둘이면 먼저 온 쪽을 끝낸다(글은 실측, 어느 쪽이 받는지는 실측 아님).
    if (heldPoll) answerError(heldPoll.request, heldPoll.res, TELEGRAM_ERRORS.conflict);
    const mine = { request, res };
    heldPoll = mine;
    res.on("close", () => {
      if (heldPoll !== mine) return;
      heldPoll = undefined;
      request.outcome = "aborted";
    });
  }

  /** 붙잡아 둔 폴링에 지금 답한다. 그 사이 정해 둔 실패가 있으면 실패로 답하고 업데이트는 그대로 남는다. */
  function endPoll(): void {
    const poll = heldPoll;
    if (!poll) throw new Error("붙잡아 둔 getUpdates 가 없다");
    heldPoll = undefined;
    if (!answerFailure(poll.request, poll.res)) answer(poll.request, poll.res, readyUpdates(poll.request.payload));
  }

  function enqueue(kind: string, body: unknown): number {
    const id = nextUpdateId++;
    queue.push({ update_id: id, [kind]: body });
    if (heldPoll) endPoll();
    return id;
  }

  // ── 나머지 메서드 ──────────────────────────────────────────────────────────

  function buttonsOf(payload: Payload): FakeButton[][] {
    const markup = payload["reply_markup"] as { inline_keyboard?: { text: string; callback_data?: string }[][] } | undefined;
    return (markup?.inline_keyboard ?? []).map((row) => row.map((b) => ({ text: b.text, data: b.callback_data ?? "" })));
  }

  function setButtons(message: FakeMessage, rows: FakeButton[][]): void {
    message.buttons = rows;
    message.pastButtons.push(...rows.flat());
  }

  function messageResult(message: FakeMessage) {
    return {
      message_id: message.messageId,
      date: DATE,
      from: bot,
      chat: chatOf(message.chatId),
      ...(message.rich ? { rich_message: message.rich } : { text: message.text }),
      ...(message.threadId !== undefined ? { message_thread_id: message.threadId, is_topic_message: true } : {}),
    };
  }

  const find = (payload: Payload) =>
    messages.find((m) => !m.deleted && m.chatId === Number(payload["chat_id"]) && m.messageId === Number(payload["message_id"]));

  function write(message: FakeMessage, payload: Payload): void {
    message.rich = payload["rich_message"] as FakeMessage["rich"];
    message.text = message.rich ? richText(message.rich.blocks) : String(payload["text"]);
  }

  function post(payload: Payload) {
    const message: FakeMessage = {
      chatId: Number(payload["chat_id"]),
      messageId: nextMessageId++,
      threadId: payload["message_thread_id"] === undefined ? undefined : Number(payload["message_thread_id"]),
      text: "",
      buttons: [],
      pastButtons: [],
      deleted: false,
    };
    write(message, payload);
    setButtons(message, buttonsOf(payload));
    messages.push(message);
    return messageResult(message);
  }

  const methods: Record<string, (payload: Payload) => unknown> = {
    getMe: () => ({
      ...bot,
      can_join_groups: true,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
      has_topics_enabled: options.topicsEnabled ?? false,
    }),
    deleteWebhook: () => true,
    // 밀린 개수는 아직 확인되지 않은 업데이트의 수다. 실제 서버가 무엇을 세는지는 실측하지 않았다.
    getWebhookInfo: () =>
      webhookInfo ? webhookInfo.result : { url: "", has_custom_certificate: false, pending_update_count: queue.length },
    setMyCommands: () => true,
    sendMessage: (payload) => post(payload),
    sendRichMessage: (payload) => post(payload),
    // `reply_markup` 이 없는 편집은 버튼을 없앤다.
    editMessageText: (payload) => {
      const message = find(payload);
      if (!message) return TELEGRAM_ERRORS.messageToEditNotFound;
      write(message, payload);
      setButtons(message, buttonsOf(payload));
      return messageResult(message);
    },
    editMessageReplyMarkup: (payload) => {
      const message = find(payload);
      if (!message) return TELEGRAM_ERRORS.messageToEditNotFound;
      setButtons(message, buttonsOf(payload));
      return messageResult(message);
    },
    deleteMessage: (payload) => {
      const message = find(payload);
      if (!message) return TELEGRAM_ERRORS.messageToDeleteNotFound;
      message.deleted = true;
      return true;
    },
    getFile: (payload) => ({ file_id: payload["file_id"], file_unique_id: "u", file_path: files.get(String(payload["file_id"]))?.path ?? `photos/${String(payload["file_id"])}.jpg` }),
    sendChatAction: () => true,
    setMessageReaction: () => true,
    answerCallbackQuery: () => true,
    createForumTopic: (payload) => ({ message_thread_id: nextTopicId++, name: payload["name"], icon_color: 7322096 }),
    // `true` 여도 이름이 그대로일 수 있다(실측 2026-11-02, T-314). 지운 토픽에도 `true` 다(실측 2026-11-08, T-943).
    editForumTopic: () => true,
    deleteForumTopic: () => true,
  };

  async function onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const filePrefix = `/file/bot${FAKE_TOKEN}/`;
    if (req.url?.startsWith(filePrefix)) {
      const id = req.url.slice(filePrefix.length).replace(/^(?:photos|documents)\/|\.(?:jpg|bin)$/g, "");
      fileRequests.push(id);
      await filesHeld;
      const file = files.get(id);
      res.writeHead(file ? (file.status ?? 200) : 404, { "content-type": file?.contentType ?? "application/octet-stream" }).end(file?.bytes);
      return;
    }
    const prefix = `/bot${FAKE_TOKEN}/`;
    const method = req.url?.startsWith(prefix) ? req.url.slice(prefix.length) : `(경로) ${req.url ?? ""}`;
    const request: FakeRequest = { method, payload: body === "" ? {} : (JSON.parse(body) as Payload), outcome: "pending" };
    requests.push(request);
    const handler = methods[method];
    if (method !== "getUpdates" && !handler) {
      unknownCalls.push(method);
      answerError(request, res, TELEGRAM_ERRORS.unknownMethod);
      return;
    }
    if (answerFailure(request, res)) return;
    if (!handler) {
      onGetUpdates(request, res);
      return;
    }
    const result = handler(request.payload);
    if (Object.values<unknown>(TELEGRAM_ERRORS).includes(result)) answerError(request, res, result as FakeApiError);
    else answer(request, res, result);
  }

  const server = createServer((req, res) => {
    onRequest(req, res).catch((err: unknown) => {
      // 본문을 못 읽은 요청도 조용히 지나가지 않게 한다. 보낸 쪽이 끊은 것은 잘못이 아니다.
      if (!req.destroyed || req.complete) unknownCalls.push(`(처리 실패) ${String(err)}`);
      res.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  // ── 사람이 하는 일 ─────────────────────────────────────────────────────────

  const person = (user: FakeUser) => ({ id: user.fromId ?? user.chatId, is_bot: false, first_name: "Person" });

  /** 사람이 보낸 메시지 하나(글·사진 등 `content`). 업데이트 번호와 메시지 번호를 돌려준다. */
  function sendFromUser(user: FakeUser, content: Payload, kind = "message"): { updateId: number; messageId: number } {
    const messageId = typeof content["message_id"] === "number" ? content["message_id"] : nextMessageId++;
    const updateId = enqueue(kind, {
      message_id: messageId,
      date: DATE,
      from: person(user),
      chat: chatOf(user.chatId, user.chatType),
      ...(user.topicId !== undefined ? { message_thread_id: user.topicId, is_topic_message: true } : {}),
      ...content,
    });
    return { updateId, messageId };
  }

  /** 사람이 보낸 사진 한 장(앨범이면 한 장씩 같은 `group` 으로). `files` 는 크기 판이다. */
  function sendPhoto(user: FakeUser, photo: FakePhoto): { updateId: number; messageId: number } {
    const sizes = photo.files.map((file, i) => {
      const id = `file${files.size + 1}`;
      files.set(id, file);
      const width = file.width ?? 100 * (i + 1);
      const size = file.announce === undefined ? file.bytes.length : file.announce;
      return { file_id: id, file_unique_id: id, width, height: width, ...(size === null ? {} : { file_size: size }) };
    });
    return sendFromUser(user, {
      photo: sizes,
      ...(photo.caption !== undefined ? { caption: photo.caption } : {}),
      ...(photo.group !== undefined ? { media_group_id: photo.group } : {}),
      ...(photo.messageId !== undefined ? { message_id: photo.messageId } : {}),
      ...(photo.forwardOrigin !== undefined ? { forward_origin: photo.forwardOrigin } : {}),
    });
  }

  /** 사람이 파일로 보낸 것 하나. */
  function sendDocument(user: FakeUser, sent: FakeDocument): { updateId: number; messageId: number } {
    const id = `file${files.size + 1}`;
    files.set(id, { ...sent.file, path: `documents/${id}.bin` });
    const size = sent.file.announce === undefined ? sent.file.bytes.length : sent.file.announce;
    const name = sent.name === undefined ? "report.pdf" : sent.name;
    const type = sent.type === undefined ? "application/pdf" : sent.type;
    return sendFromUser(user, {
      document: {
        file_id: id,
        file_unique_id: id,
        ...(name === null ? {} : { file_name: name }),
        ...(type === null ? {} : { mime_type: type }),
        ...(size === null ? {} : { file_size: size }),
      },
      ...(sent.caption !== undefined ? { caption: sent.caption } : {}),
      ...(sent.group !== undefined ? { media_group_id: sent.group } : {}),
      ...(sent.forwardOrigin !== undefined ? { forward_origin: sent.forwardOrigin } : {}),
      ...sent.extra,
    });
  }

  function pressData(user: FakeUser, data: string, message: FakeMessage | undefined): number {
    return enqueue("callback_query", {
      id: String(nextCallbackId++),
      from: person(user),
      chat_instance: "fake",
      data,
      ...(message ? { message: { ...messageResult(message), chat: chatOf(message.chatId, user.chatType) } } : {}),
    });
  }

  /** 그 채팅의 그 토픽(없으면 General — 토픽의 글은 빼고)에 남아 있는 봇의 글, 새것부터. */
  const visible = (user: FakeUser) =>
    messages
      .filter((m) => !m.deleted && m.chatId === user.chatId && m.threadId === user.topicId)
      .reverse();

  function pick(user: FakeUser, label: string, buttonsIn: (m: FakeMessage) => readonly FakeButton[]): number {
    for (const message of visible(user)) {
      const button = buttonsIn(message).find((b) => b.text === label);
      if (button) return pressData(user, button.data, message);
    }
    throw new Error(`누를 수 있는 버튼이 없다: ${label}`);
  }

  // ── 기다리기 ──────────────────────────────────────────────────────────────

  async function until(what: string, condition: () => boolean): Promise<void> {
    waiting.add(what);
    while (!condition()) {
      if (closed) throw new Error(`기다리던 중에 서버가 닫혔다: ${what}`);
      await new Promise((resolve) => setImmediate(resolve));
    }
    waiting.delete(what);
  }

  const calls = (method: string) => requests.filter((r) => r.method === method);

  return {
    root: `http://127.0.0.1:${port}`,
    port,
    requests,
    unknownCalls,
    messages,
    /** 이 메서드로 온 요청, 온 순서대로. */
    calls,
    payloads: (method: string) => calls(method).map((r) => r.payload),
    visible,

    say: (user: FakeUser, text: string) => sendFromUser(user, { text }),
    sendFromUser: (user: FakeUser, content: Payload) => sendFromUser(user, content),
    sendPhoto,
    sendDocument,
    /** 내려받기가 요청된 파일, 온 순서대로. */
    fileRequests,
    /** 부른 뒤의 파일 내려받기를 붙잡는다. 돌려준 함수를 부르면 풀린다. */
    holdFiles: (): (() => void) => {
      let release!: () => void;
      filesHeld = new Promise((resolve) => {
        release = resolve;
      });
      return () => {
        filesHeld = undefined;
        release();
      };
    },
    /** 사람이 글을 고쳤다는 알림(`edited_message`). */
    editFromUser: (user: FakeUser, text: string) => sendFromUser(user, { text, edit_date: DATE }, "edited_message"),
    /** `getWebhookInfo` 의 답을 이 값으로 바꾼다 — 모양이 틀린 답을 줄 때 쓴다. */
    setWebhookInfo: (result: unknown) => {
      webhookInfo = { result };
    },
    /** 지금 화면에 있는 버튼을 글자로 누른다. 없으면 던지고 업데이트를 만들지 않는다. */
    press: (user: FakeUser, label: string) => pick(user, label, (m) => m.buttons.flat()),
    /** 예전 화면에 있던 버튼을 누른다(이미 없어진 것도). */
    pressStale: (user: FakeUser, label: string) => pick(user, label, (m) => m.pastButtons),
    /** 지어낸 콜백 값 — 위조를 거부하는지 보는 테스트만 쓴다. */
    pressForged: (user: FakeUser, data: string) => pressData(user, data, visible(user)[0]),

    fail: (method: string, rule: FakeFailure) => {
      failures.push({ method, left: rule.times ?? Number.POSITIVE_INFINITY, rule });
    },
    clearFailures: () => {
      failures.length = 0;
    },
    endPoll,
    isPolling: () => heldPoll !== undefined,

    until,
    /** grammy 가 이 업데이트의 핸들러를 끝내고 다음 것을 물었다. */
    handled: (updateId: number) =>
      until(`업데이트 ${updateId} 다음의 getUpdates`, () => calls("getUpdates").some((r) => Number(r.payload["offset"] ?? 0) > updateId)),

    /** 서버를 닫는다. 범위 밖 요청이 있었거나 아직 기다리는 것이 있으면 닫은 뒤 던진다. 두 번째부터는 아무 일도 없다. */
    close: async (): Promise<void> => {
      if (closed) return;
      closed = true;
      const done = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await done;
      const problems = [
        ...(unknownCalls.length > 0 ? [`범위 밖 요청: ${unknownCalls.join(", ")}`] : []),
        ...(waiting.size > 0
          ? [`끝내 오지 않은 것: ${[...waiting].join(", ")} · 마지막 요청: ${requests.slice(-8).map((r) => `${r.method}(${r.outcome})`).join(" ")}`]
          : []),
      ];
      if (problems.length > 0) throw new Error(problems.join("\n"));
    },
  };
}
