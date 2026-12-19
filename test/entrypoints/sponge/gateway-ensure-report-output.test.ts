/**
 * T-1535 — `gateway start|restart`·`sponge chat`·`sponge project new` 가 기동 결과마다 내는 출력·순서·출력 대상·
 * 종료 코드를 고정한다. 기동 결과의 분류를 한 곳으로 모으는 변경 전후로 이 파일은 그대로다.
 * 한 배열에 `gw-out`·`gw-err`(Gateway 명령 deps 의 출력)·`cmd-out`·`cmd-err`(chat·project 의 출력)·`cli`·`rpc` 를 쌓는다.
 * T-1581 — snapshot 은 문구를 고정한다. CLI 프로토콜 번호는 `maskCliProtocol` 이 자리표시자로 바꾼 뒤 비교한다.
 */
import { describe, expect, it } from "vitest";
import {
  ensureCompatibleGateway,
  formatEnsureFailure,
  handleGatewayCommand,
  type GatewayCommandDeps,
  type GatewayStatusQuery,
} from "../../../src/entrypoints/sponge/commands/gateway.js";
import { runChatFlow } from "../../../src/entrypoints/sponge/commands/chat.js";
import { createProjectViaGateway, runProjectNew, type ProjectNewDeps } from "../../../src/entrypoints/sponge/commands/project.js";
import { harness, okQuery, sideEffects, type Harness, type World } from "./gateway-world.js";
import { DEFAULT_PROTOCOL_VERSION } from "../../../src/contracts/gateway/frames.js";

const P = 4101;
const R = 4202;
const NOTICE = "설정 파일을 읽지 못해 무시했습니다 (/c: JSON 문법 오류)";
const IDLE: GatewayStatusQuery = { kind: "incompatible", gatewayProtocol: 2, activity: { activeRuns: 0, clients: 0 } };

type Branch = "attached" | "started" | "failed";

interface Row {
  readonly id: string;
  readonly world: Partial<World>;
  readonly bootLogUnavailable?: boolean;
  /** `ensureCompatibleGateway` 의 상태. `replaced:<안쪽 상태>` 는 교체 결과다. */
  readonly expected: string;
  readonly branch: Branch;
}

const W7: Partial<World> = { pid: P, query: IDLE, queryAfterLaunch: okQuery([]) };

const ROWS: readonly Row[] = [
  { id: "W1", world: { pid: P }, expected: "already", branch: "attached" },
  { id: "W2", world: { pid: P, installed: true }, expected: "already", branch: "attached" },
  { id: "W3", world: { childExitsAfterMs: 300, upDelayMs: 300 }, expected: "joined", branch: "attached" },
  { id: "W4", world: {}, expected: "started", branch: "started" },
  { id: "W5", world: { installed: true }, expected: "started", branch: "started" },
  { id: "W6", world: {}, bootLogUnavailable: true, expected: "started", branch: "started" },
  { id: "W7", world: W7, expected: "replaced:started", branch: "started" },
  { id: "W8", world: { ...W7, childExitsAfterMs: 300, upDelayMs: 300 }, expected: "replaced:joined", branch: "attached" },
  { id: "W9", world: { pid: P, query: IDLE, comesUp: false }, expected: "failed", branch: "failed" },
  { id: "W10", world: { pid: P, query: IDLE }, expected: "incompatible", branch: "failed" },
  { id: "F1", world: { pid: P, query: { ...IDLE, activity: { activeRuns: 1, clients: 0 } } }, expected: "incompatible", branch: "failed" },
  { id: "F2", world: { responderPid: R }, expected: "blocked", branch: "failed" },
  { id: "F3", world: { portTaken: true }, expected: "blocked", branch: "failed" },
  { id: "F4", world: { pid: P, silent: true }, expected: "failed", branch: "failed" },
  { id: "F5", world: { spawnThrows: true }, expected: "failed", branch: "failed" },
  { id: "N1", world: { pid: P, corruptConfigNotice: NOTICE }, expected: "already", branch: "attached" },
  { id: "N2", world: { ...W7, corruptConfigNotice: NOTICE }, expected: "replaced:started", branch: "started" },
  { id: "N3", world: { pid: P, silent: true, corruptConfigNotice: NOTICE }, expected: "failed", branch: "failed" },
];

/**
 * snapshot 에 넣기 전의 기록에서 이 CLI 의 프로토콜 번호를 자리표시자로 바꾼다. 숫자만이 아니라 앞 문구까지 맞춰
 * 바꾸므로, 상수와 다른 번호를 출력하면 그대로 남아 snapshot 이 실패한다.
 */
function maskCliProtocol(record: Record<string, unknown>): unknown {
  const printed = `이 CLI ${String(DEFAULT_PROTOCOL_VERSION)}`;
  return JSON.parse(JSON.stringify(record).replaceAll(printed, "이 CLI <번호>"));
}

/** 행 하나의 세계 — 모든 출력이 `log` 한 배열에 시간순으로 쌓인다. */
function build(row: Pick<Row, "world" | "bootLogUnavailable">): { h: Harness; gateway: GatewayCommandDeps; log: string[] } {
  const h = harness({ ...row.world });
  const log: string[] = [];
  const spawn = h.deps.spawnDetached;
  const gateway: GatewayCommandDeps = {
    ...h.deps,
    ...(row.bootLogUnavailable
      ? {
          spawnDetached: () => {
            const child = spawn();
            return child ? { ...child, bootLog: { unavailable: "EACCES" } } : child;
          },
        }
      : {}),
    stdout: (text) => void log.push(`gw-out:${text}`),
    stderr: (text) => void log.push(`gw-err:${text}`),
  };
  return { h, gateway, log };
}

async function statusOf(row: Row): Promise<string> {
  const result = await ensureCompatibleGateway(build(row).gateway);
  return result.status === "replaced" ? `replaced:${result.result.status}` : result.status;
}

/** 실패한 행의 안내 — 같은 세계를 새로 만들어 `formatEnsureFailure` 의 반환값을 얻는다. */
async function failureNotice(row: Row): Promise<string> {
  const { gateway } = build(row);
  const result = await ensureCompatibleGateway(gateway);
  if (result.status !== "blocked" && result.status !== "failed" && result.status !== "incompatible") {
    throw new Error(`${row.id}: 실패 행이 아니다 (${result.status})`);
  }
  return formatEnsureFailure(gateway, result);
}

/** chat·project 의 시작 줄 — 세션 모드와 상시 모드의 문구가 다르다. */
const startLine = (log: string[]): number => log.findIndex((line) => /Gateway 시작함|서비스를 시작했습니다/.test(line));
const count = (log: string[], entry: string): number => log.filter((line) => line === entry).length;
const indexWith = (log: string[], part: string): number => log.findIndex((line) => line.includes(part));

describe("T-1535 O0 — 각 행의 세계가 의도한 상태를 만든다", () => {
  it.each(ROWS)("$id → $expected", async (row) => {
    expect(await statusOf(row)).toBe(row.expected);
  });
});

describe("T-1535 O1-start — gateway start", () => {
  async function run(row: Row) {
    const { h, gateway, log } = build(row);
    const code = await handleGatewayCommand(["start"], gateway);
    return { code, log, calls: sideEffects(h.calls) };
  }

  it.each(ROWS)("$id 갈래별 기대값", async (row) => {
    const { code, log } = await run(row);
    expect(code).toBe(row.branch === "failed" ? 1 : 0);
    const text = log.join("");
    if (row.branch === "attached") expect(text).toContain("이미 실행 중");
    if (row.branch === "started") expect(text).toContain("시작했습니다");
    if (row.branch === "failed") {
      expect(count(log, `gw-err:${await failureNotice(row)}`)).toBe(1);
      expect(text).not.toContain("이미 실행 중");
      expect(text).not.toContain("시작했습니다");
    }
    if (row.expected.startsWith("replaced:")) {
      expect(log.some((line) => line.startsWith("gw-out:") && line.includes(`Gateway 종료 (pid ${String(P)}`))).toBe(true);
    }
    if (row.id === "N2") {
      const notice = indexWith(log, `gw-err:[sponge] ⚠ ${NOTICE}`);
      const stopped = indexWith(log, `Gateway 종료 (pid ${String(P)}`);
      const branch = indexWith(log, "(pid 200)");
      expect(notice).toBeGreaterThanOrEqual(0);
      expect(stopped).toBeGreaterThan(notice);
      expect(branch).toBeGreaterThan(stopped);
    }
  });

  it("기록", async () => {
    const record: Record<string, unknown> = {};
    for (const row of ROWS) record[row.id] = await run(row);
    expect(maskCliProtocol(record)).toMatchInlineSnapshot(`
      {
        "F1": {
          "calls": [],
          "code": 1,
          "log": [
            "gw-err:[sponge] 포트 3000에서 버전이 다른 Gateway가 응답하고 있습니다 (Gateway 프로토콜 2 · 이 CLI <번호>) — 붙지 않습니다.
        진행 중인 일이 있어 그대로 둡니다 — 실행 중인 작업 1건. 끝난 뒤 \`sponge gateway restart\`로 맞추세요.
      ",
          ],
        },
        "F2": {
          "calls": [],
          "code": 1,
          "log": [
            "gw-err:[sponge] 포트 3000에서 다른 Gateway(pid 4202)가 응답하고 있습니다 — 이 데이터 디렉토리의 Gateway가 아닙니다.
        그 Gateway를 끄거나(kill 4202) 다른 포트를 쓰세요(PORT=<번호>).
      ",
          ],
        },
        "F3": {
          "calls": [],
          "code": 1,
          "log": [
            "gw-err:[sponge] 3000 포트를 Gateway가 아닌 다른 프로그램이 쓰고 있습니다.
        그 프로그램을 종료하거나 다른 포트를 쓰세요(PORT=<번호>). 확인: lsof -i :3000
      ",
          ],
        },
        "F4": {
          "calls": [],
          "code": 1,
          "log": [
            "gw-err:[sponge] Gateway(pid 4101)가 떠 있지만 응답하지 않습니다 — \`sponge gateway restart\`로 다시 시작하세요.
        로그: /home/u/.sponge/gateway.log
      ",
          ],
        },
        "F5": {
          "calls": [
            "spawn",
          ],
          "code": 1,
          "log": [
            "gw-err:[sponge] Gateway를 띄우지 못했습니다: spawn node ENOENT
      ",
          ],
        },
        "N1": {
          "calls": [],
          "code": 0,
          "log": [
            "gw-err:[sponge] ⚠ 설정 파일을 읽지 못해 무시했습니다 (/c: JSON 문법 오류)
      ",
            "gw-out:[sponge] Gateway가 이미 실행 중입니다 (pid 4101).
      ",
          ],
        },
        "N2": {
          "calls": [
            "sigterm:4101",
            "spawn",
          ],
          "code": 0,
          "log": [
            "gw-out:[sponge] 버전이 다른 Gateway(pid 4101)에 진행 중인 일이 없어 지금 버전으로 다시 시작합니다.
      ",
            "gw-err:[sponge] ⚠ 설정 파일을 읽지 못해 무시했습니다 (/c: JSON 문법 오류)
      ",
            "gw-out:[sponge] Gateway 종료 (pid 4101).
      ",
            "gw-out:[sponge] Gateway를 시작했습니다 (pid 200) · 세션 모드
        끄려면: sponge gateway stop
      ",
          ],
        },
        "N3": {
          "calls": [],
          "code": 1,
          "log": [
            "gw-err:[sponge] ⚠ 설정 파일을 읽지 못해 무시했습니다 (/c: JSON 문법 오류)
      ",
            "gw-err:[sponge] Gateway(pid 4101)가 떠 있지만 응답하지 않습니다 — \`sponge gateway restart\`로 다시 시작하세요.
        로그: /home/u/.sponge/gateway.log
      ",
          ],
        },
        "W1": {
          "calls": [],
          "code": 0,
          "log": [
            "gw-out:[sponge] Gateway가 이미 실행 중입니다 (pid 4101).
      ",
          ],
        },
        "W10": {
          "calls": [
            "sigterm:4101",
            "spawn",
          ],
          "code": 1,
          "log": [
            "gw-out:[sponge] 버전이 다른 Gateway(pid 4101)에 진행 중인 일이 없어 지금 버전으로 다시 시작합니다.
      ",
            "gw-err:[sponge] Gateway를 다시 시작했지만 여전히 버전이 다릅니다 (Gateway 프로토콜 2 · 이 CLI <번호>) — 서비스 정의가 다른 설치를 가리키면 \`sponge gateway install\`로 갱신하세요.
      ",
          ],
        },
        "W2": {
          "calls": [],
          "code": 0,
          "log": [
            "gw-out:[sponge] Gateway가 이미 실행 중입니다 (pid 4101).
      ",
          ],
        },
        "W3": {
          "calls": [
            "spawn",
          ],
          "code": 0,
          "log": [
            "gw-out:[sponge] Gateway가 이미 실행 중입니다 (pid 200).
      ",
          ],
        },
        "W4": {
          "calls": [
            "spawn",
          ],
          "code": 0,
          "log": [
            "gw-out:[sponge] Gateway를 시작했습니다 (pid 200) · 세션 모드
        끄려면: sponge gateway stop
      ",
          ],
        },
        "W5": {
          "calls": [
            "service-start",
          ],
          "code": 0,
          "log": [
            "gw-out:[sponge] Gateway 서비스를 시작했습니다 (pid 200) · 상시 모드
      ",
          ],
        },
        "W6": {
          "calls": [
            "spawn",
          ],
          "code": 0,
          "log": [
            "gw-err:[sponge] 부트 로그를 남기지 못했습니다 (EACCES) — Gateway는 정상적으로 시작됩니다.
      ",
            "gw-out:[sponge] Gateway를 시작했습니다 (pid 200) · 세션 모드
        끄려면: sponge gateway stop
      ",
          ],
        },
        "W7": {
          "calls": [
            "sigterm:4101",
            "spawn",
          ],
          "code": 0,
          "log": [
            "gw-out:[sponge] 버전이 다른 Gateway(pid 4101)에 진행 중인 일이 없어 지금 버전으로 다시 시작합니다.
      ",
            "gw-out:[sponge] Gateway 종료 (pid 4101).
      ",
            "gw-out:[sponge] Gateway를 시작했습니다 (pid 200) · 세션 모드
        끄려면: sponge gateway stop
      ",
          ],
        },
        "W8": {
          "calls": [
            "sigterm:4101",
            "spawn",
          ],
          "code": 0,
          "log": [
            "gw-out:[sponge] 버전이 다른 Gateway(pid 4101)에 진행 중인 일이 없어 지금 버전으로 다시 시작합니다.
      ",
            "gw-out:[sponge] Gateway 종료 (pid 4101).
      ",
            "gw-out:[sponge] Gateway가 이미 실행 중입니다 (pid 200).
      ",
          ],
        },
        "W9": {
          "calls": [
            "sigterm:4101",
            "spawn",
            "kill",
          ],
          "code": 1,
          "log": [
            "gw-out:[sponge] 버전이 다른 Gateway(pid 4101)에 진행 중인 일이 없어 지금 버전으로 다시 시작합니다.
      ",
            "gw-err:[sponge] Gateway 시작에 실패했습니다. 로그를 확인하세요: /home/u/.sponge/gateway.log
        부트 로그: /home/u/.sponge/gateway-boot.log
      ",
          ],
        },
      }
    `);
  });
});

describe("T-1535 O1-restart — gateway restart", () => {
  const WORLDS: ReadonlyArray<{ id: string; world: Partial<World> }> = [
    { id: "session", world: { pid: P } },
    { id: "service", world: { pid: P, installed: true } },
    { id: "off", world: {} },
    { id: "joined", world: { childExitsAfterMs: 300, upDelayMs: 300 } },
    { id: "foreign", world: { responderPid: R } },
    { id: "port-taken", world: { portTaken: true } },
    { id: "spawn-error", world: { spawnThrows: true } },
    { id: "stuck", world: { pid: P, diesOnStop: false } },
    { id: "corrupt", world: { pid: P, corruptConfigNotice: NOTICE } },
  ];

  it("기록 — 실패한 행에는 성공 줄이 없다", async () => {
    const record: Record<string, unknown> = {};
    for (const { id, world } of WORLDS) {
      const { h, gateway, log } = build({ world });
      const code = await handleGatewayCommand(["restart"], gateway);
      if (code !== 0) {
        expect(log.join(""), id).not.toContain("시작했습니다");
        expect(log.join(""), id).not.toContain("이미 실행 중");
      }
      record[id] = { code, log, calls: sideEffects(h.calls) };
    }
    expect(maskCliProtocol(record)).toMatchInlineSnapshot(`
      {
        "corrupt": {
          "calls": [
            "sigterm:4101",
            "spawn",
          ],
          "code": 0,
          "log": [
            "gw-out:[sponge] Gateway 종료 (pid 4101).
      ",
            "gw-err:[sponge] ⚠ 설정 파일을 읽지 못해 무시했습니다 (/c: JSON 문법 오류)
      ",
            "gw-out:[sponge] Gateway를 시작했습니다 (pid 200) · 세션 모드
        끄려면: sponge gateway stop
      ",
          ],
        },
        "foreign": {
          "calls": [],
          "code": 1,
          "log": [
            "gw-err:[sponge] 포트 3000에서 다른 Gateway(pid 4202)가 응답하고 있습니다 — 이 데이터 디렉토리의 Gateway가 아닙니다.
        그 Gateway를 끄거나(kill 4202) 다른 포트를 쓰세요(PORT=<번호>).
      ",
          ],
        },
        "joined": {
          "calls": [
            "spawn",
          ],
          "code": 0,
          "log": [
            "gw-out:[sponge] Gateway가 이미 실행 중입니다 (pid 200).
      ",
          ],
        },
        "off": {
          "calls": [
            "spawn",
          ],
          "code": 0,
          "log": [
            "gw-out:[sponge] Gateway를 시작했습니다 (pid 200) · 세션 모드
        끄려면: sponge gateway stop
      ",
          ],
        },
        "port-taken": {
          "calls": [],
          "code": 1,
          "log": [
            "gw-err:[sponge] 3000 포트를 Gateway가 아닌 다른 프로그램이 쓰고 있습니다.
        그 프로그램을 종료하거나 다른 포트를 쓰세요(PORT=<번호>). 확인: lsof -i :3000
      ",
          ],
        },
        "service": {
          "calls": [
            "sigterm:4101",
            "service-start",
          ],
          "code": 0,
          "log": [
            "gw-out:[sponge] Gateway 종료 (pid 4101).
      ",
            "gw-out:[sponge] Gateway 서비스를 시작했습니다 (pid 200) · 상시 모드
      ",
          ],
        },
        "session": {
          "calls": [
            "sigterm:4101",
            "spawn",
          ],
          "code": 0,
          "log": [
            "gw-out:[sponge] Gateway 종료 (pid 4101).
      ",
            "gw-out:[sponge] Gateway를 시작했습니다 (pid 200) · 세션 모드
        끄려면: sponge gateway stop
      ",
          ],
        },
        "spawn-error": {
          "calls": [
            "spawn",
          ],
          "code": 1,
          "log": [
            "gw-err:[sponge] Gateway를 띄우지 못했습니다: spawn node ENOENT
      ",
          ],
        },
        "stuck": {
          "calls": [
            "sigterm:4101",
          ],
          "code": 1,
          "log": [
            "gw-err:[sponge] Gateway(pid 4101)가 종료되지 않았습니다 — 다시 시작하지 않습니다.
      ",
          ],
        },
      }
    `);
  });
});

describe("T-1535 O2 — sponge chat", () => {
  async function run(row: Row) {
    const { h, gateway, log } = build(row);
    const code = await runChatFlow({
      gateway,
      // T-1849: the connection line goes to the CLI screen, not stderr — recorded as what the CLI was handed.
      runCli: async (notices) => {
        for (const notice of notices) log.push(`cli-notice:${notice.text}`);
        log.push("cli");
        return 7;
      },
      stderr: (text) => void log.push(`cmd-err:${text}`),
    });
    return { code, log, calls: sideEffects(h.calls) };
  }

  it.each(ROWS)("$id 갈래별 기대값", async (row) => {
    const { code, log } = await run(row);
    expect(log.join("")).not.toContain("Gateway 종료 (pid");
    if (row.branch === "failed") {
      expect(code).toBe(1);
      expect(count(log, "cli")).toBe(0);
      const notice = await failureNotice(row);
      expect(count(log, `cmd-err:${notice}`)).toBe(1);
      expect(count(log, `gw-err:${notice}`)).toBe(0);
      expect(log.join("")).not.toContain("연결됨");
    } else {
      expect(code).toBe(7);
      expect(count(log, "cli")).toBe(1);
      const line = row.branch === "attached" ? indexWith(log, "연결됨") : startLine(log);
      expect(line).toBeGreaterThanOrEqual(0);
      expect(log.indexOf("cli")).toBeGreaterThan(line);
    }
  });

  it("기록", async () => {
    const record: Record<string, unknown> = {};
    for (const row of ROWS) record[row.id] = await run(row);
    expect(maskCliProtocol(record)).toMatchInlineSnapshot(`
      {
        "F1": {
          "calls": [],
          "code": 1,
          "log": [
            "cmd-err:[sponge] 포트 3000에서 버전이 다른 Gateway가 응답하고 있습니다 (Gateway 프로토콜 2 · 이 CLI <번호>) — 붙지 않습니다.
        진행 중인 일이 있어 그대로 둡니다 — 실행 중인 작업 1건. 끝난 뒤 \`sponge gateway restart\`로 맞추세요.
      ",
          ],
        },
        "F2": {
          "calls": [],
          "code": 1,
          "log": [
            "cmd-err:[sponge] 포트 3000에서 다른 Gateway(pid 4202)가 응답하고 있습니다 — 이 데이터 디렉토리의 Gateway가 아닙니다.
        그 Gateway를 끄거나(kill 4202) 다른 포트를 쓰세요(PORT=<번호>).
      ",
          ],
        },
        "F3": {
          "calls": [],
          "code": 1,
          "log": [
            "cmd-err:[sponge] 3000 포트를 Gateway가 아닌 다른 프로그램이 쓰고 있습니다.
        그 프로그램을 종료하거나 다른 포트를 쓰세요(PORT=<번호>). 확인: lsof -i :3000
      ",
          ],
        },
        "F4": {
          "calls": [],
          "code": 1,
          "log": [
            "cmd-err:[sponge] Gateway(pid 4101)가 떠 있지만 응답하지 않습니다 — \`sponge gateway restart\`로 다시 시작하세요.
        로그: /home/u/.sponge/gateway.log
      ",
          ],
        },
        "F5": {
          "calls": [
            "spawn",
          ],
          "code": 1,
          "log": [
            "cmd-err:[sponge] Gateway 시작 중...
      ",
            "cmd-err:[sponge] Gateway를 띄우지 못했습니다: spawn node ENOENT
      ",
          ],
        },
        "N1": {
          "calls": [],
          "code": 7,
          "log": [
            "cmd-err:[sponge] ⚠ 설정 파일을 읽지 못해 무시했습니다 (/c: JSON 문법 오류)
      ",
            "cli-notice:[sponge] Gateway 연결됨 (세션 모드)",
            "cli",
            "cmd-err:[sponge] Gateway가 백그라운드에 남아 있습니다 (pid 4101) — 사유: 예약 1건 · 끄려면: sponge gateway stop
      ",
          ],
        },
        "N2": {
          "calls": [
            "sigterm:4101",
            "spawn",
          ],
          "code": 7,
          "log": [
            "cmd-err:[sponge] 버전이 다른 Gateway(pid 4101)에 진행 중인 일이 없어 지금 버전으로 다시 시작합니다.
      ",
            "cmd-err:[sponge] ⚠ 설정 파일을 읽지 못해 무시했습니다 (/c: JSON 문법 오류)
      ",
            "cli-notice:[sponge] Gateway 시작함 (세션 모드)",
            "cli",
            "cmd-err:[sponge] Gateway에 남은 상주 사유가 없습니다 — 붙어 있는 CLI가 없으면 곧 종료됩니다.
      ",
          ],
        },
        "N3": {
          "calls": [],
          "code": 1,
          "log": [
            "cmd-err:[sponge] ⚠ 설정 파일을 읽지 못해 무시했습니다 (/c: JSON 문법 오류)
      ",
            "cmd-err:[sponge] Gateway(pid 4101)가 떠 있지만 응답하지 않습니다 — \`sponge gateway restart\`로 다시 시작하세요.
        로그: /home/u/.sponge/gateway.log
      ",
          ],
        },
        "W1": {
          "calls": [],
          "code": 7,
          "log": [
            "cli-notice:[sponge] Gateway 연결됨 (세션 모드)",
            "cli",
            "cmd-err:[sponge] Gateway가 백그라운드에 남아 있습니다 (pid 4101) — 사유: 예약 1건 · 끄려면: sponge gateway stop
      ",
          ],
        },
        "W10": {
          "calls": [
            "sigterm:4101",
            "spawn",
          ],
          "code": 1,
          "log": [
            "cmd-err:[sponge] 버전이 다른 Gateway(pid 4101)에 진행 중인 일이 없어 지금 버전으로 다시 시작합니다.
      ",
            "cmd-err:[sponge] Gateway를 다시 시작했지만 여전히 버전이 다릅니다 (Gateway 프로토콜 2 · 이 CLI <번호>) — 서비스 정의가 다른 설치를 가리키면 \`sponge gateway install\`로 갱신하세요.
      ",
          ],
        },
        "W2": {
          "calls": [],
          "code": 7,
          "log": [
            "cli-notice:[sponge] Gateway 연결됨 (상시 모드)",
            "cli",
            "cmd-err:[sponge] Gateway가 백그라운드에 남아 있습니다 (pid 4101) — 사유: 예약 1건 · 끄려면: sponge gateway stop
      ",
          ],
        },
        "W3": {
          "calls": [
            "spawn",
          ],
          "code": 7,
          "log": [
            "cmd-err:[sponge] Gateway 시작 중...
      ",
            "cli-notice:[sponge] Gateway 연결됨 (세션 모드)",
            "cli",
            "cmd-err:[sponge] Gateway가 백그라운드에 남아 있습니다 (pid 200) — 사유: 예약 1건 · 끄려면: sponge gateway stop
      ",
          ],
        },
        "W4": {
          "calls": [
            "spawn",
          ],
          "code": 7,
          "log": [
            "cmd-err:[sponge] Gateway 시작 중...
      ",
            "cli-notice:[sponge] Gateway 시작함 (세션 모드)",
            "cli",
            "cmd-err:[sponge] Gateway가 백그라운드에 남아 있습니다 (pid 200) — 사유: 예약 1건 · 끄려면: sponge gateway stop
      ",
          ],
        },
        "W5": {
          "calls": [
            "service-start",
          ],
          "code": 7,
          "log": [
            "cli-notice:[sponge] Gateway 서비스를 시작했습니다 (상시 모드)",
            "cli",
            "cmd-err:[sponge] Gateway가 백그라운드에 남아 있습니다 (pid 200) — 사유: 예약 1건 · 끄려면: sponge gateway stop
      ",
          ],
        },
        "W6": {
          "calls": [
            "spawn",
          ],
          "code": 7,
          "log": [
            "cmd-err:[sponge] Gateway 시작 중...
      ",
            "cmd-err:[sponge] 부트 로그를 남기지 못했습니다 (EACCES) — Gateway는 정상적으로 시작됩니다.
      ",
            "cli-notice:[sponge] Gateway 시작함 (세션 모드)",
            "cli",
            "cmd-err:[sponge] Gateway가 백그라운드에 남아 있습니다 (pid 200) — 사유: 예약 1건 · 끄려면: sponge gateway stop
      ",
          ],
        },
        "W7": {
          "calls": [
            "sigterm:4101",
            "spawn",
          ],
          "code": 7,
          "log": [
            "cmd-err:[sponge] 버전이 다른 Gateway(pid 4101)에 진행 중인 일이 없어 지금 버전으로 다시 시작합니다.
      ",
            "cli-notice:[sponge] Gateway 시작함 (세션 모드)",
            "cli",
            "cmd-err:[sponge] Gateway에 남은 상주 사유가 없습니다 — 붙어 있는 CLI가 없으면 곧 종료됩니다.
      ",
          ],
        },
        "W8": {
          "calls": [
            "sigterm:4101",
            "spawn",
          ],
          "code": 7,
          "log": [
            "cmd-err:[sponge] 버전이 다른 Gateway(pid 4101)에 진행 중인 일이 없어 지금 버전으로 다시 시작합니다.
      ",
            "cli-notice:[sponge] Gateway 연결됨 (세션 모드)",
            "cli",
            "cmd-err:[sponge] Gateway에 남은 상주 사유가 없습니다 — 붙어 있는 CLI가 없으면 곧 종료됩니다.
      ",
          ],
        },
        "W9": {
          "calls": [
            "sigterm:4101",
            "spawn",
            "kill",
          ],
          "code": 1,
          "log": [
            "cmd-err:[sponge] 버전이 다른 Gateway(pid 4101)에 진행 중인 일이 없어 지금 버전으로 다시 시작합니다.
      ",
            "cmd-err:[sponge] Gateway 시작에 실패했습니다. 로그를 확인하세요: /home/u/.sponge/gateway.log
        부트 로그: /home/u/.sponge/gateway-boot.log
      ",
          ],
        },
      }
    `);
  });
});

function projectDeps(gateway: GatewayCommandDeps, log: string[]): ProjectNewDeps {
  return {
    gateway,
    submitViaGateway: async (params) => {
      log.push("rpc");
      return params.name;
    },
    stdout: (text) => void log.push(`cmd-out:${text}`),
    stderr: (text) => void log.push(`cmd-err:${text}`),
  };
}

describe("T-1535 O3 — sponge project new", () => {
  async function run(row: Row) {
    const { h, gateway, log } = build(row);
    const code = await runProjectNew(["new", "alpha"], projectDeps(gateway, log));
    return { code, log, calls: sideEffects(h.calls) };
  }

  it.each(ROWS)("$id 갈래별 기대값", async (row) => {
    const { code, log } = await run(row);
    const text = log.join("");
    expect(text).not.toContain("Gateway 종료 (pid");
    // T-1572: `project new` 도 설정 파손·부트 로그 없음 안내를 낸다.
    expect(log.filter((line) => line.startsWith("cmd-err:") && line.includes(NOTICE))).toHaveLength(row.world.corruptConfigNotice ? 1 : 0);
    expect(log.filter((line) => line.startsWith("cmd-err:") && line.includes("EACCES"))).toHaveLength(row.bootLogUnavailable ? 1 : 0);
    expect(log.filter((line) => line.startsWith("gw-"))).toEqual([]);
    if (row.branch === "failed") {
      expect(code).toBe(1);
      expect(count(log, "rpc")).toBe(0);
      const notice = await failureNotice(row);
      expect(count(log, `cmd-err:${notice}`)).toBe(1);
      expect(count(log, `gw-err:${notice}`)).toBe(0);
    } else {
      expect(code).toBe(0);
      expect(count(log, "rpc")).toBe(1);
      const started = startLine(log);
      if (row.branch === "attached") expect(started).toBe(-1);
      else {
        expect(started).toBeGreaterThanOrEqual(0);
        expect(log.indexOf("rpc")).toBeGreaterThan(started);
      }
    }
  });

  it("기록", async () => {
    const record: Record<string, unknown> = {};
    for (const row of ROWS) record[row.id] = await run(row);
    expect(maskCliProtocol(record)).toMatchInlineSnapshot(`
      {
        "F1": {
          "calls": [],
          "code": 1,
          "log": [
            "cmd-err:[sponge] 포트 3000에서 버전이 다른 Gateway가 응답하고 있습니다 (Gateway 프로토콜 2 · 이 CLI <번호>) — 붙지 않습니다.
        진행 중인 일이 있어 그대로 둡니다 — 실행 중인 작업 1건. 끝난 뒤 \`sponge gateway restart\`로 맞추세요.
      ",
          ],
        },
        "F2": {
          "calls": [],
          "code": 1,
          "log": [
            "cmd-err:[sponge] 포트 3000에서 다른 Gateway(pid 4202)가 응답하고 있습니다 — 이 데이터 디렉토리의 Gateway가 아닙니다.
        그 Gateway를 끄거나(kill 4202) 다른 포트를 쓰세요(PORT=<번호>).
      ",
          ],
        },
        "F3": {
          "calls": [],
          "code": 1,
          "log": [
            "cmd-err:[sponge] 3000 포트를 Gateway가 아닌 다른 프로그램이 쓰고 있습니다.
        그 프로그램을 종료하거나 다른 포트를 쓰세요(PORT=<번호>). 확인: lsof -i :3000
      ",
          ],
        },
        "F4": {
          "calls": [],
          "code": 1,
          "log": [
            "cmd-err:[sponge] Gateway(pid 4101)가 떠 있지만 응답하지 않습니다 — \`sponge gateway restart\`로 다시 시작하세요.
        로그: /home/u/.sponge/gateway.log
      ",
          ],
        },
        "F5": {
          "calls": [
            "spawn",
          ],
          "code": 1,
          "log": [
            "cmd-err:[sponge] Gateway를 띄우지 못했습니다: spawn node ENOENT
      ",
          ],
        },
        "N1": {
          "calls": [],
          "code": 0,
          "log": [
            "cmd-err:[sponge] ⚠ 설정 파일을 읽지 못해 무시했습니다 (/c: JSON 문법 오류)
      ",
            "rpc",
            "cmd-out:[sponge] 'alpha' 프로젝트를 만들었어요 (gateway RPC). \`sponge chat\`에서 /project use alpha 명령으로 들어가면 이어서 함께 채워요.
      ",
          ],
        },
        "N2": {
          "calls": [
            "sigterm:4101",
            "spawn",
          ],
          "code": 0,
          "log": [
            "cmd-err:[sponge] 버전이 다른 Gateway(pid 4101)에 진행 중인 일이 없어 지금 버전으로 다시 시작합니다.
      ",
            "cmd-err:[sponge] ⚠ 설정 파일을 읽지 못해 무시했습니다 (/c: JSON 문법 오류)
      ",
            "cmd-err:[sponge] Gateway 시작함 (세션 모드)
      ",
            "rpc",
            "cmd-out:[sponge] 'alpha' 프로젝트를 만들었어요 (gateway RPC). \`sponge chat\`에서 /project use alpha 명령으로 들어가면 이어서 함께 채워요.
      ",
          ],
        },
        "N3": {
          "calls": [],
          "code": 1,
          "log": [
            "cmd-err:[sponge] ⚠ 설정 파일을 읽지 못해 무시했습니다 (/c: JSON 문법 오류)
      ",
            "cmd-err:[sponge] Gateway(pid 4101)가 떠 있지만 응답하지 않습니다 — \`sponge gateway restart\`로 다시 시작하세요.
        로그: /home/u/.sponge/gateway.log
      ",
          ],
        },
        "W1": {
          "calls": [],
          "code": 0,
          "log": [
            "rpc",
            "cmd-out:[sponge] 'alpha' 프로젝트를 만들었어요 (gateway RPC). \`sponge chat\`에서 /project use alpha 명령으로 들어가면 이어서 함께 채워요.
      ",
          ],
        },
        "W10": {
          "calls": [
            "sigterm:4101",
            "spawn",
          ],
          "code": 1,
          "log": [
            "cmd-err:[sponge] 버전이 다른 Gateway(pid 4101)에 진행 중인 일이 없어 지금 버전으로 다시 시작합니다.
      ",
            "cmd-err:[sponge] Gateway를 다시 시작했지만 여전히 버전이 다릅니다 (Gateway 프로토콜 2 · 이 CLI <번호>) — 서비스 정의가 다른 설치를 가리키면 \`sponge gateway install\`로 갱신하세요.
      ",
          ],
        },
        "W2": {
          "calls": [],
          "code": 0,
          "log": [
            "rpc",
            "cmd-out:[sponge] 'alpha' 프로젝트를 만들었어요 (gateway RPC). \`sponge chat\`에서 /project use alpha 명령으로 들어가면 이어서 함께 채워요.
      ",
          ],
        },
        "W3": {
          "calls": [
            "spawn",
          ],
          "code": 0,
          "log": [
            "rpc",
            "cmd-out:[sponge] 'alpha' 프로젝트를 만들었어요 (gateway RPC). \`sponge chat\`에서 /project use alpha 명령으로 들어가면 이어서 함께 채워요.
      ",
          ],
        },
        "W4": {
          "calls": [
            "spawn",
          ],
          "code": 0,
          "log": [
            "cmd-err:[sponge] Gateway 시작함 (세션 모드)
      ",
            "rpc",
            "cmd-out:[sponge] 'alpha' 프로젝트를 만들었어요 (gateway RPC). \`sponge chat\`에서 /project use alpha 명령으로 들어가면 이어서 함께 채워요.
      ",
          ],
        },
        "W5": {
          "calls": [
            "service-start",
          ],
          "code": 0,
          "log": [
            "cmd-err:[sponge] Gateway 서비스를 시작했습니다 (상시 모드)
      ",
            "rpc",
            "cmd-out:[sponge] 'alpha' 프로젝트를 만들었어요 (gateway RPC). \`sponge chat\`에서 /project use alpha 명령으로 들어가면 이어서 함께 채워요.
      ",
          ],
        },
        "W6": {
          "calls": [
            "spawn",
          ],
          "code": 0,
          "log": [
            "cmd-err:[sponge] 부트 로그를 남기지 못했습니다 (EACCES) — Gateway는 정상적으로 시작됩니다.
      ",
            "cmd-err:[sponge] Gateway 시작함 (세션 모드)
      ",
            "rpc",
            "cmd-out:[sponge] 'alpha' 프로젝트를 만들었어요 (gateway RPC). \`sponge chat\`에서 /project use alpha 명령으로 들어가면 이어서 함께 채워요.
      ",
          ],
        },
        "W7": {
          "calls": [
            "sigterm:4101",
            "spawn",
          ],
          "code": 0,
          "log": [
            "cmd-err:[sponge] 버전이 다른 Gateway(pid 4101)에 진행 중인 일이 없어 지금 버전으로 다시 시작합니다.
      ",
            "cmd-err:[sponge] Gateway 시작함 (세션 모드)
      ",
            "rpc",
            "cmd-out:[sponge] 'alpha' 프로젝트를 만들었어요 (gateway RPC). \`sponge chat\`에서 /project use alpha 명령으로 들어가면 이어서 함께 채워요.
      ",
          ],
        },
        "W8": {
          "calls": [
            "sigterm:4101",
            "spawn",
          ],
          "code": 0,
          "log": [
            "cmd-err:[sponge] 버전이 다른 Gateway(pid 4101)에 진행 중인 일이 없어 지금 버전으로 다시 시작합니다.
      ",
            "rpc",
            "cmd-out:[sponge] 'alpha' 프로젝트를 만들었어요 (gateway RPC). \`sponge chat\`에서 /project use alpha 명령으로 들어가면 이어서 함께 채워요.
      ",
          ],
        },
        "W9": {
          "calls": [
            "sigterm:4101",
            "spawn",
            "kill",
          ],
          "code": 1,
          "log": [
            "cmd-err:[sponge] 버전이 다른 Gateway(pid 4101)에 진행 중인 일이 없어 지금 버전으로 다시 시작합니다.
      ",
            "cmd-err:[sponge] Gateway 시작에 실패했습니다. 로그를 확인하세요: /home/u/.sponge/gateway.log
        부트 로그: /home/u/.sponge/gateway-boot.log
      ",
          ],
        },
      }
    `);
  });
});

describe("T-1535 O4 — createProjectViaGateway 의 반환값", () => {
  it.each(ROWS.filter((row) => ["W1", "W4", "F1", "F3"].includes(row.id)))("$id", async (row) => {
    const { gateway, log } = build(row);
    const id = await createProjectViaGateway(projectDeps(gateway, log), { name: "alpha" });
    expect(id).toBe(row.branch === "failed" ? undefined : "alpha");
    expect(count(log, "rpc")).toBe(row.branch === "failed" ? 0 : 1);
  });
});
