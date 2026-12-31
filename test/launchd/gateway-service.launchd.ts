/**
 * `sponge gateway` 의 상시 모드를 **실제 launchd** 로 본다 — 정의가 받아들여지는지, 죽으면 되살아나고 끄면 되살아나지 않는지,
 * 되살리는 간격, 재설치·제거. 가짜 실행기를 쓰는 unit 은 이 사실을 볼 수 없다.
 *
 * 사람이 돌리던 통합 TC 9개의 기대값을 그대로 옮겼고 시험 이름이 그 ID 다(T-1781). ID 가 없는 시험은 옮긴 TC 없이
 * 여기서 생긴 것이다. 저마다 새 데이터 폴더에서 시작해 서비스를 지우고 끝나므로 하나가 실패해도 나머지는 자기 결과를 낸다.
 * 기다리는 시간의 대부분은 launchd 의 `ThrottleInterval`(60초)이다.
 * 여기서 보지 않는 것: 실제 로그아웃·로그인(`bootout` → `bootstrap` 으로 흉내 낸다), 화면이 필요한 `sponge chat`·setup.
 */
import fs from "node:fs";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CONFIG,
  PLIST,
  PORT,
  bootout,
  bootstrap,
  cleanUp,
  diagnostics,
  gatewayProcesses,
  isAlive,
  labelCount,
  launchAgents,
  listeners,
  makeBox,
  parentOf,
  plistHash,
  plistInstalled,
  readLog,
  service,
  serviceGateway,
  serviceProcesses,
  sleep,
  until,
  type Box,
} from "./service-harness.js";

const DELAY_NOTICE = "launchd 가 직전 기동 60초 안이라 Gateway 를 늦게 올립니다";
const STALE_NOTICE = "설치된 서비스 정의가 지금 버전이 쓰는 정의와 다릅니다";
const CORRUPT_NOTICE = "설정 파일이 손상돼 Gateway 가 시작되지 않습니다";

const countOf = (text: string, part: string): number => text.split(part).length - 1;

let box: Box;

/** 서비스를 등록하고 그 Gateway 의 pid 를 돌려준다. */
async function install(env: Readonly<Record<string, string>> = {}): Promise<number> {
  const installed = await box.sponge(["gateway", "install"], env);
  expect(installed.code, installed.text).toBe(0);
  return serviceGateway();
}

beforeAll(async () => {
  // 정의 파일 없이 올라와 있는 서비스도 이 시험의 것이 아니다.
  if ((await service()) !== undefined) throw new Error("Gateway 서비스가 이미 올라와 있다 — 시작하지 않는다");
});

beforeEach(() => {
  box = makeBox();
});

afterEach(async ({ task }) => {
  if (task.result?.state === "fail") process.stderr.write(`\n── ${task.name}\n${await diagnostics(box)}\n`);
  await cleanUp(box);
});

describe("실제 launchd 위의 sponge gateway", () => {
  it("TC-DAEMON-01 install 이 launchd 에 로드되고 Gateway 가 뜬다", async () => {
    const secrets = { ANTHROPIC_API_KEY: "launchd-run-fake-value", TELEGRAM_BOT_TOKEN: "launchd-run-fake-value" };
    const installed = await box.sponge(["gateway", "install"], secrets);
    expect(installed.code, installed.text).toBe(0);
    expect(installed.text).toContain("API 키는 서비스에 전달되지 않습니다");
    expect(installed.text).toContain("macOS는 로그인 시 자동 시작됩니다");

    const pid = await serviceGateway();
    const { raw } = (await service())!;
    expect(raw).toContain(`PORT => ${String(PORT)}`);
    expect(raw).toContain(`SPONGE_DATA_DIR => ${box.dataDir}`);
    expect(raw).toContain("SPONGE_GATEWAY_SERVICE => 1");
    expect(raw).toMatch(/^\t\tPATH => .+$/m);

    const plist = fs.readFileSync(PLIST, "utf-8");
    expect(plist).not.toMatch(/api_key|token|sk-/i);
    expect(plist).not.toContain("launchd-run-fake-value");
    expect(plist).toMatch(/<key>ThrottleInterval<\/key>\s*<integer>60<\/integer>/);

    expect(await listeners(PORT)).toEqual([pid]);
    expect(box.pidFile()).toBe(pid);
    expect(fs.existsSync(box.daemonLog)).toBe(true);
    expect(readLog(box.daemonLog)).not.toMatch(/Cannot find module|ERR_/);
  });

  it("TC-DAEMON-02 크래시(SIGKILL) 뒤 OS 가 되살린다", async () => {
    const old = await install();
    // 기동 60초 안의 크래시는 launchd 가 남은 간격만큼 늦춘다 — 오래 돈 Gateway 의 크래시를 본다.
    await sleep(62_000);
    expect((await serviceProcesses())?.gateway).toBe(old);
    process.kill(old, "SIGKILL");
    const revived = await until("새 pid 로 되살아나 포트를 다시 쥔다", 20_000, async () => {
      const gateway = (await serviceProcesses())?.gateway;
      if (gateway === undefined || gateway === old) return undefined;
      return (await listeners(PORT)).includes(gateway) ? gateway : undefined;
    });
    expect(revived).not.toBe(old);
  });

  // 남은 Gateway 를 치우는 것은 launchd 의 기본 동작이다. 정의에 `AbandonProcessGroup` 이 들어가거나 주 프로세스가 Gateway 를 다른
  // 프로세스 그룹으로 띄우면, 옛 Gateway 가 포트를 쥔 채 남고 새 Gateway 는 뜨지 못한다.
  it("주 프로세스만 강제 종료(SIGKILL)돼도 옛 Gateway 가 끝나고 새 Gateway 가 포트를 쥔다", async () => {
    const oldGateway = await install();
    // 기동 60초 안이면 launchd 가 남은 간격만큼 재기동을 늦춘다.
    await sleep(62_000);
    const old = (await serviceProcesses())!;
    expect(old.gateway).toBe(oldGateway);
    process.kill(old.main, "SIGKILL");
    // Gateway 의 종료 절차는 5초가 한도다.
    await until("옛 Gateway 가 끝난다", 10_000, () => (isAlive(old.gateway) ? undefined : true));
    const revived = await until("두 프로세스가 새로 떠서 포트를 쥔다", 20_000, async () => {
      const now = await serviceProcesses();
      if (now === undefined || now.main === old.main || now.gateway === old.gateway) return undefined;
      return (await listeners(PORT)).includes(now.gateway) ? now : undefined;
    });
    expect(await listeners(PORT)).toEqual([revived.gateway]);
  });

  it("TC-DAEMON-04 uninstall 이 완전히 제거하고 다시 불러도 안전하다", async () => {
    const before = launchAgents();
    const pid = await install();

    const removed = await box.sponge(["gateway", "uninstall"]);
    expect(removed.code, removed.text).toBe(0);
    expect(plistInstalled()).toBe(false);
    expect(await service()).toBeUndefined();
    expect(isAlive(pid)).toBe(false);
    expect(await gatewayProcesses()).toEqual([]);
    expect(launchAgents()).toEqual(before);

    const status = await box.sponge(["gateway", "status"]);
    expect(status.text).toContain("실행 중 아님 · 세션 모드");

    const again = await box.sponge(["gateway", "uninstall"]);
    expect(again.code, again.text).toBe(0);
    expect(again.text).toContain("등록된 Gateway 서비스가 없습니다");
  });

  it("TC-DAEMON-07 로그인 때처럼 정의를 다시 올리면 시작 명령 없이 뜬다", async () => {
    await install();
    const stopped = await box.sponge(["gateway", "stop"]);
    expect(stopped.code, stopped.text).toBe(0);
    expect((await bootout()).code).toBe(0);
    expect(await service()).toBeUndefined();

    const loaded = await bootstrap();
    expect(loaded.code, loaded.text).toBe(0);
    await sleep(10_000);
    const pid = await serviceGateway();
    expect((await box.sponge(["gateway", "status"])).text).toContain(`실행 중 (pid ${String(pid)}) · 상시 모드`);
    expect(await listeners(PORT)).toEqual([pid]);
  });

  it("TC-DAEMON-08 재설치가 정의를 갱신하고, 같은 값이면 그대로다", async () => {
    const old = await install();
    const moved = PORT + 1;
    const env = { PORT: String(moved) };

    const pid = await install(env);
    expect(fs.readFileSync(PLIST, "utf-8")).toMatch(new RegExp(`<key>PORT</key>\\s*<string>${String(moved)}</string>`));
    const { raw } = (await service())!;
    expect(raw).toContain(`PORT => ${String(moved)}`);
    expect(raw).toContain("SPONGE_GATEWAY_SERVICE => 1");
    expect(await listeners(moved)).toEqual([pid]);
    expect(await listeners(PORT)).toEqual([]);
    expect(isAlive(old)).toBe(false);

    const hash = plistHash();
    const again = await install(env);
    expect(plistHash()).toBe(hash);
    expect(await listeners(moved)).toEqual([again]);
    expect(await labelCount()).toBe(1);
  });

  it("TC-DAEMON-14 start·restart·stop 이 서비스로 돌고 정의 파일을 덮어쓰지 않는다", async () => {
    await install();
    const hash = plistHash();

    // ① 올라와 있는 서비스를 kickstart 로
    expect((await box.sponge(["gateway", "stop"])).code).toBe(0);
    const kicked = await box.sponge(["gateway", "start"]);
    expect(kicked.code, kicked.text).toBe(0);
    await serviceGateway();

    // ② 내려간 서비스를 bootstrap 으로
    expect((await bootout()).code).toBe(0);
    expect((await box.sponge(["gateway", "status"])).text).toContain("상시 모드");
    const started = await box.sponge(["gateway", "start"]);
    expect(started.code, started.text).toBe(0);
    const old = await serviceGateway();

    // ③ 직전 기동 60초 안의 restart 는 launchd 의 간격을 안내하고 기다린 뒤 성공한다
    const restarted = await box.sponge(["gateway", "restart"]);
    expect(restarted.code, restarted.text).toBe(0);
    expect(countOf(restarted.text, DELAY_NOTICE)).toBe(1);
    expect(restarted.text).not.toContain("실패");
    expect(await serviceGateway()).not.toBe(old);

    // ④ stop 은 정상 종료라 되살아나지 않는다
    const stopped = await box.sponge(["gateway", "stop"]);
    expect(stopped.text).toContain("다음 로그인 때 다시 시작");
    expect(stopped.text).toContain("sponge gateway uninstall");
    await sleep(30_000);
    const view = await service();
    expect(view).toBeDefined();
    expect(view?.pid).toBeUndefined();
    expect(view?.lastExitCode).toBe("0");
    expect((await box.sponge(["gateway", "status"])).text).toContain("실행 중 아님 · 상시 모드");

    // ⑤
    expect(plistHash()).toBe(hash);
  });

  it("TC-DAEMON-25 세션 Gateway 가 있으면 먼저 내리고 등록하며, 못 내리면 등록하지 않는다", async () => {
    expect((await box.sponge(["gateway", "start"])).code).toBe(0);
    const old = box.pidFile()!;
    expect(isAlive(old)).toBe(true);

    const installed = await box.sponge(["gateway", "install"]);
    expect(installed.code, installed.text).toBe(0);
    expect(installed.text).toContain(`실행 중이던 Gateway(pid ${String(old)})를 먼저 종료했습니다`);
    expect(isAlive(old)).toBe(false);
    const pid = await serviceGateway();
    const first = await service();
    const main = first!.pid!;
    const onlyTheService = async (): Promise<void> => {
      expect(await listeners(PORT)).toEqual([pid]);
      expect(await gatewayProcesses()).toEqual([pid]);
      expect(await parentOf(pid)).toBe(main);
      expect(await parentOf(main)).toBe(1);
    };
    await onlyTheService();
    await sleep(30_000);
    await onlyTheService();
    const later = await service();
    expect(later?.pid).toBe(main);
    expect(later?.runs).toBe(first?.runs);
    expect(readLog(box.daemonLog)).not.toMatch(/EADDRINUSE|address already in use/i);
    expect((await box.sponge(["gateway", "uninstall"])).code).toBe(0);

    // SIGTERM 에 답하지 못하는 프로세스
    expect((await box.sponge(["gateway", "start"])).code).toBe(0);
    const stuck = box.pidFile()!;
    process.kill(stuck, "SIGSTOP");
    const refused = await box.sponge(["gateway", "install"]);
    expect(refused.code).not.toBe(0);
    expect(refused.text).toContain(`실행 중인 Gateway(pid ${String(stuck)})가 종료되지 않아 서비스를 등록하지 않았습니다`);
    expect(plistInstalled()).toBe(false);
    expect(await service()).toBeUndefined();
    process.kill(stuck, "SIGKILL");
  });

  it("TC-DAEMON-64 손상된 설정이면 이유를 말하며 뜨지 않고, 60초 간격으로만 다시 시도하고, 고치면 돌아온다", async () => {
    const corrupt = (): void => fs.writeFileSync(box.configFile, CONFIG.trimEnd().replace(/\}$/, ""));
    const repair = (): void => fs.writeFileSync(box.configFile, CONFIG);
    /** 거부가 로그에 남은 시각들. */
    const refusals = (): number[] =>
      readLog(box.gatewayLog)
        .split("\n")
        .filter((line) => line.includes("config.corrupt_refused"))
        .map((line) => Date.parse((JSON.parse(line) as { at: string }).at));
    await install({ ANTHROPIC_API_KEY: "launchd-run-fake-value" });

    // 1
    corrupt();
    const refused = await box.sponge(["gateway", "restart"]);
    expect(refused.code, refused.text).toBe(1);
    expect(refused.text).toContain(CORRUPT_NOTICE);
    expect(refused.text).toMatch(/sponge\.config\.json: JSON 문법 오류 \(\d+번째 줄 \d+번째 칸\)/);

    // 2
    const status = await box.sponge(["gateway", "status"]);
    expect(status.text).toContain("실행 중 아님");
    expect(status.text).toMatch(new RegExp(`⚠ ${CORRUPT_NOTICE}`));

    // 3 — 둘째 거부까지 본다. 간격은 launchd 가 정한다.
    await until("launchd 가 다시 시도한다", 75_000, () => (refusals().length >= 2 ? true : undefined));
    await sleep(2_000);
    const times = refusals();
    expect(times).toHaveLength(2);
    expect(countOf(readLog(box.daemonLog), CORRUPT_NOTICE) + countOf(readLog(box.daemonLog), "The config file is corrupt")).toBe(2);
    const gapSeconds = (times[1]! - times[0]!) / 1000;
    console.log(`TC-DAEMON-64 거부 간격 ${gapSeconds.toFixed(1)}초`);
    expect(gapSeconds).toBeGreaterThan(50);
    expect(gapSeconds).toBeLessThan(70);
    expect(readLog(box.gatewayLog)).not.toMatch(/api\.anthropic\.com|api\.telegram\.org/);

    // 4
    repair();
    await until("고친 설정으로 스스로 돌아온다", 70_000, async () => ((await listeners(PORT)).length > 0 ? true : undefined));
    expect((await box.sponge(["gateway", "status"])).text).toMatch(/실행 중 \(pid \d+\) · 상시 모드/);

    // 5 — 거부 직후에 고치고 부른 restart 는 남은 간격을 기다린다
    corrupt();
    process.kill(await serviceGateway(), "SIGKILL");
    await until("한 번 더 거부한다", 75_000, () => (refusals().length >= 3 ? true : undefined));
    repair();
    const began = Date.now();
    const restarted = await box.sponge(["gateway", "restart"]);
    console.log(`TC-DAEMON-64 거부 직후 restart ${((Date.now() - began) / 1000).toFixed(1)}초`);
    expect(restarted.code, restarted.text).toBe(0);
    expect(countOf(restarted.text, DELAY_NOTICE)).toBe(1);
    expect(restarted.text).not.toContain("실패");
    await serviceGateway();
  });

  it("TC-DAEMON-66 옛 정의를 status 가 알리고 다시 install 하면 사라진다", async () => {
    const status = async (env: Readonly<Record<string, string>> = {}): Promise<string> => {
      const result = await box.sponge(["gateway", "status"], env);
      expect(result.code, result.text).toBe(0);
      return result.text;
    };
    // 1·2 — 최신 정의에는 나오지 않는다. 다른 셸은 PATH 로 흉내 낸다.
    await install();
    expect(await status()).not.toContain(STALE_NOTICE);
    expect(await status({ PATH: "/usr/bin:/bin" })).not.toContain(STALE_NOTICE);

    // 3 — 재기동 간격이 없던 시절의 정의
    const plist = fs.readFileSync(PLIST, "utf-8");
    const older = plist.replace(/\s*<key>ThrottleInterval<\/key>\s*<integer>60<\/integer>/, "");
    expect(older).not.toBe(plist);
    fs.writeFileSync(PLIST, older);
    const expectStale = (text: string): void => {
      const lines = text.split("\n");
      const at = lines.findIndex((line) => line.includes(STALE_NOTICE));
      expect(countOf(text, STALE_NOTICE)).toBe(1);
      expect(lines[at]).toContain(PLIST);
      expect(lines[at + 1]).toContain("서비스 정의:");
    };
    expectStale(await status());

    // 4
    expect((await box.sponge(["gateway", "stop"])).code).toBe(0);
    expectStale(await status());

    // 5
    await install();
    expect(await status()).not.toContain(STALE_NOTICE);
  });
});
