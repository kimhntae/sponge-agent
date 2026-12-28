/**
 * T-2198 — 실제 진입점(`bin/sponge.js`)을 진짜 터미널(tmux)에서 돌려 `sponge setup`·`sponge chat` 화면을 읽고 키를 누른다.
 * 예전에는 사람이 봤다(TC-DAEMON-28·29·67 — 이 파일로 옮기고 폐기). 단언 옆 `[키]` 는 옮긴 기대값 한 줄을 가리킨다.
 *
 * 격리: 홈·데이터 폴더·포트는 `gateway-lifecycle-sandbox.ts` 가 정한다. `PATH` 맨 앞의 가짜 `launchctl`·`systemctl`·`claude` 는 부른 것만
 * 적는다 — 판정이 회귀해도 이 계정의 실제 서비스와 실제 모델에 닿지 않는다. 케이스마다 서비스를 바꾸는 호출이 0 인지 본다.
 * 시간이 아니라 화면·파일·프로세스를 기다린다. 정해진 시간을 자는 곳은 "그동안 뜨지 않는다" 를 보는 한 곳뿐이다.
 * tmux 가 없는 기계에서는 건너뛴다(`terminal.test.ts` 와 같다).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { launchdPlistPath, systemdUnitPath } from "../../src/platform/daemon/service-manager.js";
import { CHAT_READY } from "../helpers/chat-screen.js";
import { canConnect, connectClient } from "../helpers/gateway-boot.js";
import {
  AFTER_EACH_TIMEOUT_MS,
  BODY_CHECK_MARGIN_MS,
  COMMAND_TIMEOUT_MS,
  bootLogTail,
  cleanupSandbox,
  expectServing,
  isAlive,
  openSpongeTerminal,
  readPid,
  spongeWith,
  useLifecycleSandbox,
  type Sandbox,
} from "../helpers/gateway-lifecycle-sandbox.js";
import { RESTART, REVIEW, RUN_MODE, afterRunMode, picked, walkToRunMode, type SetupWalkOptions } from "../helpers/setup-walk.js";
import { TMUX_INSTALLED, type Terminal } from "../launchd/terminal.js";

const sandboxes = useLifecycleSandbox();
const SAVED = "✓ 설정이 저장되었습니다";
const OFF = "꺼져 있음 — sponge chat이 시작합니다";
const VERIFIED = "응답 확인됨";
const FIRST_PROJECT = "선택 (기본 1):";
/** 두 번 뜰 수 있는 것이 다 뜨는 화면까지 — Gateway 기동이 낀 대기. */
const UP_MS = COMMAND_TIMEOUT_MS;
const testLimit = (commands: number): number => commands * COMMAND_TIMEOUT_MS + BODY_CHECK_MARGIN_MS;
const countOf = (text: string, part: string): number => text.split(part).length - 1;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface World {
  readonly box: Sandbox;
  readonly env: Readonly<Record<string, string>>;
  readonly configFile: string;
  /** 가짜 명령이 불린 줄들. */
  calls(): string[];
  terminal(...args: string[]): Promise<Terminal>;
  command(...args: string[]): ReturnType<typeof spongeWith>;
  /** gateway.log 의 그 이벤트들. */
  events(name: string): Array<Record<string, unknown>>;
}

let world: World;

async function makeWorld(config?: object): Promise<World> {
  const box = await sandboxes.make();
  const bin = path.join(box.home, "fake-bin");
  const log = path.join(box.home, "fake-calls.log");
  fs.mkdirSync(bin, { recursive: true });
  // 등록된 잡이 없다: `launchctl print` 는 113, `systemctl is-active` 는 3 으로 끝난다.
  const script = [
    "#!/bin/sh",
    `echo "$(basename "$0") $*" >> '${log}'`,
    'case "$(basename "$0") $*" in',
    '  "launchctl print "*) exit 113 ;;',
    '  systemctl*is-active*) echo inactive; exit 3 ;;',
    '  "claude "*) exit 1 ;;',
    "esac",
    "exit 0",
    "",
  ].join("\n");
  for (const name of ["launchctl", "systemctl", "claude"]) fs.writeFileSync(path.join(bin, name), script, { mode: 0o755 });
  const env = { PATH: `${bin}:${process.env["PATH"] ?? ""}` };
  const configFile = path.join(box.dataDir, "config", "sponge.config.json");
  if (config !== undefined) {
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`);
  }
  const gatewayLog = path.join(box.dataDir, "logs", "gateway.log");
  world = {
    box,
    env,
    configFile,
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf-8").split("\n").filter(Boolean) : []),
    terminal: (...args) => openSpongeTerminal(box, env, ...args),
    command: (...args) => spongeWith(box, { env }, ...args),
    events: (name) =>
      (fs.existsSync(gatewayLog) ? fs.readFileSync(gatewayLog, "utf-8") : "")
        .split("\n")
        .filter((line) => line.includes(`"${name}"`))
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((entry) => entry["event"] === name),
  };
  return world;
}

/** 서비스를 등록하거나 바꾸는 호출 — 읽기(`print`·`is-active`·`show-environment`)는 아니다. */
const serviceChanges = (w: World): string[] =>
  w.calls().filter((line) => /^(launchctl|systemctl)\b.*\b(bootstrap|bootout|kickstart|load|unload|enable|disable|daemon-reload|start|stop|restart)\b/.test(line));
const definitions = (w: World): string[] => [launchdPlistPath(w.box.home), systemdUnitPath(w.box.home)].filter((file) => fs.existsSync(file));

/** Gateway 도 서비스도 없다. */
async function expectNothingUp(w: World): Promise<void> {
  expect(await canConnect(w.box.port)).toBe(false);
  expect(fs.existsSync(w.box.pidFile)).toBe(false);
  expect(definitions(w)).toEqual([]);
  expect(serviceChanges(w)).toEqual([]);
}

async function openSetup(w: World, options: SetupWalkOptions = {}): Promise<Terminal> {
  const setup = await w.terminal("setup");
  await walkToRunMode(setup, options);
  return setup;
}

/** 확인 화면에서 Enter 한 번 — 더 누르지 않고 스스로 끝날 때까지. 지나간 글을 모두 준다. */
async function apply(setup: Terminal): Promise<string> {
  await setup.waitFor(REVIEW);
  await setup.press("Enter");
  const code = await setup.exit(UP_MS);
  const text = await setup.transcript();
  expect(code, text).toBe(0);
  return text;
}

async function start(w: World): Promise<number> {
  const started = await w.command("gateway", "start");
  expect(started.status, `${started.stderr}\n${bootLogTail(w.box)}`).toBe(0);
  return expectServing(w.box);
}

describe.skipIf(!TMUX_INSTALLED)("sponge setup·chat 화면 — 진짜 터미널 (T-2198)", () => {
  /** 붙여 둔 연결 — 떠 있는 Gateway 가 첫 접속 한도(60초)로 스스로 꺼지지 않게 한다. */
  const held: Array<{ close: () => void }> = [];
  const hold = async (w: World): Promise<void> => void held.push(await connectClient(w.box.port));
  afterEach(() => {
    for (const client of held.splice(0)) client.close();
    // 모든 케이스: 서비스 관리자에 바꾸는 호출이 없었다.
    expect(serviceChanges(world)).toEqual([]); // [ISO]
  });

  it("DAEMON-28 세션 모드를 고르면 Gateway 를 띄우지 않고, 확정 전 취소는 아무것도 남기지 않는다", { timeout: testLimit(5) }, async () => {
    const w = await makeWorld();

    const cancelled = await openSetup(w, { pickProvider: true });
    const question = await cancelled.screen();
    expect(question).toContain("[6/7]"); // [28-1] 번호
    expect(question.split("\n").filter((line) => /\((●| )\) /.test(line)).map((line) => line.trim())).toEqual([picked("세션 모드"), "( ) 상시 모드"]); // [28-1] 선택지·커서
    await cancelled.press("C-c");
    await cancelled.exit(); // [28-2]
    expect(await cancelled.transcript()).not.toContain(SAVED);
    expect(fs.existsSync(w.configFile)).toBe(false);
    await expectNothingUp(w);

    const setup = await openSetup(w, { pickProvider: true });
    expect(await afterRunMode(setup)).toBe("review");
    const review = await setup.screen();
    expect(review).toContain("[7/7]"); // [28-3a]
    expect(review).toMatch(/실행 방식:\s+세션 모드/);
    expect(review).not.toContain("재시작");
    await setup.press("Escape");
    await setup.waitFor(RUN_MODE);
    expect(await setup.screen()).toContain("[6/7]"); // [28-3b]
    expect(await setup.screen()).toContain(picked("세션 모드"));
    expect(await afterRunMode(setup)).toBe("review");
    const result = await apply(setup); // [28-3c] 키 입력 없이 끝나고 종료 코드 0
    expect(result).toContain(SAVED);
    expect(result).toMatch(/실행 방식\s+세션 모드/);
    expect(result).toContain(OFF);
    for (const absent of [VERIFIED, "http://localhost", "sponge gateway stop"]) expect(result).not.toContain(absent);
    expect(result).not.toContain(RESTART); // [28-1] 재시작 스텝은 끝까지 나오지 않는다

    const ended = Date.now();
    for (const after of [0, 10_000, 30_000]) {
      await sleep(Math.max(0, ended + after - Date.now()));
      await expectNothingUp(w); // [28-4]
    }
    const status = await w.command("gateway", "status");
    expect(status.stdout).toContain("실행 중 아님 · 세션 모드"); // [28-4] status
    const saved = JSON.parse(fs.readFileSync(w.configFile, "utf-8")) as { providers: Record<string, { enabled?: boolean }> };
    expect(saved.providers["claudecode"]?.enabled).toBe(true); // [28-4] 설정은 저장돼 있다
  });

  it("DAEMON-28 설정 없는 폴더의 chat 은 위자드를 먼저 열고, 이어지는 대화에 Gateway 는 하나뿐이다", { timeout: testLimit(3) }, async () => {
    const w = await makeWorld();
    const chat = await w.terminal("chat");
    await walkToRunMode(chat, { pickProvider: true });
    expect(await afterRunMode(chat)).toBe("review");
    await chat.press("Enter");
    // 첫 프로젝트 물음은 키를 기다린다 — 위자드가 끝나고 chat 이 Gateway 를 띄우기 전의 자리다.
    await chat.waitFor(FIRST_PROJECT, UP_MS);
    expect(await chat.transcript()).toContain(OFF); // [28-5a]
    await expectNothingUp(w);

    await chat.type("1");
    await chat.press("Enter");
    await chat.waitFor(CHAT_READY, UP_MS);
    const said = await chat.transcript();
    expect(said).toContain("Gateway 시작함 (세션 모드)"); // [28-5b] 시작 문구
    expect(said.slice(said.indexOf(FIRST_PROJECT))).toContain("모델: cc-"); // [28-5b] 배너
    const pid = await expectServing(w.box); // [28-5b] 포트를 쥔 것이 pid 파일의 그 프로세스다
    expect(w.events("gateway.started")).toHaveLength(1);
    expect(fs.readFileSync(path.join(w.box.dataDir, "logs", "gateway.log"), "utf-8")).not.toMatch(/EADDRINUSE/i);
    expect(bootLogTail(w.box)).not.toMatch(/EADDRINUSE/i);

    await chat.type("/exit");
    await chat.press("Enter");
    expect(await chat.exit()).toBe(0);
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 20_000, interval: 100 }); // [28-5c]
    expect(await canConnect(w.box.port)).toBe(false);
  });

  it("DAEMON-29 떠 있는 Gateway 앞에서 재시작을 묻고, 그대로 두기·재시작·부트 로그 안내가 저마다 맞다", { timeout: testLimit(6) }, async () => {
    const w = await makeWorld({
      version: 1,
      language: "ko",
      providers: { claudecode: { enabled: true } },
      defaultModel: "cc-haiku",
      channels: { cli: { enabled: true } },
    });
    const old = await start(w); // [29-0]
    await hold(w);
    const shutdowns = w.events("gateway.shutdown").length;

    let setup = await openSetup(w);
    expect(await afterRunMode(setup)).toBe("restart");
    const question = await setup.screen();
    expect(question).toContain("[6/7]"); // [29-1a]
    expect(question).toContain("재시작하면 실행 중인 작업이 끊길 수 있습니다.");
    expect(question.split("\n").filter((line) => /\((●| )\) /.test(line)).map((line) => line.trim())).toEqual([picked("재시작"), "( ) 그대로 두기"]);
    await setup.press("Down");
    await setup.waitFor(picked("그대로 두기"));
    await setup.press("Enter");
    expect(await setup.waitFor(REVIEW)).toContain("그대로 둡니다 (새 설정은 재시작 후 반영)"); // [29-1b] 확인 화면
    const kept = await apply(setup);
    expect(kept).toContain(`실행 중 (pid ${String(old)}) · 이전 설정으로 실행 중 — 반영하려면 sponge gateway restart`); // [29-1b]
    expect(kept).not.toContain(VERIFIED);
    expect(await expectServing(w.box)).toBe(old);
    expect(w.events("gateway.shutdown")).toHaveLength(shutdowns);

    const before = fs.readFileSync(w.configFile, "utf-8");
    setup = await openSetup(w, { toggleWebSearch: true });
    expect(await afterRunMode(setup)).toBe("restart");
    await setup.press("Enter");
    const restarted = await apply(setup);
    const fresh = await expectServing(w.box);
    await hold(w);
    expect(fresh).not.toBe(old); // [29-2]
    expect(isAlive(old)).toBe(false);
    expect(restarted).toContain(`실행 중 (pid ${String(fresh)}) · ${VERIFIED}`);
    expect(restarted).toContain("sponge gateway stop");
    expect(restarted).not.toContain("http://localhost");
    expect((await w.command("gateway", "status")).stdout).toContain(`실행 중 (pid ${String(fresh)}) · 세션 모드`);
    expect(fs.readFileSync(w.configFile, "utf-8")).not.toBe(before);
    const startedAt = Date.parse(String(w.events("gateway.started").at(-1)?.["at"]));
    expect(startedAt).toBeGreaterThan(fs.statSync(w.configFile).mtimeMs); // [29-2] 새 설정으로 떴다

    const bootLog = path.join(w.box.dataDir, "logs", "gateway-boot.log");
    fs.rmSync(bootLog, { force: true });
    fs.mkdirSync(bootLog);
    setup = await openSetup(w);
    expect(await afterRunMode(setup)).toBe("restart");
    await setup.press("Enter");
    const noticed = await apply(setup);
    const last = await expectServing(w.box);
    await hold(w);
    expect(last).not.toBe(fresh);
    // 임시 폴더 경로가 길어 안내가 다음 줄로 꺾인다 — 이어 붙여 본다.
    const notice = /\[sponge\] 부트 로그를 남기지 못했습니다 \(.+\) — Gateway는 정상적으로 시작됩니다\./g;
    const lines = noticed.trimEnd().split("\n");
    const rowOf = (part: string): number => lines.findIndex((line) => line.includes(part));
    expect(noticed.replaceAll("\n", "").match(notice), noticed).toHaveLength(1); // [29-3] 한 번
    expect(rowOf("부트 로그를 남기지 못했습니다")).toBeGreaterThan(rowOf("으로 시작하세요")); // [29-3] 결과 화면 아래
    expect(countOf(noticed, `실행 중 (pid ${String(last)}) · ${VERIFIED}`)).toBe(1);
    expect(countOf(noticed, SAVED)).toBe(1);
    expect((await w.command("gateway", "status")).stdout).toContain(`실행 중 (pid ${String(last)})`);
  });

  it("DAEMON-67 더 새 빌드가 쓴 설정에서 setup 은 위자드를 열지 않고, chat 은 붙고, 모델 저장은 거부된다", { timeout: testLimit(3) }, async () => {
    const w = await makeWorld({
      version: 2,
      language: "ko",
      providers: { claudecode: { enabled: true } },
      defaultModel: "cc-haiku",
      channels: { cli: { enabled: true } },
      futureSection: { a: 1 },
    });
    const sum = (): string => crypto.createHash("sha256").update(fs.readFileSync(w.configFile)).digest("hex");
    const original = sum();

    const setup = await w.terminal("setup");
    expect(await setup.exit()).toBe(1); // [67-1]
    const refused = await setup.transcript();
    expect(refused.replaceAll("\n", "")).toContain(
      `더 새 sponge 가 쓴 설정 파일이라 설치 위자드를 시작하지 않습니다 (${w.configFile}: 판 2, 이 버전은 1까지)`,
    );
    for (const wizard of [picked("한국어"), "Enter로 설정 시작"]) expect(refused).not.toContain(wizard);

    const chat = await w.terminal("chat");
    await chat.waitFor(FIRST_PROJECT, UP_MS);
    await chat.press("Enter");
    await chat.waitFor(CHAT_READY, UP_MS); // [67-2]
    await expectServing(w.box);
    const joined = await chat.transcript();
    for (const wizard of [picked("한국어"), "Enter로 설정 시작"]) expect(joined).not.toContain(wizard);

    const observer = await connectClient(w.box.port);
    held.push(observer);
    const defaults = async (): Promise<unknown> => {
      const listed = (await observer.request("models.list", {}))["payload"] as { models: Array<{ profileId: string; isDefault: boolean }> };
      return listed.models.filter((profile) => profile.isDefault).map((profile) => profile.profileId);
    };
    const defaultBefore = await defaults();
    expect(defaultBefore).toEqual(["cc-haiku"]);
    await chat.type("/model");
    await chat.press("Enter");
    await chat.waitFor("모델 선택 (↑↓ 탐색");
    await chat.press("Down");
    await chat.press("Enter");
    await chat.waitFor("더 새 sponge 가 쓴 설정 파일이라 저장하지 않았습니다"); // [67-3]
    expect(await defaults()).toEqual(defaultBefore);

    observer.close();
    await chat.type("/exit");
    await chat.press("Enter");
    expect(await chat.exit()).toBe(0);
    expect(sum()).toBe(original); // [67-4]
    expect(fs.readdirSync(path.dirname(w.configFile)).filter((name) => name.includes(".corrupt-"))).toEqual([]);
  });

  it("열어 둔 채 끝난 터미널도 정리가 닫고, 그 CLI 가 띄운 Gateway 까지 거둔다", { timeout: testLimit(2) + AFTER_EACH_TIMEOUT_MS }, async () => {
    const w = await makeWorld({
      version: 1,
      language: "ko",
      providers: { claudecode: { enabled: true } },
      defaultModel: "cc-haiku",
      channels: { cli: { enabled: true } },
    });
    const chat = await w.terminal("chat");
    await chat.waitFor(FIRST_PROJECT, UP_MS);
    await chat.press("Enter");
    await chat.waitFor(CHAT_READY, UP_MS);
    const pid = readPid(w.box);
    expect(pid).toBeDefined();
    sandboxes.forget();
    await cleanupSandbox(w.box);
    await expect(chat.screen()).rejects.toThrow();
    await vi.waitFor(() => expect(isAlive(pid!)).toBe(false), { timeout: 30_000, interval: 100 });
    // 끊긴 것으로 넘겼으므로 유예를 다 지켜본 뒤 폴더를 지운다 — 여기서는 그만 보게 한다.
    await w.box.reaper.release();
    expect(fs.existsSync(w.box.dataDir)).toBe(false);
  });
});
