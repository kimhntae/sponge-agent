/**
 * Telegram 폴링 멈춤 경고 (T-1250) — `sponge gateway status` 출력에 채널당 ⚠ 한 줄.
 * 같은 포맷 함수를 `sponge chat` 접속 안내도 쓴다 (chat-run.test.ts PW-40·41).
 */
import { describe, expect, it } from "vitest";
import {
  formatChannelPollingWarnings,
  handleGatewayCommand,
  type GatewayStatusQuery,
} from "../../../src/entrypoints/sponge/commands/gateway.js";
import type { GatewayStatusPayload } from "../../../src/contracts/gateway/payloads.js";
import { spongeText } from "../../../src/entrypoints/sponge/sponge-text.js";
import { LOG, harness } from "./gateway-world.js";

const KO = spongeText("ko").gateway;
const EN = spongeText("en").gateway;
type Channels = NonNullable<GatewayStatusPayload["channels"]>;

const ch = (polling: Channels[string]["polling"]): Channels[string] => ({ polling, restarts: 1 });

const queryWith = (extra: Partial<GatewayStatusPayload>): GatewayStatusQuery => ({
  kind: "ok",
  status: { uptime: 5, activeSessions: 0, pid: 99, keepAlive: [{ kind: "cron", jobs: 1 }], ...extra },
});

describe("formatChannelPollingWarnings", () => {
  it("PW-20 failed 는 채널 이름을 담은 한 줄", () => {
    const lines = formatChannelPollingWarnings(KO, { telegram: ch("failed") }, LOG);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("telegram");
  });

  it("PW-21 restarting 도 한 줄이고 ⚠ 로 시작한다", () => {
    const lines = formatChannelPollingWarnings(KO, { telegram: ch("restarting") }, LOG);
    expect(lines).toHaveLength(1);
    for (const line of [...lines, ...formatChannelPollingWarnings(KO, { telegram: ch("failed") }, LOG)]) {
      expect(line.trimStart().startsWith("⚠")).toBe(true);
    }
  });

  it("PW-22 starting·running·stopped 는 줄이 없다", () => {
    for (const polling of ["starting", "running", "stopped"] as const) {
      expect(formatChannelPollingWarnings(KO, { telegram: ch(polling) }, LOG), polling).toEqual([]);
    }
  });

  it("PW-23 채널마다 한 줄, 입력 순서대로", () => {
    const lines = formatChannelPollingWarnings(KO, { a: ch("failed"), b: ch("running"), c: ch("restarting") }, LOG);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("a");
    expect(lines[1]).toContain("c");
  });

  it("PW-24 channels 가 없거나 비면 줄이 없고 던지지 않는다", () => {
    expect(formatChannelPollingWarnings(KO, undefined, LOG)).toEqual([]);
    expect(formatChannelPollingWarnings(KO, {}, LOG)).toEqual([]);
  });

  it("PW-25 ko·en 문구가 다르고 en 에는 한글이 없다", () => {
    const ko = formatChannelPollingWarnings(KO, { telegram: ch("failed") }, LOG);
    const en = formatChannelPollingWarnings(EN, { telegram: ch("failed") }, LOG);
    expect(ko).toHaveLength(1);
    expect(en).toHaveLength(1);
    expect(ko[0]).not.toBe(en[0]);
    expect(en[0]).not.toMatch(/[가-힣]/);
    expect(ko[0]).toMatch(/[가-힣]/);
  });

  it("PW-26 넘긴 로그 경로를 줄에 담는다", () => {
    for (const polling of ["failed", "restarting"] as const) {
      expect(formatChannelPollingWarnings(KO, { telegram: ch(polling) }, "/x/y.log")[0], polling).toContain("/x/y.log");
    }
  });
});

describe("sponge gateway status — 폴링 경고 (T-1250)", () => {
  const warningLines = (out: string[]): string[] => out.join("").split("\n").filter((line) => line.includes("telegram"));

  it("PW-30 failed 면 포맷 함수가 낸 줄이 그대로 한 줄 있다 — ko·en", async () => {
    const channels = { telegram: ch("failed") };
    const ko = harness({ pid: 99, query: queryWith({ channels }) });
    expect(await handleGatewayCommand(["status"], ko.deps)).toBe(0);
    expect(ko.out.join("")).toContain(formatChannelPollingWarnings(KO, channels, LOG)[0]!);
    expect(warningLines(ko.out)).toHaveLength(1);

    const en = harness({ pid: 99, query: queryWith({ channels }) }, { text: spongeText("en") });
    await handleGatewayCommand(["status"], en.deps);
    expect(en.out.join("")).toContain(formatChannelPollingWarnings(EN, channels, LOG)[0]!);
    expect(en.out.join("")).not.toMatch(/[가-힣]/);
  });

  it("PW-31 모두 running 이거나 channels 가 없으면 경고가 없고 출력이 같다", async () => {
    const baseline = harness({ pid: 99, query: queryWith({}) });
    await handleGatewayCommand(["status"], baseline.deps);
    const running = harness({ pid: 99, query: queryWith({ channels: { telegram: ch("running") } }) });
    await handleGatewayCommand(["status"], running.deps);
    expect(warningLines(running.out)).toEqual([]);
    expect(running.out.join("")).toBe(baseline.out.join(""));
  });

  it("PW-32 Gateway 가 꺼져 있거나 응답을 못 읽으면 경고가 없다", async () => {
    const off = harness({ pid: undefined, query: queryWith({ channels: { telegram: ch("failed") } }) });
    await handleGatewayCommand(["status"], off.deps);
    expect(warningLines(off.out)).toEqual([]);
    const unreachable = harness({ pid: 99, query: { kind: "unreachable" } });
    await handleGatewayCommand(["status"], unreachable.deps);
    expect(warningLines(unreachable.out)).toEqual([]);
  });

  it("PW-33 로그 쓰기 실패 경고와 함께여도 서로 가리지 않는다", async () => {
    const h = harness({ pid: 99, query: queryWith({ logWriteErrors: 3, channels: { telegram: ch("restarting") } }) });
    await handleGatewayCommand(["status"], h.deps);
    const warnings = h.out.join("").split("\n").filter((line) => line.trimStart().startsWith("⚠"));
    expect(warnings).toHaveLength(2);
  });
});
