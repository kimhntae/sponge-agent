/**
 * `sponge chat`·`sponge setup` 화면이 필요한 상시 모드 — **실제 launchd** 와 진짜 터미널(tmux)로 본다.
 *
 * 사람이 돌리던 통합 TC 의 기대값을 옮겼고 시험 이름이 그 ID 다(T-2140). 저마다 새 데이터 폴더에서 시작해 서비스를 지우고 끝난다.
 * 키는 그 단계에만 있는 글이 보인 뒤에 누르고, 다시 누르지 않는다. 정해진 시간을 자는 곳은 "그동안 바뀌지 않는다" 를 보는 자리뿐이다.
 * 여기서 보지 않는 것: 실제 `claude`(러너에 자격증명을 두지 않는다 — 모델에 글을 보내지 않는다), 권한 창, 30분 넘는 유휴.
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SMALL_SCREENS, ansiRows, smallCharacter } from "../../src/adapters/channels/cli/character-art.js";
import { SPONGE_VERSION } from "../../src/contracts/gateway/client-hello.js";
import {
  CHAT_CONFIG,
  PLIST,
  PORT,
  REPO,
  bootout,
  bootstrap,
  cleanUp,
  diagnostics,
  drawn,
  gatewayProcesses,
  git,
  isAlive,
  listeners,
  makeBox,
  parentOf,
  plistHash,
  plistInstalled,
  processEnvOf,
  readLog,
  reportedBuild,
  service,
  sleep,
  until,
  type Box,
} from "./service-harness.js";
import { faceCells, screenCells, statusFaceOf, type Cell } from "./screen-cells.js";
import type { Terminal } from "./terminal.js";

const ALWAYS_ON = "상시 모드 (OS 서비스)";
const STATUS_NAME = "🧽 sponge gateway";
const UNMARKED_NOTICE = "이 Gateway는 서비스로 뜬 것이 아니거나 서비스 정의가 이전 형식입니다";
const STALE_NOTICE = "설치된 서비스 정의가 지금 버전이 쓰는 정의와 다릅니다";
const DELAY_NOTICE = "launchd 가 직전 기동 60초 안이라 Gateway 를 늦게 올립니다";
const PORT_TAKEN = `${String(PORT)} 포트를 Gateway가 아닌 다른 프로그램이 쓰고 있습니다`;
const FIRST_PROJECT = "선택 (기본 1):";
const CHAT_READY = /^❯/m;
/** launchd 의 60초 간격을 기다린 뒤 부팅까지. */
const START_LIMIT_MS = 100_000;

const countOf = (text: string, part: string): number => text.split(part).length - 1;

let box: Box;

async function runningPid(): Promise<number> {
  const view = await service();
  expect(view?.state).toBe("running");
  expect(view?.pid).toBeGreaterThan(0);
  return view!.pid!;
}

async function install(env: Readonly<Record<string, string>> = {}): Promise<number> {
  const installed = await box.sponge(["gateway", "install"], env);
  expect(installed.code, installed.text).toBe(0);
  return runningPid();
}

async function status(): Promise<string> {
  const result = await box.sponge(["gateway", "status"]);
  expect(result.code, result.text).toBe(0);
  return result.text;
}

/** 대화 화면이 뜰 때까지. 프로젝트가 없는 폴더의 첫 대화는 첫 프로젝트를 먼저 묻는다 — Enter 는 모델을 부르지 않는 쪽이다. */
async function openChat(env: Readonly<Record<string, string>> = {}): Promise<Terminal> {
  const chat = await box.terminal(["chat"], env);
  const first = await chat.waitFor(new RegExp(`${FIRST_PROJECT.replace(/[()]/g, "\\$&")}|${CHAT_READY.source}`, "m"), START_LIMIT_MS);
  if (!CHAT_READY.test(first)) {
    await chat.press("Enter");
    await chat.waitFor(CHAT_READY, START_LIMIT_MS);
  }
  return chat;
}

/** `/exit` 로 나온다. 연결 전부터 종료 문구까지 지나간 글을 준다. */
async function leaveChat(chat: Terminal): Promise<string> {
  await chat.type("/exit");
  await chat.press("Enter");
  expect(await chat.exit()).toBe(0);
  return chat.transcript();
}

const chatOnce = async (): Promise<string> => leaveChat(await openChat());

// ── setup 화면 ─────────────────────────────────────────────────────────────

const RUN_MODE = "Gateway 실행 방식";
const RESTART = "Gateway가 이미 실행 중입니다. 새 설정은 재시작해야 반영됩니다.";
const REVIEW = "Enter로 저장하고 적용";
const picked = (label: string): string => `> (●) ${label}`;

/** `sponge setup` 을 실행 방식 화면까지. 저장된 설정이 없으면 공급자를 고른다. */
async function setupToRunMode({ pickProvider = false } = {}): Promise<Terminal> {
  const setup = await box.terminal(["setup"]);
  await setup.waitFor(picked("한국어"));
  await setup.press("Enter");
  await setup.waitFor("Enter로 설정 시작");
  await setup.press("Enter");
  await setup.waitFor("AI 공급자 선택");
  if (pickProvider) {
    await setup.press("Space");
    await setup.waitFor("> [x] Claude Code CLI");
  }
  await setup.press("Enter");
  await setup.waitFor(/> .*cc-/);
  await setup.press("Enter");
  await setup.waitFor("Space로 web_search 토글");
  await setup.press("Enter");
  await setup.waitFor("Space로 Telegram 토글");
  await setup.press("Enter");
  await setup.waitFor(RUN_MODE);
  return setup;
}

/** 실행 방식 화면에서 Enter — 다음에 온 화면. 질문은 키를 기다리므로 나왔다면 놓치지 않는다. */
async function afterRunMode(setup: Terminal): Promise<"restart" | "review"> {
  await setup.press("Enter");
  return (await setup.waitFor(new RegExp(`${RESTART}|${REVIEW}`))).includes(RESTART) ? "restart" : "review";
}

/** 확인 화면에서 저장·적용하고 스스로 끝날 때까지 — 결과 화면. */
async function apply(setup: Terminal): Promise<string> {
  await setup.waitFor(REVIEW);
  await setup.press("Enter");
  const code = await setup.exit(START_LIMIT_MS);
  const text = await setup.transcript();
  expect(code, text).toBe(0);
  return text;
}

/** 결과 화면이 말한 pid. launchd 와 포트의 pid 와 같아야 한다. */
async function verifiedPid(result: string): Promise<number> {
  const pid = Number(/실행 중 \(pid (\d+)\) · 응답 확인됨/.exec(result)?.[1]);
  expect(await runningPid(), result).toBe(pid);
  expect(await listeners(PORT)).toEqual([pid]);
  return pid;
}

beforeAll(async () => {
  if ((await service()) !== undefined) throw new Error("Gateway 서비스가 이미 올라와 있다 — 시작하지 않는다");
});

beforeEach(() => {
  box = makeBox(CHAT_CONFIG);
});

afterEach(async ({ task }) => {
  if (task.result?.state === "fail") process.stderr.write(`\n── ${task.name}\n${await diagnostics(box)}\n`);
  await cleanUp(box);
});

describe("실제 launchd 위의 sponge chat·setup", () => {
  it("TC-DAEMON-06 서비스가 install 한 셸의 PATH 를 그대로 받는다", async () => {
    const PATH = `${path.join(box.dataDir, "only-in-this-shell")}:${process.env["PATH"]!}`;
    const pid = await install({ PATH });
    const given = /^\tenvironment = \{\n([\s\S]*?)^\t\}/m.exec((await service())!.raw)?.[1];
    expect(given).toContain(`\t\tPATH => ${PATH}\n`);
    expect(await processEnvOf(pid, "PATH")).toBe(PATH);
  });

  it("TC-DAEMON-13 켜진 서비스에는 붙기만 하고, 꺼진 서비스는 chat 이 launchd 로 시작한다", async () => {
    const old = await install();
    expect(box.pidFile()).toBe(old);

    // ⓑ
    expect(await chatOnce()).toContain("Gateway 연결됨 (상시 모드)");
    expect(await runningPid()).toBe(old);

    // ⓒ
    const already = await box.sponge(["gateway", "start"]);
    expect(already.code, already.text).toBe(0);
    expect(already.text).toContain(`이미 실행 중입니다 (pid ${String(old)})`);
    expect(await runningPid()).toBe(old);

    // ⓓ
    expect((await box.sponge(["gateway", "stop"])).code).toBe(0);
    const off = await statusWithFace();
    expect(off.beside).toEqual([STATUS_NAME, "실행 중 아님 · 상시 모드", "시작: sponge chat 또는 sponge gateway start", ""]);
    expect(off.text).toContain("실행 중 아님 · 상시 모드");
    expect(off.face).toEqual(await face("off"));

    const chat = await openChat();
    const pid = await runningPid();
    expect(pid).not.toBe(old);
    expect(box.pidFile()).toBe(pid);
    expect(await parentOf(pid)).toBe(1);
    const said = await leaveChat(chat);
    expect(said).toContain("Gateway 서비스를 시작했습니다 (상시 모드)");
    expect(said).toContain(`백그라운드에 남아 있습니다 (pid ${String(pid)}) — 사유: ${ALWAYS_ON}`);
    expect(isAlive(pid)).toBe(true);

    const on = await statusWithFace();
    expect(on.beside[0]).toBe(STATUS_NAME);
    expect(on.beside[1]).toBe(`실행 중 (pid ${String(pid)}) · 상시 모드`);
    expect(on.beside[2]).toContain(`상주 사유: ${ALWAYS_ON}`);
    expect(on.beside[3]).toBe("끄려면: sponge gateway stop");
    expect(on.text).toContain(`실행 중 (pid ${String(pid)}) · 상시 모드`);
    expect(on.text).toContain(`상주 사유: ${ALWAYS_ON}`);
    expect(on.face).toEqual(await face("idle"));
    expect(on.face).not.toEqual(off.face);
  });

  it("TC-DAEMON-26 launchd 가 표지를 넣어 대화가 끝나도 남고, 표지 없는 옛 정의는 세션처럼 꺼진다", async () => {
    const shell = { SPONGE_GATEWAY_SERVICE: "0" };
    const MARK = /\s*<key>SPONGE_GATEWAY_SERVICE<\/key>\s*<string>1<\/string>/;
    const expectMarked = async (pid: number): Promise<void> => {
      expect(fs.readFileSync(PLIST, "utf-8")).toMatch(MARK);
      expect((await service())?.raw).toContain("SPONGE_GATEWAY_SERVICE => 1");
      expect(await processEnvOf(pid, "SPONGE_GATEWAY_SERVICE")).toBe("1");
    };

    // ①
    const pid = await install(shell);
    await expectMarked(pid);
    expect(fs.readFileSync(PLIST, "utf-8")).not.toMatch(/api_key|token|sk-/i);

    // ②
    expect(await leaveChat(await openChat(shell))).toContain(`사유: ${ALWAYS_ON}`);
    await sleep(60_000);
    expect(await runningPid()).toBe(pid);
    expect(await status()).toContain(`상주 사유: ${ALWAYS_ON}`);

    // ③ — 안내는 그 Gateway 가 살아 있는 동안에만 나온다
    const plist = fs.readFileSync(PLIST, "utf-8");
    fs.writeFileSync(PLIST, plist.replace(MARK, ""));
    expect(fs.readFileSync(PLIST, "utf-8")).not.toContain("SPONGE_GATEWAY_SERVICE");
    expect((await bootout()).code).toBe(0);
    // 살아 있던 서비스는 명령이 끝난 뒤에 내려간다 — 그 전에 올리면 launchd 가 거부한다(Bootstrap failed: 5).
    await until("서비스가 다 내려간다", 20_000, async () => ((await service()) === undefined && !isAlive(pid) ? true : undefined));
    const loaded = await bootstrap();
    expect(loaded.code, loaded.text).toBe(0);
    const chat = await openChat();
    const unmarked = await runningPid();
    expect(await processEnvOf(unmarked, "SPONGE_GATEWAY_SERVICE")).toBeUndefined();
    const warned = await status();
    expect(warned).toContain(UNMARKED_NOTICE);
    console.log(`TC-DAEMON-26 표지를 지운 정의의 "정의가 다르다" 줄: ${warned.includes(STALE_NOTICE) ? "있음" : "없음"}`);
    await leaveChat(chat);
    await sleep(20_000);
    expect(isAlive(unmarked)).toBe(false);
    expect(await listeners(PORT)).toEqual([]);
    const view = await service();
    expect(view).toBeDefined();
    expect(view?.pid).toBeUndefined();

    // ④
    const restored = await install(shell);
    await expectMarked(restored);
    const cured = await status();
    expect(cured).toContain(`상주 사유: ${ALWAYS_ON}`);
    expect(cured).not.toContain(UNMARKED_NOTICE);
    expect(cured).not.toContain(STALE_NOTICE);
    await sleep(10_000);
    expect(await runningPid()).toBe(restored);
  });

  it("TC-DAEMON-35 setup 에서 상시 모드를 고르면 등록되고, 이어지는 chat 은 다시 띄우지 않는다", async () => {
    fs.rmSync(box.configFile);

    // ①
    const setup = await setupToRunMode({ pickProvider: true });
    await setup.press("Down");
    expect(await setup.waitFor(picked("상시 모드"))).toContain("OS 서비스로 등록해 로그인할 때 자동으로 시작합니다");
    expect(await afterRunMode(setup)).toBe("review");
    expect(await setup.screen()).toMatch(/실행 방식:\s+상시 모드 \(OS 서비스\)/);
    const result = await apply(setup);
    expect(result).toMatch(/실행 방식\s+상시 모드 \(OS 서비스\)/);
    for (const part of ["sponge gateway stop", "sponge gateway uninstall", box.gatewayLog, box.daemonLog]) expect(result).toContain(part);

    // ②
    const pid = await verifiedPid(result);
    expect((await service())?.raw).toContain("SPONGE_GATEWAY_SERVICE => 1");
    expect(fs.readFileSync(PLIST, "utf-8")).not.toMatch(/api_key|token|sk-/i);
    const now = await status();
    expect(now).toContain(`실행 중 (pid ${String(pid)}) · 상시 모드`);
    expect(now).toContain(`상주 사유: ${ALWAYS_ON}`);

    // ③
    const runs = (await service())?.runs;
    const chat = await openChat();
    expect(await gatewayProcesses()).toEqual([pid]);
    await leaveChat(chat);
    expect((await service())?.runs).toBe(runs);
    expect(readLog(box.daemonLog)).not.toContain("EADDRINUSE");
    await sleep(30_000);
    expect(await runningPid()).toBe(pid);
  });

  it("TC-DAEMON-36 다시 setup 하면 상시 모드가 기본값이고, 재시작·그대로 두기·꺼진 서비스가 저마다 맞게 끝난다", async () => {
    const old = await install();
    const hash = plistHash();

    // ① Enter 만
    let setup = await setupToRunMode();
    expect(await setup.screen()).toContain(picked("상시 모드"));
    expect(await afterRunMode(setup)).toBe("restart");
    expect(await setup.screen()).toContain(picked("재시작"));
    await setup.press("Enter");
    const pid = await verifiedPid(await apply(setup));
    expect(pid).not.toBe(old);
    expect(plistHash()).toBe(hash);

    // ② 그대로 두기
    setup = await setupToRunMode();
    expect(await afterRunMode(setup)).toBe("restart");
    await setup.press("Down");
    await setup.waitFor(picked("그대로 두기"));
    await setup.press("Enter");
    expect(await apply(setup)).toContain(`실행 중 (pid ${String(pid)}) · 이전 설정으로 실행 중 — 반영하려면 sponge gateway restart`);
    expect(await runningPid()).toBe(pid);
    expect(plistHash()).toBe(hash);

    // ③ 표지 없는 옛 정의는 TC-DAEMON-26 이 본다. ④ 서비스는 남기고 프로세스만 끈 뒤
    expect((await box.sponge(["gateway", "stop"])).code).toBe(0);
    setup = await setupToRunMode();
    expect(await afterRunMode(setup)).toBe("review");
    await verifiedPid(await apply(setup));
    expect(plistHash()).toBe(hash);
  });

  it("TC-DAEMON-37 setup 에서 세션 모드로 바꾸면 서비스가 해제되고, 다시 Enter 만 눌러도 등록되지 않는다", async () => {
    const pid = await install();
    const setup = await setupToRunMode();
    await setup.press("Up");
    expect(await setup.waitFor(picked("세션 모드"))).toContain("지금 등록된 서비스를 해제합니다 — 서비스 Gateway가 꺼지고 예약·Telegram이 멈춥니다.");
    expect(await afterRunMode(setup)).toBe("review");
    const result = await apply(setup);
    expect(result).toMatch(/실행 방식\s+세션 모드/);
    expect(result).toContain("꺼져 있음 — sponge chat이 시작합니다");

    const expectUnregistered = async (): Promise<void> => {
      expect(await service()).toBeUndefined();
      expect(plistInstalled()).toBe(false);
      expect(await listeners(PORT)).toEqual([]);
      expect(await status()).toContain("실행 중 아님 · 세션 모드");
    };
    expect(isAlive(pid)).toBe(false);
    await expectUnregistered();

    const again = await setupToRunMode();
    expect(await again.screen()).toContain(picked("세션 모드"));
    expect(await afterRunMode(again)).toBe("review");
    await apply(again);
    await expectUnregistered();
  });

  it("TC-DAEMON-48 포트를 다른 프로그램이 쓰는 동안 몰아서 재기동하지 않고, 풀리면 스스로 돌아온다", async () => {
    const failures = (): number => countOf(readLog(box.gatewayLog), '"gateway.start_failed"');
    const squatter = http.createServer((_request, response) => void response.writeHead(501).end());
    await new Promise<void>((resolve) => squatter.listen(PORT, "127.0.0.1", resolve));
    try {
      await box.sponge(["gateway", "install"]);
      expect(plistInstalled()).toBe(true);
      await until("포트를 못 잡은 기동이 기록된다", 20_000, () => (failures() > 0 ? true : undefined));
      const began = Date.now();

      // ③ 첫 재시도(60초) 전에 부른다 — launchd 가 스스로 올린 횟수와 섞이지 않는다
      const runs = (await service())?.runs;
      const chat = await box.terminal(["chat"]);
      await chat.waitFor(FIRST_PROJECT);
      await chat.press("Enter");
      expect(await chat.exit(30_000)).toBe(1);
      const started = await box.sponge(["gateway", "start"]);
      expect(started.code, started.text).toBe(1);
      for (const said of [await chat.transcript(), started.text]) {
        expect(said).toContain(PORT_TAKEN);
        expect(said).not.toContain(DELAY_NOTICE);
      }
      expect((await service())?.runs).toBe(runs);

      // ②
      await sleep(Math.max(0, began + 60_000 - Date.now()));
      const count = failures();
      console.log(`TC-DAEMON-48 60초 동안 기동 실패 ${String(count)}건`);
      expect(count).toBeGreaterThanOrEqual(1);
      expect(count).toBeLessThanOrEqual(2);
      expect(readLog(box.daemonLog).split("\n").length).toBeLessThan(100);
    } finally {
      squatter.closeAllConnections();
      await new Promise<void>((resolve) => squatter.close(() => resolve()));
    }

    // ④
    const pid = await until("서비스가 스스로 포트를 잡는다", 70_000, async () => (await listeners(PORT))[0]);
    expect(await runningPid()).toBe(pid);
    const now = await until("응답한다", 15_000, async () => {
      const text = await status();
      return text.includes(`상주 사유: ${ALWAYS_ON}`) ? text : undefined;
    });
    expect(now).toContain(`실행 중 (pid ${String(pid)}) · 상시 모드`);
  });

  it("TC-DAEMON-68 서비스 Gateway 가 자기 빌드를 말하고, 실행 코드가 바뀐 때만 chat 이 한 번 바꾼다", async () => {
    const REPLACING = "진행 중인 일이 없어 지금 버전으로 다시 시작합니다";
    const RUNTIME = ["bin", "src", "skills", "prompts", "docs", "package.json", "pnpm-lock.yaml", "tsconfig.json"];
    const edited = path.join(REPO, "src/core/gateway/build-identity.ts");
    const original = fs.readFileSync(edited);
    const unrelated = "dev/tc-daemon-68.tmp";
    const head = await git("rev-parse", "HEAD");
    // 공개 트리에는 .gitignore 가 없어 설치물이 추적 밖 파일로 보인다 — 추적하는 파일이 깨끗한지와, 끝이 시작과 같은지를 본다.
    expect(await git("status", "--porcelain", "--untracked-files=no")).toBe("");
    const untouched = await git("status", "--porcelain");

    /** 대화를 한 번 열고 닫는다 — 교체 안내가 `times` 번이고 그만큼만 pid 가 바뀐다. */
    const chatReplaces = async (times: 0 | 1): Promise<void> => {
      const before = await runningPid();
      const said = await chatOnce();
      expect(said).toContain("(상시 모드)");
      expect(countOf(said, REPLACING), said).toBe(times);
      expect(said).not.toContain("여전히 버전이 다릅니다");
      const after = await runningPid();
      if (times === 0) expect(after).toBe(before);
      else expect(after).not.toBe(before);
    };

    try {
      // 1
      await install();
      expect(await status()).not.toContain("버전이 다른 Gateway");
      const build = await reportedBuild();
      expect(build).toBe(`${SPONGE_VERSION}+${(await git("log", "-1", "--format=%H", "HEAD", "--", ...RUNTIME)).slice(0, 12)}`);
      // 2
      await chatReplaces(0);
      // 3·4
      fs.appendFileSync(edited, "\n");
      await chatReplaces(1);
      await chatReplaces(0);
      // 5
      fs.writeFileSync(edited, original);
      await chatReplaces(1);
      // 6
      fs.mkdirSync(path.join(REPO, "dev"), { recursive: true });
      fs.writeFileSync(path.join(REPO, unrelated), "x\n");
      await git("add", "--force", unrelated);
      await git("commit", "--quiet", "-m", "tc: daemon-68");
      expect(await git("rev-parse", "HEAD")).not.toBe(head);
      await chatReplaces(0);
      expect(await reportedBuild()).toBe(build);
      const started = readLog(box.gatewayLog).split("\n").filter((line) => line.includes('"gateway.started"'));
      expect((JSON.parse(started.at(-1)!) as { build?: string }).build).toBe(build);
    } finally {
      fs.writeFileSync(edited, original);
      await git("reset", "--quiet", "--soft", head);
      await git("rm", "--quiet", "--force", "--ignore-unmatch", unrelated);
      expect(await git("status", "--porcelain")).toBe(untouched);
      expect(await git("rev-parse", "HEAD")).toBe(head);
    }
  });
});

/** 색과 폭이 있는 터미널의 `gateway status` — 글, 캐릭터 네 줄의 칸(색 포함), 그 옆에 붙은 글. */
async function statusWithFace(): Promise<{ text: string; face: Cell[][]; beside: string[] }> {
  const terminal = await box.terminal(["gateway", "status"]);
  expect(await terminal.exit()).toBe(0);
  const seen = statusFaceOf(await terminal.transcript({ colors: true }), STATUS_NAME);
  return { text: await terminal.transcript(), ...seen };
}

const face = async (name: "off" | "idle"): Promise<Cell[][]> =>
  faceCells(screenCells((await drawn((depth) => ansiRows(smallCharacter(SMALL_SCREENS[name]), depth).map((row) => ` ${row}`))).join("\n")));
