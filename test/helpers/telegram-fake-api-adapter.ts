/**
 * 루프백 가짜 Bot API(`fake-telegram-api.ts`)에 붙은 실제 `TelegramChannelAdapter` 조립과 정리 (T-1787).
 *
 * grammy·어댑터·runtime·auto-reply·소유자 명령 서비스는 진짜이고, 모델 실행(`runs`)·프로젝트 저장소·타이머만 대역이다.
 * 모듈을 바꾸지 않으므로 공유 워커에서 돈다. 그래서 정리가 중요하다: `startTelegram` 은 테스트가 끝나면 스스로
 * 정리한다(`onTestFinished`). 순서는 가짜 타이머 되돌리기 → 남은 실패 지우기 → 어댑터 멈추기 → 서버 닫기다.
 *
 * 타이머:
 * - 409 재시작 간격, 보관함 다시 보내기(30초 …)와 복구 뒤 밀어 보내기(0ms)는 `pollingTimers` 주입이다. 걸린 값이 `timers`
 *   에 쌓이고, 테스트가 `fn` 을 불러야 움직인다.
 * - 승인 120초와 grammy 가 `getUpdates` 실패 뒤 쉬는 3초에는 주입할 자리가 없다. 그 테스트만 **조립 전에**
 *   `fakeGlobalTimeouts()` 를 부른다. 조립 뒤에 부르면 진짜로 걸린 타이머를 가짜 `clearTimeout` 이 지우지 못한다.
 */
import { receivedFileId } from "../../src/platform/received-files/received-file-id.js";
import { CLI_OWNER_COMMANDS } from "../../src/adapters/channels/cli/builtin-commands.js";
import { connect } from "node:net";
import { onTestFinished, vi } from "vitest";
import { TelegramChannelAdapter, type TelegramAdapterOptions } from "../../src/adapters/channels/telegram/adapter.js";
import { SpongeAgentRuntime } from "../../src/app/agent/runtime.js";
import { bindInboundScreen } from "../../src/app/auto-reply/inbound-scan.js";
import { AutoReplyPipeline } from "../../src/app/auto-reply/pipeline.js";
import { OwnerCommandService, type OwnerCommandProjects } from "../../src/app/commands/owner-command-service.js";
import type { AttemptInput, AttemptOutput } from "../../src/contracts/execution.js";
import type { BuiltinSkillAdmin } from "../../src/contracts/skills/builtin-admin.js";
import type { SkillDraftAdmin } from "../../src/contracts/skills/draft-admin.js";
import type { SessionBypassAdmin } from "../../src/contracts/security/session-bypass.js";
import { projectNameRuleRefusal } from "../../src/core/projects/project-name-rule.js";
import { InMemoryStructuredLogger } from "../../src/platform/observability/structured-logger.js";
import type { ReceivedFileStore } from "../../src/contracts/sessions/received-file.js";
import { numberedFileName } from "../../src/core/sessions/received-file-name.js";
import type { TurnPictureStore } from "../../src/contracts/sessions/turn-picture.js";
import type { ToolPicture } from "../../src/contracts/tools/tool-picture.js";
import { FAKE_TOKEN, startFakeTelegramApi, type FakeTelegramOptions, type FakeUser } from "./fake-telegram-api.js";
import { InMemorySessionStore } from "./in-memory-session-store.js";
import { storeRemoval } from "./project-removal.js";

export const OWNER = 7787;
/** 소유자의 1:1 대화. */
export const DM: FakeUser = { chatId: OWNER };
/** 소유자의 1:1 대화 안 토픽. */
export const topic = (topicId: number): FakeUser => ({ chatId: OWNER, topicId });

/** `runsThroughNext` 가 General 에 보내는 글. */
export const NEXT = "뒤에 보낸 글";

/** 게이트웨이 조립과 같은 재시작 정책 모양 — 5초에서 두 배씩, 최대 5번. */
const POLLING_RESTART = { maxRestarts: 5, baseDelayMs: 5_000, maxDelayMs: 60_000 };

/** 모델 실행 하나. 자동 답이 꺼져 있으면 `reply` 를 부를 때까지, 또는 중단될 때까지 답하지 않는다. */
export type FakeRun = {
  /** 모델에 간 이번 글. */
  readonly turn: string;
  readonly sessionKey: string;
  readonly input: AttemptInput;
  aborted: boolean;
  reply(text: string): void;
};

/** `setTimeout`·`clearTimeout` 만 가짜로 바꾼다. 조립 전에 부른다(머리말). 정리는 `startTelegram` 이 한다. */
export function fakeGlobalTimeouts(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

/** 메모리 프로젝트 저장소 — 이름과 바인딩. 권한은 진짜 서비스가 보고, 이름은 실제 저장소처럼 공통 규칙으로 거른다. */
function memoryProjects(initial: { names?: readonly string[]; bindings?: Record<string, string> }) {
  const names = [...(initial.names ?? [])];
  const bindings: Record<string, string> = { ...initial.bindings };
  const store: OwnerCommandProjects = {
    listProjectNames: () => ({ ok: true as const, value: [...names].sort() }),
    resolveBinding: (key) => {
      const name = bindings[key];
      return name !== undefined && names.includes(name) ? name : undefined;
    },
    setBinding: (key, name) => {
      if (!names.includes(name)) return false;
      bindings[key] = name;
      return true;
    },
    createProject: ({ name }) => {
      const refusal = projectNameRuleRefusal(name);
      if (refusal) return { ok: false, reason: refusal.kind, refusal } as never;
      if (names.includes(name)) return { ok: false, reason: "exists", refusal: { kind: "exists" } } as never;
      names.push(name);
      return { ok: true } as never;
    },
    deleteProject: (name) => {
      if (!names.includes(name)) return { ok: false, reason: "not found" } as never;
      names.splice(names.indexOf(name), 1);
      return { ok: true } as never;
    },
    readProjectFile: () => undefined,
  };
  return { names, bindings, store };
}

/** 메모리 사진 보관소. `saved` 는 보관한 순서대로 [세션 키, 사진]. */
function memoryPictures() {
  const saved: { readonly sessionKey: string; readonly id: string; readonly picture: ToolPicture }[] = [];
  const store: TurnPictureStore = {
    save: async (sessionKey, picture) => {
      const id = `p${saved.length + 1}`;
      saved.push({ sessionKey, id, picture });
      return { id };
    },
    read: async (sessionKey, ref) => saved.find((s) => s.id === ref.id && s.sessionKey === sessionKey)?.picture,
  };
  return { saved, store };
}

/** 메모리 받은 파일 저장소. 같은 세션의 같은 이름에는 진짜처럼 번호를 붙인다. */
function memoryFiles() {
  const saved: { readonly sessionKey: string; readonly name: string; readonly bytes: Buffer }[] = [];
  const store: ReceivedFileStore = {
    save: async (sessionKey, file) => {
      const taken = (name: string) => saved.some((s) => s.sessionKey === sessionKey && s.name === name);
      let name = file.name;
      for (let n = 2; taken(name); n += 1) name = numberedFileName(file.name, n);
      saved.push({ sessionKey, name, bytes: Buffer.from(file.bytes) });
      return { day: "2026-12-28", name };
    },
    read: async (sessionKey, ref) => saved.find((s) => s.sessionKey === sessionKey && s.name === ref.name)?.bytes,
    find: async (sessionKey, id) => {
      const found = saved.find((s) => s.sessionKey === sessionKey && receivedFileId({ day: "2026-12-28", name: s.name }) === id);
      return found && { day: "2026-12-28", name: found.name, size: found.bytes.length };
    },
  };
  return { saved, store };
}

export type StartTelegramOptions = {
  readonly api?: FakeTelegramOptions;
  readonly projects?: { names?: readonly string[]; bindings?: Record<string, string> };
  readonly skills?: SkillDraftAdmin;
  readonly builtinSkills?: BuiltinSkillAdmin;
  readonly bypass?: SessionBypassAdmin;
  /** `true` 면 run 이 `reply` 를 부를 때까지 답하지 않는다. 기본은 `답: <글>` 로 바로 답한다. */
  readonly holdRuns?: boolean;
  readonly adapter?: Partial<TelegramAdapterOptions>;
  /** 어댑터를 켜기 전에 할 일(첫 요청부터 실패시키기 등). */
  readonly beforeStart?: (api: Awaited<ReturnType<typeof startFakeTelegramApi>>) => void;
};

export type Telegram = Awaited<ReturnType<typeof startTelegram>>;

export async function startTelegram(options: StartTelegramOptions = {}) {
  const api = await startFakeTelegramApi(options.api);
  const logger = new InMemoryStructuredLogger();
  const sessionStore = new InMemorySessionStore();
  const pictures = memoryPictures();
  const files = memoryFiles();
  const runtime = new SpongeAgentRuntime({ sessionStore, locale: "ko", logger, turnPictures: pictures.store, receivedFiles: files.store });
  const projects = memoryProjects(options.projects ?? {});
  const ownerCommands = new OwnerCommandService({
    locale: "ko",
    projects: projects.store,
    removeProject: storeRemoval(projects.store),
    projectKickoff: (name) => `첫 실행 ${name}`,
    logger,
    ...(options.skills ? { skills: options.skills } : {}),
    ...(options.builtinSkills ? { builtinSkills: options.builtinSkills } : {}),
    ...(options.bypass ? { bypass: options.bypass } : {}),
  });

  const runs: FakeRun[] = [];
  const execute = (input: AttemptInput) =>
    new Promise<AttemptOutput>((resolve, reject) => {
      const run: FakeRun = {
        turn: input.turn,
        sessionKey: input.sessionKey,
        input,
        aborted: false,
        reply: (text) => {
          input.onChunk?.(text);
          resolve({ assistantText: text });
        },
      };
      input.abortSignal.addEventListener("abort", () => {
        run.aborted = true;
        reject(new DOMException("aborted", "AbortError"));
      });
      runs.push(run);
      if (!options.holdRuns) run.reply(`답: ${input.turn}`);
    });

  const timers: { fn: () => void; ms: number }[] = [];
  const adapter = new TelegramChannelAdapter({
    cliCommands: CLI_OWNER_COMMANDS,
    token: FAKE_TOKEN,
    loopbackApiRoot: api.root,
    locale: "ko",
    runtime,
    pipeline: new AutoReplyPipeline(runtime),
    executor: { execute },
    ownerId: OWNER,
    screenInbound: bindInboundScreen(undefined, logger),
    ownerCommands,
    resolveProject: (key) => projects.store.resolveBinding(key),
    listBindings: () => ({ ...projects.bindings }),
    clearBinding: (key) => {
      delete projects.bindings[key];
    },
    setBinding: (key, name) => projects.store.setBinding(key, name),
    pollingRestart: POLLING_RESTART,
    pollingTimers: {
      set: (fn, ms) => {
        timers.push({ fn, ms });
        return {};
      },
    },
    turnPictures: pictures.store,
    receivedFiles: files.store,
    logger,
    ...options.adapter,
  });

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    vi.useRealTimers();
    api.clearFailures();
    try {
      await adapter.stop();
    } finally {
      await api.close();
    }
  };
  onTestFinished(stop);

  options.beforeStart?.(api);
  await adapter.start();

  const logs = (event: string) => logger.snapshot().filter((r) => r.event === event);
  /** 접수된 run 이 모두 끝날 때까지. 접수는 제출할 때 바로 적히므로, 아직 시작하지 않은 run 도 기다린다. */
  const settled = () => api.until("접수된 run 이 모두 끝남", () => runtime.runStore.activeRunCount === 0);
  return {
    api,
    adapter,
    runtime,
    sessionStore,
    pictures,
    files,
    projects,
    runs,
    timers,
    logger,
    stop,
    logs,
    /** 이 로그가 `count` 건이 될 때까지. */
    logged: (event: string, count = 1) => api.until(`로그 ${event} ${count}건`, () => logs(event).length >= count),
    /** run 이 `count` 개 시작될 때까지. */
    started: (count: number) => api.until(`run ${count}개 시작`, () => runs.length >= count),
    /** 답의 마지막 전송까지 끝난 run 이 `count` 개가 될 때까지. */
    finalized: (count: number) =>
      api.until(`답 ${count}개 마무리`, () => logs("telegram.stream.finalized").length >= count),
    settled,
    /**
     * General 에 글(`NEXT`)을 하나 더 보내 그 답까지 받고, 접수된 run 이 모두 끝난 뒤 시작된 run 의 글을 돌려준다.
     * "run 이 없다"는 이 목록이 `[NEXT]` 인지로 본다 — 다른 대화의 줄에서 늦게 시작한 run 도 들어간다.
     * 뒤에 보낸 글의 답이 나갈 때까지 접수되지 않은 run 은 잡지 못한다.
     */
    runsThroughNext: async (): Promise<string[]> => {
      await api.handled(api.say(DM, NEXT).updateId);
      await api.until("뒤에 보낸 글의 답", () =>
        api.calls("sendMessage").some((r) => r.payload["text"] === `답: ${NEXT}` && r.outcome === "ok"),
      );
      await settled();
      return runs.map((r) => r.turn);
    },
    /** 가장 먼저 걸린 주입 타이머를 움직인다. */
    fireTimer: (): number => {
      const timer = timers.shift();
      if (!timer) throw new Error("걸린 타이머가 없다");
      timer.fn();
      return timer.ms;
    },
    /** 이 채팅의 그 토픽(없으면 General — 토픽의 글은 빼고)으로 보낸 `sendMessage` 의 글, 온 순서대로. */
    texts: (user: FakeUser = DM): string[] =>
      api
        .payloads("sendMessage")
        .filter((p) => p["chat_id"] === user.chatId && p["message_thread_id"] === user.topicId)
        .map((p) => String(p["text"])),
  };
}

/** 이 포트에 연결하면 나는 오류 코드. 연결되면 `undefined`. */
export function connectError(port: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.on("connect", () => {
      socket.destroy();
      resolve(undefined);
    });
    socket.on("error", (err: NodeJS.ErrnoException) => resolve(err.code));
  });
}
