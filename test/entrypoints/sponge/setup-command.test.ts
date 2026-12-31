import fs from "node:fs";
import { describe, it, expect, vi } from "vitest";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { openStoredSecrets } from "../../../src/platform/secrets/open-stored-secrets.js";
import { FakeSecurity } from "../../helpers/fake-security.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import { runSetupCommand, setupBlockedBySecrets } from "../../../src/entrypoints/sponge/commands/setup.js";
import type { SetupGatewayOutcome, SetupGatewayPort } from "../../../src/core/setup/run-mode.js";
import { spongeText } from "../../../src/entrypoints/sponge/sponge-text.js";
import { IDLE_CLAIM_PAUSE } from "../../helpers/setup-gateway-port.js";
import { createSetupGatewayPort } from "../../../src/entrypoints/sponge/commands/setup-gateway.js";
import { GatewayPidFileUnreadableError } from "../../../src/platform/gateway/pid-file.js";
import { harness } from "./gateway-world.js";

const port: SetupGatewayPort = {
  probe: async () => ({ installed: false, gatewayRunning: false, service: { available: true } }),
  apply: async () => ({ mode: "session", gateway: { state: "off" }, gatewayLogPath: "/l" }),
  ...IDLE_CLAIM_PAUSE,
};

const run = async (wizard: () => Promise<{ outcome: SetupGatewayOutcome }>, blocked?: string) => {
  const err: string[] = [];
  const received: SetupGatewayPort[] = [];
  const code = await runSetupCommand({
    gateway: port,
    text: spongeText("ko").setup,
    gatewayText: spongeText("ko").gateway,
    blockedByConfig: async () => blocked,
    blockedBySecrets: () => undefined,
    runWizard: (options) => {
      received.push(options.gateway);
      return wizard();
    },
    stderr: (t) => err.push(t),
  });
  return { code, err, received };
};

describe("sponge setup 종료 코드 (D6)", () => {
  it.each([
    ["적용 성공", { mode: "service", gateway: { state: "verified", pid: 1 }, gatewayLogPath: "/l" }, 0],
    ["그대로 둠", { mode: "session", gateway: { state: "kept", pid: 1 }, gatewayLogPath: "/l" }, 0],
    ["세션·꺼짐", { mode: "session", gateway: { state: "off" }, gatewayLogPath: "/l" }, 0],
    [
      "적용 실패",
      { mode: "service", gateway: { state: "failed" }, failure: { kind: "no-response", detail: "x" }, gatewayLogPath: "/l" },
      1,
    ],
  ] as Array<[string, SetupGatewayOutcome, number]>)("S-77 W4 %s → %i", async (_name, outcome, expected) => {
    expect((await run(async () => ({ outcome }))).code).toBe(expected);
  });

  it("S-78 D8 위자드에 Gateway 통로를 넘긴다", async () => {
    const result = await run(async () => ({ outcome: await port.apply({ mode: "session" }) }));
    expect(result.received).toEqual([port]);
  });

  it("취소와 오류는 1이고 문구가 다르다", async () => {
    const aborted = await run(async () => Promise.reject(new Error("setup aborted")));
    expect(aborted).toMatchObject({ code: 1, err: ["[sponge] 설정이 취소되었습니다.\n"] });
    const failed = await run(async () => Promise.reject(new Error("TTY 없음")));
    expect(failed).toMatchObject({ code: 1, err: ["[sponge] 설정 오류: TTY 없음\n"] });
  });

  it("E5 보관 목록을 읽을 수 없으면 위자드를 시작하지 않고 이유와 파일 경로를 말하며 1로 끝난다 (T-2433)", async () => {
    const dir = makeTempDir("setup-broken-list-");
    try {
      const layout = dataLayout(dir);
      fs.mkdirSync(layout.stateDir, { recursive: true });
      for (const list of ["{ broken", JSON.stringify({ version: 99, secrets: [] })]) {
        fs.writeFileSync(layout.secretListFile, list);
        const security = new FakeSecurity();
        const stored = openStoredSecrets({ layout, runSecurity: security.run });
        const runWizard = vi.fn();
        const err: string[] = [];
        const code = await runSetupCommand({
          gateway: port,
          text: spongeText("ko").setup,
          gatewayText: spongeText("ko").gateway,
          blockedByConfig: async () => undefined,
          blockedBySecrets: () => setupBlockedBySecrets(stored, "ko"),
          runWizard,
          stderr: (t) => err.push(t),
        });
        expect(code).toBe(1);
        expect(runWizard).not.toHaveBeenCalled();
        expect(err.join("")).toContain(layout.secretListFile);
        expect(fs.readFileSync(layout.secretListFile, "utf-8")).toBe(list);
        expect(security.calls).toEqual([]);
      }
    } finally {
      cleanupDir(dir);
    }
  });

  it("깨진 설정이면 위자드를 시작하지 않고 안내와 함께 1로 끝난다", async () => {
    let started = false;
    const result = await run(async () => {
      started = true;
      return { outcome: await port.apply({ mode: "session" }) };
    }, "설정 파일이 깨져 있어 설치 위자드를 시작하지 않습니다 (/c/sponge.config.json: JSON 문법 오류)");
    expect(started).toBe(false);
    expect(result).toMatchObject({
      code: 1,
      err: ["[sponge] 설정 파일이 깨져 있어 설치 위자드를 시작하지 않습니다 (/c/sponge.config.json: JSON 문법 오류)\n"],
      received: [],
    });
  });
});

describe("T-1596 sponge setup 은 위자드가 끝난 뒤 기동 안내를 stderr 에 쓴다", () => {
  const done: SetupGatewayOutcome = { mode: "session", gateway: { state: "verified", pid: 1 }, gatewayLogPath: "/l" };

  it("T-1596 C1 안내를 순서대로 쓴다", async () => {
    const result = await run(async () => ({ outcome: { ...done, notices: ["a\n", "b\n"] } }));
    expect(result.code).toBe(0);
    expect(result.err.join("")).toBe("a\nb\n");
  });

  it("T-1596 C2 적용에 실패해도 안내를 한 번 쓴다", async () => {
    const outcome: SetupGatewayOutcome = {
      mode: "service",
      gateway: { state: "failed" },
      failure: { kind: "no-response", detail: "x" },
      gatewayLogPath: "/l",
      notices: ["a\n"],
    };
    const result = await run(async () => ({ outcome }));
    expect(result.code).toBe(1);
    expect(result.err.join("").split("a\n")).toHaveLength(2);
  });

  it.each<[string, SetupGatewayOutcome]>([
    ["없으면", done],
    ["비었으면", { ...done, notices: [] }],
  ])("T-1596 C3 안내가 %s stderr 가 비어 있다", async (_name, outcome) => {
    expect((await run(async () => ({ outcome }))).err).toEqual([]);
  });

  it("T-1596 C4 위자드가 끝나기 전에는 쓰지 않는다", async () => {
    const log: string[] = [];
    await runSetupCommand({
      gateway: port,
      text: spongeText("ko").setup,
      gatewayText: spongeText("ko").gateway,
      blockedByConfig: async () => undefined,
      blockedBySecrets: () => undefined,
      runWizard: async () => {
        await Promise.resolve();
        log.push("done");
        return { outcome: { ...done, notices: ["a\n"] } };
      },
      stderr: (text) => void log.push(text),
    });
    expect(log).toEqual(["done", "a\n"]);
  });
});

describe("T-1615 더 새 빌드가 쓴 설정", () => {
  it("T-1615 SC1 안내가 있으면 위자드를 열지 않고 한 줄 쓴 뒤 1 로 끝난다", async () => {
    let started = 0;
    const { code, err } = await run(async () => {
      started++;
      return { outcome: { mode: "session", gateway: { state: "off" }, gatewayLogPath: "/l" } };
    }, "더 새 sponge 가 쓴 설정");
    expect(code).toBe(1);
    expect(started).toBe(0);
    expect(err).toEqual(["[sponge] 더 새 sponge 가 쓴 설정\n"]);
  });
});

describe("T-1847 owner 확인 뒤 Gateway 를 다시 켠 알림도 위자드가 끝난 뒤 쓴다", () => {
  /** 포트에 알림 `p` 를 남겨 둔 채 위자드를 돌린다. */
  const runWithClaimNotice = async (wizard: () => Promise<{ outcome: SetupGatewayOutcome }>) => {
    const err: string[] = [];
    let pending = ["p\n"];
    const code = await runSetupCommand({
      gateway: {
        ...port,
        takeNotices: () => {
          const taken = pending;
          pending = [];
          return taken;
        },
      },
      text: spongeText("ko").setup,
      gatewayText: spongeText("ko").gateway,
      blockedByConfig: async () => undefined,
      blockedBySecrets: () => undefined,
      runWizard: wizard,
      stderr: (t) => err.push(t),
    });
    return { code, err };
  };
  const done: SetupGatewayOutcome = { mode: "session", gateway: { state: "verified", pid: 1 }, gatewayLogPath: "/l" };

  it("N1 T-1847 정상 완료면 다시 켠 알림을 적용 알림보다 먼저 한 번 쓴다", async () => {
    const result = await runWithClaimNotice(async () => ({ outcome: { ...done, notices: ["a\n"] } }));
    expect(result).toEqual({ code: 0, err: ["p\n", "a\n"] });
  });

  it("N2 T-1847 취소해도 다시 켠 알림을 한 번 쓰고 1 로 끝난다", async () => {
    const result = await runWithClaimNotice(async () => Promise.reject(new Error("setup aborted")));
    expect(result).toEqual({ code: 1, err: ["p\n", "[sponge] 설정이 취소되었습니다.\n"] });
  });

  it("N3 T-1847 오류여도 다시 켠 알림을 한 번 쓰고 1 로 끝난다", async () => {
    const result = await runWithClaimNotice(async () => Promise.reject(new Error("TTY 없음")));
    expect(result).toEqual({ code: 1, err: ["p\n", "[sponge] 설정 오류: TTY 없음\n"] });
  });

  it("N4 T-1847 위자드가 끝나기 전에는 다시 켠 알림도 쓰지 않는다", async () => {
    const log: string[] = [];
    await runSetupCommand({
      gateway: { ...port, takeNotices: () => ["p\n"] },
      text: spongeText("ko").setup,
      gatewayText: spongeText("ko").gateway,
      blockedByConfig: async () => undefined,
      blockedBySecrets: () => undefined,
      runWizard: async () => {
        log.push("done");
        return { outcome: done };
      },
      stderr: (text) => void log.push(text),
    });
    expect(log).toEqual(["done", "p\n"]);
  });
});

describe("T-1955 pid 파일을 읽을 수 없으면 sponge setup 도 '확인할 수 없음'을 말한다", () => {
  const PID_PATH = "/home/u/.sponge/run/gateway.pid";

  const runRefused = async (locale: "ko" | "en", notices: string[] = [], error?: Error) => {
    const thrown = error ?? new GatewayPidFileUnreadableError(PID_PATH, "EPERM");
    const h = harness(
      {},
      {
        readProcess: () => {
          throw thrown;
        },
      },
    );
    const err: string[] = [];
    const real = createSetupGatewayPort(h.deps);
    const code = await runSetupCommand({
      gateway: { ...real, takeNotices: () => notices.splice(0) },
      text: spongeText(locale).setup,
      gatewayText: spongeText(locale).gateway,
      blockedByConfig: async () => undefined,
      blockedBySecrets: () => undefined,
      runWizard: async ({ gateway }) => {
        await gateway.probe();
        throw new Error("probe 가 던지지 않았다");
      },
      stderr: (t) => err.push(t),
    });
    return { code, err: err.join("") };
  };

  const twoLines = (locale: "ko" | "en"): string => {
    const text = spongeText(locale).gateway.status;
    return `${text.unobservable(PID_PATH, "EPERM")}\n${text.unobservableHint}\n`;
  };

  it.each(["ko", "en"] as const)("W1 %s — status 와 같은 두 줄만, 종료 1", async (locale) => {
    expect(await runRefused(locale)).toEqual({ code: 1, err: twoLines(locale) });
  });

  it("W2 owner 확인 알림이 남아 있으면 먼저 쓴다", async () => {
    expect(await runRefused("ko", ["p\n"])).toEqual({ code: 1, err: `p\n${twoLines("ko")}` });
  });

  it("W3 이름 없는 EPERM 은 지금처럼 설정 오류로 쓴다", async () => {
    const bare = Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    expect(await runRefused("ko", [], bare)).toEqual({
      code: 1,
      err: "[sponge] 설정 오류: EPERM: operation not permitted\n",
    });
  });
});
