import { describe, it, expect } from "vitest";
import * as view from "../../../../../../src/adapters/channels/cli/components/setup/run-mode-view.js";
import { setupText } from "../../../../../../src/adapters/channels/cli/components/setup/setup-text.js";
import type { RestartAnswer, RunMode, SetupEnvironment, SetupGatewayOutcome } from "../../../../../../src/core/setup/run-mode.js";

// 줄 구성 규칙은 문구를 인자로 받는다. 아래 케이스는 한국어 화면을 고정하므로 한국어 문구를 묶어 둔다.
const KO = setupText("ko");
const { padLabel } = view;
const runModeOptions = (environment: SetupEnvironment) => view.runModeOptions(environment, KO.runMode);
const restartQuestion = () => view.restartQuestion(KO.restart);
const reviewRunModeLines = (mode: RunMode, restart: RestartAnswer | undefined) =>
  view.reviewRunModeLines(mode, restart, KO);
const outcomeView = (o: SetupGatewayOutcome, home?: string) => view.outcomeView(o, KO, home);

const env = (over: Partial<SetupEnvironment> = {}): SetupEnvironment => ({
  installed: false,
  gatewayRunning: false,
  service: { available: true },
  ...over,
});

const outcome = (over: Partial<SetupGatewayOutcome>): SetupGatewayOutcome => ({
  mode: "session",
  gateway: { state: "off" },
  gatewayLogPath: "/home/u/.sponge/gateway.log",
  ...over,
});

const valueOf = (o: SetupGatewayOutcome, label: string) => outcomeView(o).lines.find((l) => l.label === label)?.value;

describe("실행 방식 선택지 (D3·D4)", () => {
  it("S-32 D3 선택지는 세션·상시 둘이고 가능한 환경에서는 둘 다 고를 수 있다", () => {
    const options = runModeOptions(env());
    expect(options.map((o) => o.mode)).toEqual(["session", "service"]);
    expect(options.every((o) => o.disabledReason === undefined)).toBe(true);
    expect(options[0]?.warning).toBeUndefined();
  });

  it.each([
    ["unsupported-platform", "이 플랫폼은 지원하지 않습니다 (macOS · Linux)"],
    ["systemd-unreachable", "systemd 사용자 세션에 연결할 수 없습니다"],
  ] as const)("S-32 D3 W6 등록 불가(%s)면 상시가 비활성이고 이유가 한 줄", (reason, text) => {
    const options = runModeOptions(env({ service: { available: false, reason } }));
    expect(options[1]?.disabledReason).toBe(text);
    expect(options[0]?.disabledReason).toBeUndefined();
  });

  it("S-32 D9-16 등록돼 있으면 닿지 않아도 상시(유지)를 고를 수 있다", () => {
    const options = runModeOptions(env({ installed: true, service: { available: false, reason: "systemd-unreachable" } }));
    expect(options[1]?.disabledReason).toBeUndefined();
  });

  it("S-32 D9-18 해제 경고는 서비스가 등록돼 있을 때만 세션 선택지에 붙는다", () => {
    expect(runModeOptions(env({ installed: true }))[0]?.warning).toMatch(/해제.*예약·Telegram이 멈춥니다/);
  });

  it("S-33 D4 재시작 질문 — 재시작이 첫 선택지, 안내는 실행 중·끊김 두 줄뿐(옛 정의 안내는 없어졌다)", () => {
    const plain = restartQuestion();
    expect(plain.options.map((o) => o.label)).toEqual(["재시작", "그대로 두기"]);
    expect(plain.lines).toEqual([KO.restart.running, KO.restart.mayInterrupt]);
    expect(plain.lines.join("\n")).not.toContain("이전 형식");
    expect(view.restartQuestion(setupText("en").restart).lines.join("\n")).not.toContain("older format");
  });

  it("S-34 D1 review — 실행 방식 줄은 항상, 재시작 줄은 질문을 받았을 때만", () => {
    expect(reviewRunModeLines("session", undefined)).toEqual([{ label: "실행 방식", value: "세션 모드" }]);
    const asked = reviewRunModeLines("service", "keep");
    expect(asked.map((l) => l.label)).toEqual(["실행 방식", "Gateway"]);
    expect(asked[0]?.value).toBe("상시 모드 (OS 서비스)");
  });
});

describe("결과 화면 (D5·D6)", () => {
  const verified = outcome({
    mode: "service",
    gateway: { state: "verified", pid: 4821 },
    daemonLogPath: "/home/u/.sponge/logs/daemon.log",
  });

  it("S-66 D5 (a) 응답 확인됨 — 끄는 명령이 나오고 대시보드 줄은 없다 (T-2091)", () => {
    expect(valueOf(verified, "Gateway")).toBe("실행 중 (pid 4821) · 응답 확인됨");
    expect(valueOf(verified, "끄려면")).toBe("sponge gateway stop   (등록 해제: sponge gateway uninstall)");
    expect(valueOf(verified, "대시보드")).toBeUndefined();
    expect(outcomeView(verified).failure).toBeUndefined();
    expect(outcomeView(verified).saved).toBe("✓ 설정이 저장되었습니다");
  });

  it("S-66 D5 (b) 그대로 둠 — 이전 설정으로 실행 중", () => {
    const kept = outcome({ gateway: { state: "kept", pid: 7 } });
    expect(valueOf(kept, "Gateway")).toBe(
      "실행 중 (pid 7) · 이전 설정으로 실행 중 — 반영하려면 sponge gateway restart",
    );
    expect(valueOf(kept, "끄려면")).toBe("sponge gateway stop");
    expect(valueOf(kept, "대시보드")).toBeUndefined();
  });

  it("S-66 D5 W10 (c) 세션·꺼짐 — 끄는 명령 줄이 없다", () => {
    const off = outcome({});
    expect(valueOf(off, "실행 방식")).toBe("세션 모드");
    expect(valueOf(off, "Gateway")).toBe("꺼져 있음 — sponge chat이 시작합니다");
    expect(valueOf(off, "끄려면")).toBeUndefined();
  });

  it.each([
    ["no-response", "시작하지 못했습니다", "sponge gateway restart"],
    ["install", "시작하지 못했습니다", "sponge gateway install"],
  ] as const)("S-66 D6 W4 (d) 실패 %s — 성공으로 읽히지 않는다", (kind, line, retry) => {
    const failed = outcome({ mode: "service", gateway: { state: "failed" }, failure: { kind, detail: "원인" } });
    const view = outcomeView(failed);
    expect(view.failure).toBe("✗ 실행 방식을 적용하지 못했습니다 — 원인");
    expect(valueOf(failed, "Gateway")).toBe(line);
    expect(valueOf(failed, "다시 시도")).toBe(retry);
    expect(JSON.stringify(view)).not.toContain("응답 확인됨");
  });

  it("S-66 D9-12 안 내려감·해제 실패의 Gateway 줄", () => {
    const stuck = outcome({ gateway: { state: "failed" }, failure: { kind: "stop", detail: "x", pid: 41 } });
    expect(valueOf(stuck, "Gateway")).toBe("종료되지 않았습니다 (pid 41)");
    expect(valueOf(stuck, "다시 시도")).toBe("sponge gateway restart");
    const uninstall = outcome({
      mode: "service",
      gateway: { state: "kept", pid: 9 },
      failure: { kind: "uninstall", detail: "x" },
    });
    expect(valueOf(uninstall, "Gateway")).toBe("실행 중 (pid 9)");
    expect(valueOf(uninstall, "다시 시도")).toBe("sponge gateway uninstall");
  });

  it("S-67 D5 끄는 명령 — 상시는 stop과 uninstall을 함께, 로그는 주어진 경로", () => {
    expect(valueOf(verified, "끄려면")).toBe("sponge gateway stop   (등록 해제: sponge gateway uninstall)");
    expect(valueOf(verified, "부트 로그")).toBe("/home/u/.sponge/logs/daemon.log");
    const custom = outcome({ gatewayLogPath: "/tmp/iso/gateway.log" });
    expect(valueOf(custom, "로그")).toBe("/tmp/iso/gateway.log");
    expect(outcomeView(verified, "/home/u").lines.find((l) => l.label === "로그")?.value).toBe("~/.sponge/gateway.log");
  });

  it("라벨은 화면 폭 기준으로 맞춘다 (한글 두 칸)", () => {
    expect(padLabel("로그", 8)).toBe("로그    ");
    expect(padLabel("Gateway", 8)).toBe("Gateway ");
  });
});
