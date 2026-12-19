/**
 * Gateway 기동 테스트 보조 — **실제 조립**(`entrypoints/gateway/start.ts`)을 임시 데이터 폴더·빈 포트로 띄우고
 * WS 클라이언트로 붙는다. `gateway-boot*.e2e.test.ts`가 함께 쓴다.
 *
 * 환경 지우기(`CLEARED_ENV`)가 한 벌이어야 하는 이유: 남은 키·토큰이 기계마다 provider·Telegram·연결 인증을 달라지게 한다.
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { vi } from "vitest";
import WebSocket from "ws";
import { DEFAULT_PROTOCOL_VERSION } from "../../src/contracts/gateway/frames.js";
import { GATEWAY_SERVICE_ENV } from "../../src/core/daemon/service-definition.js";
import { startGateway, type GatewayHost, type RunningGateway } from "../../src/entrypoints/gateway/start.js";
import type { FirstClientTimer } from "../../src/entrypoints/gateway/keep-alive.js";
import type { LogEntry } from "../../src/platform/observability/structured-logger.js";
import { RecordingLogSink } from "./log-sink.js";
import { cleanupDir, makeTempDir } from "./temp-dir.js";

/** 이 값이 남아 있으면 provider·Telegram이 붙거나 연결 인증이 달라져 기계마다 결과가 갈린다. */
export const CLEARED_ENV = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GOOGLE_API_KEY",
  "TELEGRAM_BOT_TOKEN",
  "CLAUDE_CODE_PROVIDER",
  "SPONGE_HOST",
  "SPONGE_GATEWAY_TOKEN",
  GATEWAY_SERVICE_ENV,
];

export type Frame = Record<string, unknown>;

export async function findFreePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
  });
}

/**
 * 핸드셰이크를 마친 WS 클라이언트. 응답은 요청 id로 짝짓는다.
 * `frames`는 받은 프레임 전부(응답·서버가 먼저 보낸 이벤트)를 순서대로 담는다 — 푸시 알림을 관측할 때 쓴다.
 */
export async function connectClient(port: number): Promise<{
  hello: Frame;
  request: (method: string, params?: Frame) => Promise<Frame>;
  /** 서버가 먼저 보낸 요청(승인 창 `confirm`)에 답한다 — CLI의 `respondPermission`과 같은 프레임. */
  respond: (requestId: string, payload: Frame) => void;
  frames: readonly Frame[];
  close: () => void;
}> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}`);
  const pending = new Map<string, (frame: Frame) => void>();
  const frames: Frame[] = [];
  let challenged: () => void = () => undefined;
  const challenge = new Promise<void>((resolve) => { challenged = resolve; });
  ws.on("message", (data) => {
    const frame = JSON.parse(String(data)) as Frame;
    frames.push(frame);
    if (frame["event"] === "connect.challenge") challenged();
    if (frame["type"] === "res") pending.get(String(frame["id"]))?.(frame);
  });
  await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  await challenge;
  let seq = 0;
  const request = (method: string, params: Frame = {}): Promise<Frame> => {
    const id = `${method}-${String(++seq)}`;
    const response = new Promise<Frame>((resolve) => pending.set(id, resolve));
    ws.send(JSON.stringify({ type: "req", id, method, params }));
    return response;
  };
  const hello = await request("connect", {
    minProtocol: DEFAULT_PROTOCOL_VERSION,
    maxProtocol: DEFAULT_PROTOCOL_VERSION,
    client: { id: "boot-test", version: "0.0.0", platform: "test", mode: "test" },
    role: "operator",
    caps: [],
  });
  const respond = (requestId: string, payload: Frame): void =>
    ws.send(JSON.stringify({ type: "res", id: requestId, ok: true, payload }));
  return { hello, request, respond, frames, close: () => ws.close() };
}

/** 응답이 실패면 그 내용. 던진 오류는 프레임의 `error`에, 핸들러가 돌려준 거부는 `payload.error`에 실린다. */
export function failureOf(response: Frame): unknown {
  if (response["ok"] !== true) return response["error"] ?? response;
  return (response["payload"] as Frame | undefined)?.["error"];
}

/**
 * `exit: "throw"`로 띄운 조립이 `host.exit`를 불러 멈췄을 때 `startGateway`의 거부로 나오는 값.
 * 실제 `process.exit`는 돌아오지 않는다 — 기록만 하고 돌아오는 대역은 관문 실패 오류로 멈추지만 폴더를 지운다.
 * 이 대역은 멈춘 자리에 폴더를 남겨 `dataDir`로 남은 것(로그·pid 파일)을 보게 한다. 다 본 뒤 `cleanup()`을 부른다.
 */
export class GatewayExit extends Error {
  constructor(
    readonly code: number,
    readonly dataDir: string,
    readonly cleanup: () => void,
  ) {
    super(`gateway exit(${String(code)})`);
  }
}

export interface BootOptions {
  /** 기본 `"record"`: 종료 코드를 `exits`에 기록하고 돌아온다. `"throw"`: 던져서 `startGateway`가 거부된다. */
  readonly exit?: "record" | "throw";
  /**
   * 종료 코드를 기록할 배열 — 생략하면 `boot`가 만든다. 조립이 `GatewayExit`가 아닌 오류로 거부되면 `Booted`를 못 돌려받으므로
   * (폴더도 지운다) 그때도 `exit` 호출을 보려면 호출자가 배열을 넘긴다.
   */
  readonly exits?: number[];
  /** `host.stderr` 로 쓴 글을 모을 배열 — `exits` 와 같은 이유로, 조립이 거부돼도 쓴 글을 보려면 호출자가 넘긴다. */
  readonly stderr?: string[];
  /** sponge 설치 위치 대역 — 가이드 문서를 여기서 찾는다. 생략하면 이 저장소다(실제 진입점과 같다). */
  readonly installRoot?: string;
  /**
   * 기동 직전에 부른다 — 환경 변수는 이미 임시 폴더로 돌려 놓았으므로 `getDefaultConfigPath()`·`getDefaultUserSkillsDir()` 같은
   * 기본 경로 함수가 이 기동의 폴더를 가리킨다. 설정 파일·사용자 스킬을 미리 심을 때 쓴다.
   */
  readonly prepare?: () => void;
  /**
   * 켜면 조립에 기록 sink 를 넘기지 않는다 — 운영처럼 기록이 이 기동의 gateway.log 로만 간다. 조립이 거부돼 `Booted` 를
   * 못 받는 테스트가 파일로 기록을 본다. 이때 `logs()` 는 던진다(빈 배열로 거짓말하지 않는다).
   */
  readonly fileLog?: boolean;
  /** 첫 접속 한도의 타이머 대역(T-1314) — 넘기면 실제 60초를 기다리지 않고 테스트가 직접 발화한다. */
  readonly firstClientTimer?: FirstClientTimer;
  /** 이 Gateway 를 띄운 프로세스 pid(T-2083) — 운영에선 진입점이 env 에서 읽어 넘긴다. */
  readonly launcherPid?: number;
  /** 띄운 프로세스 생존 확인 대역(T-2083). 없으면 실제 signal 0. */
  readonly isLauncherAlive?: (pid: number) => boolean;
  /** 빌드 식별 읽기 대역(T-1734) — 생략하면 실제 진입점처럼 이 저장소의 git 으로 읽는다. */
  readonly readBuildIdentity?: GatewayHost["readBuildIdentity"];
  /** 가짜 Telegram Bot API 주소(`http://127.0.0.1:<포트>`, T-1782). 봇 토큰은 `env` 로 가짜 글자만 넘긴다. */
  readonly telegramLoopbackApiRoot?: GatewayHost["telegramLoopbackApiRoot"];
}

export interface Booted {
  readonly running: RunningGateway;
  /** 조립된 로거가 남긴 기록(사본) — 운영 로거는 기록을 보관하지 않아 조립에 넘긴 기록 sink 에서 읽는다. */
  readonly logs: () => LogEntry[];
  readonly port: number;
  readonly dataDir: string;
  readonly exits: number[];
  readonly stderr: string[];
  readonly cleanup: () => void;
}

/**
 * 임시 환경에서 실제 조립을 띄운다. 환경 변수는 `unstubEnvs`(e2e 설정)가 테스트마다 되돌린다.
 * `env`는 `CLEARED_ENV`를 지운 **뒤에** 적용된다 — 이 갈래(키·Telegram·claudecode)를 켜는 값을 넘긴다.
 */
export async function boot(
  env: Readonly<Record<string, string>> = {},
  options: BootOptions = {},
): Promise<Booted> {
  const root = makeTempDir("sponge-gateway-boot-");
  const dataDir = path.join(root, "data");
  const port = await findFreePort();
  for (const dir of ["data", "work", "home"]) fs.mkdirSync(path.join(root, dir));
  vi.stubEnv("SPONGE_DATA_DIR", dataDir);
  vi.stubEnv("SPONGE_WORKING_DIR", path.join(root, "work"));
  vi.stubEnv("HOME", path.join(root, "home"));
  vi.stubEnv("PORT", String(port));
  for (const name of CLEARED_ENV) vi.stubEnv(name, undefined);
  // Gateway 는 설정에 `language` 가 없으면 OS 로캘로 언어를 정한다. 기동 테스트가 기계의 로캘에 흔들리지 않게
  // 한국어로 고정한다 — 영어를 보는 테스트는 `env` 나 설정 파일로 덮어쓴다.
  vi.stubEnv("LC_ALL", "ko_KR.UTF-8");
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const exits = options.exits ?? [];
  const stderr = options.stderr ?? [];
  const cleanup = (): void => cleanupDir(root);
  options.prepare?.();
  const exit =
    options.exit === "throw"
      ? (code: number): void => { throw new GatewayExit(code, dataDir, cleanup); }
      : (code: number): void => void exits.push(code);
  const logSink = options.fileLog ? undefined : new RecordingLogSink();
  const running = await startGateway({
    exit,
    ...(logSink ? { logSink } : {}),
    stderr: (text) => void stderr.push(text),
    ...(options.installRoot !== undefined ? { installRoot: options.installRoot } : {}),
    ...(options.firstClientTimer ? { firstClientTimer: options.firstClientTimer } : {}),
    ...(options.launcherPid !== undefined ? { launcherPid: options.launcherPid } : {}),
    ...(options.isLauncherAlive ? { isLauncherAlive: options.isLauncherAlive } : {}),
    ...(options.readBuildIdentity ? { readBuildIdentity: options.readBuildIdentity } : {}),
    ...(options.telegramLoopbackApiRoot !== undefined ? { telegramLoopbackApiRoot: options.telegramLoopbackApiRoot } : {}),
  }).catch((error: unknown) => {
    // 종료로 멈춘 경우는 남은 것을 볼 수 있게 폴더를 둔다 — 그 밖의 실패는 흔적을 지우고 그대로 던진다.
    if (!(error instanceof GatewayExit)) cleanup();
    throw error;
  });
  const logs = (): LogEntry[] => {
    if (!logSink) throw new Error("fileLog 로 띄운 기동은 기록을 gateway.log 에서 읽는다");
    return logSink.entries();
  };
  return { running, logs, port, dataDir, exits, stderr, cleanup };
}
