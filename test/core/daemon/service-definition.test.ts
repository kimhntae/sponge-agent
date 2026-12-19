import { describe, it, expect } from "vitest";
import {
  CONFIG_ERROR_EXIT_CODE,
  DAEMON_ENV_ALLOWLIST,
  LAUNCHD_THROTTLE_INTERVAL_SECONDS,
  isServiceManagedEnv,
  launchdRespawnDelayMs,
  pickDaemonEnv,
  renderLaunchdPlist,
  renderSystemdUnit,
  type DaemonSpec,
} from "../../../src/core/daemon/service-definition.js";

const spec: DaemonSpec = {
  label: "com.sponge.gateway",
  nodePath: "/usr/local/bin/node",
  loaderPath: "/opt/sponge/node_modules/tsx/dist/loader.mjs",
  entryPath: "/opt/sponge/src/entrypoints/gateway/index.ts",
  workingDir: "/Users/u/.sponge",
  env: { SPONGE_DATA_DIR: "/Users/u/.sponge", PORT: "3000", PATH: "/usr/local/bin:/usr/bin" },
  logPath: "/Users/u/.sponge/logs/daemon.log",
};

const secretEnv = {
  ...spec.env,
  ANTHROPIC_API_KEY: "sk-secret",
  OPENAI_API_KEY: "openai-secret",
  SPONGE_GATEWAY_TOKEN: "tok-secret",
  SPONGE_WORKING_DIR: "/tmp/cwd",
};

/** `<key>K</key>` 바로 다음 값 태그(`<string>…</string>`·`<true/>`·`<false/>`)를 꺼낸다. */
function plistValue(plist: string, key: string): string | undefined {
  const match = new RegExp(`<key>${key}</key>\\s*(<string>[^<]*</string>|<true/>|<false/>)`).exec(plist);
  return match?.[1];
}

describe("renderLaunchdPlist", () => {
  it("Label이 들어간다", () => {
    expect(plistValue(renderLaunchdPlist(spec), "Label")).toBe("<string>com.sponge.gateway</string>");
  });

  it("ProgramArguments가 node → --import → 로더 → 진입점 순서다", () => {
    const plist = renderLaunchdPlist(spec);
    const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? "";
    const args = [...block.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]);
    expect(args).toEqual([
      "/usr/local/bin/node",
      "--import",
      "/opt/sponge/node_modules/tsx/dist/loader.mjs",
      "/opt/sponge/src/entrypoints/gateway/index.ts",
    ]);
  });

  it("비정상 종료만 재기동하고 로그인 시 시작하며 로그를 daemon.log로 보낸다", () => {
    const plist = renderLaunchdPlist(spec);
    expect(plistValue(plist, "RunAtLoad")).toBe("<true/>");
    expect(plistValue(plist, "SuccessfulExit")).toBe("<false/>");
    expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<dict>/);
    expect(plistValue(plist, "StandardOutPath")).toBe("<string>/Users/u/.sponge/logs/daemon.log</string>");
    expect(plistValue(plist, "StandardErrorPath")).toBe("<string>/Users/u/.sponge/logs/daemon.log</string>");
  });

  it("WorkingDirectory와 EnvironmentVariables가 들어간다", () => {
    const plist = renderLaunchdPlist(spec);
    expect(plistValue(plist, "WorkingDirectory")).toBe("<string>/Users/u/.sponge</string>");
    expect(plistValue(plist, "SPONGE_DATA_DIR")).toBe("<string>/Users/u/.sponge</string>");
    expect(plistValue(plist, "PORT")).toBe("<string>3000</string>");
    expect(plistValue(plist, "PATH")).toBe("<string>/usr/local/bin:/usr/bin</string>");
  });

  it("V-58 허용 env가 하나도 없어도 서비스 표지는 정확히 한 번 들어간다", () => {
    const plist = renderLaunchdPlist({ ...spec, env: {} });
    expect(plistValue(plist, "SPONGE_GATEWAY_SERVICE")).toBe("<string>1</string>");
    expect(plist.match(/SPONGE_GATEWAY_SERVICE/g)).toHaveLength(1);
    expect(plistValue(renderLaunchdPlist(spec), "SPONGE_GATEWAY_SERVICE")).toBe("<string>1</string>");
  });

  it.each(["0", "", "yes", "1"])("V-60 셸의 표지 값이 %j여도 정의의 값은 항상 1이다", (shellValue) => {
    const env = { ...spec.env, SPONGE_GATEWAY_SERVICE: shellValue };
    const plist = renderLaunchdPlist({ ...spec, env });
    expect(plistValue(plist, "SPONGE_GATEWAY_SERVICE")).toBe("<string>1</string>");
    expect(plist.match(/SPONGE_GATEWAY_SERVICE/g)).toHaveLength(1);
    const unit = renderSystemdUnit({ ...spec, env });
    expect(unit.match(/SPONGE_GATEWAY_SERVICE=[^"\n]*/g)).toEqual(["SPONGE_GATEWAY_SERVICE=1"]);
  });

  it("V-61 렌더된 env 키는 허용 목록 3개 + 표지뿐이고 비밀은 실리지 않는다", () => {
    const env = { ...secretEnv, GOOGLE_API_KEY: "g-secret", TELEGRAM_BOT_TOKEN: "tg-secret" };
    const plist = renderLaunchdPlist({ ...spec, env });
    const block = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(plist)?.[1] ?? "";
    expect([...block.matchAll(/<key>([^<]*)<\/key>/g)].map((m) => m[1])).toEqual([
      "SPONGE_DATA_DIR",
      "PORT",
      "PATH",
      "SPONGE_GATEWAY_SERVICE",
    ]);
    const unit = renderSystemdUnit({ ...spec, env });
    expect(unit.split("\n").filter((l) => l.startsWith("Environment=")).map((l) => /"([A-Z_]+)=/.exec(l)?.[1])).toEqual([
      "SPONGE_DATA_DIR",
      "PORT",
      "PATH",
      "SPONGE_GATEWAY_SERVICE",
    ]);
    for (const out of [plist, unit]) expect(out).not.toMatch(/api_key|token|secret|sk-/i);
  });

  it("허용 목록 밖 env(API 키·토큰·SPONGE_WORKING_DIR)는 정의에 나타나지 않는다", () => {
    const plist = renderLaunchdPlist({ ...spec, env: secretEnv });
    for (const leaked of ["sk-secret", "openai-secret", "tok-secret", "ANTHROPIC_API_KEY", "SPONGE_GATEWAY_TOKEN", "SPONGE_WORKING_DIR", "/tmp/cwd"]) {
      expect(plist).not.toContain(leaked);
    }
  });

  it("XML 특수문자를 이스케이프한다", () => {
    const plist = renderLaunchdPlist({ ...spec, workingDir: `/Users/a&b/<x>/"q"` });
    expect(plist).toContain("/Users/a&amp;b/&lt;x&gt;/&quot;q&quot;");
    expect(plist).not.toContain("a&b");
    expect(plist).not.toContain("<x>");
  });

  it("공백이 든 경로가 ProgramArguments에서 한 인자로 유지된다", () => {
    const plist = renderLaunchdPlist({ ...spec, entryPath: "/Users/my name/sponge/gateway/index.ts" });
    expect(plist).toContain("<string>/Users/my name/sponge/gateway/index.ts</string>");
  });

  it("같은 입력은 같은 출력이다 — env 키 순서와 무관", () => {
    const reordered = { PATH: spec.env["PATH"]!, PORT: "3000", SPONGE_DATA_DIR: "/Users/u/.sponge" };
    expect(renderLaunchdPlist({ ...spec, env: reordered })).toBe(renderLaunchdPlist(spec));
  });
});

describe("renderSystemdUnit", () => {
  it("필수 섹션과 재기동·시작 정책이 있다", () => {
    const unit = renderSystemdUnit(spec);
    for (const header of ["[Unit]", "[Service]", "[Install]"]) expect(unit).toContain(header);
    expect(unit).toContain("WantedBy=default.target");
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain("WorkingDirectory=/Users/u/.sponge");
  });

  it("항상 재기동하지 않는다", () => {
    const unit = renderSystemdUnit(spec);
    expect(unit).not.toContain("Restart=always");
    expect(unit).not.toContain("Restart=on-success");
  });

  it("stdout·stderr를 daemon.log로 append한다", () => {
    const unit = renderSystemdUnit(spec);
    expect(unit).toContain("StandardOutput=append:/Users/u/.sponge/logs/daemon.log");
    expect(unit).toContain("StandardError=append:/Users/u/.sponge/logs/daemon.log");
  });

  it("ExecStart의 각 인자가 인용되고 내부 따옴표·백슬래시·$·%가 이스케이프된다", () => {
    const unit = renderSystemdUnit({ ...spec, entryPath: `/Users/my name/a"b\\c$d%e/index.ts` });
    const execStart = unit.split("\n").find((line) => line.startsWith("ExecStart="));
    expect(execStart).toBe(
      `ExecStart="/usr/local/bin/node" "--import" "/opt/sponge/node_modules/tsx/dist/loader.mjs" "/Users/my name/a\\"b\\\\c$$d%%e/index.ts"`,
    );
  });

  it("Environment 줄이 인용되고 허용 키만 나온다", () => {
    const unit = renderSystemdUnit({ ...spec, env: secretEnv });
    expect(unit).toContain('Environment="SPONGE_DATA_DIR=/Users/u/.sponge"');
    expect(unit).toContain('Environment="PORT=3000"');
    expect(unit).toContain('Environment="PATH=/usr/local/bin:/usr/bin"');
    for (const leaked of ["sk-secret", "tok-secret", "ANTHROPIC_API_KEY", "SPONGE_WORKING_DIR"]) {
      expect(unit).not.toContain(leaked);
    }
  });

  it("같은 입력은 같은 출력이다", () => {
    expect(renderSystemdUnit(spec)).toBe(renderSystemdUnit({ ...spec }));
  });

  it("V-59 서비스 표지 Environment 줄이 정확히 한 번 들어간다", () => {
    const unit = renderSystemdUnit({ ...spec, env: {} });
    expect(unit.split("\n").filter((line) => line.includes("SPONGE_GATEWAY_SERVICE"))).toEqual([
      'Environment="SPONGE_GATEWAY_SERVICE=1"',
    ]);
  });
});

describe("isServiceManagedEnv — 서비스 표지 읽기", () => {
  it.each([
    ["1", true],
    [undefined, false],
    ["0", false],
    ["", false],
    ["true", false],
    ["yes", false],
  ] as const)("V-63 표지 값 %j → %s", (value, expected) => {
    expect(isServiceManagedEnv(value === undefined ? {} : { SPONGE_GATEWAY_SERVICE: value })).toBe(expected);
  });
});

describe("pickDaemonEnv — 서비스 정의에 넣을 env (T-118)", () => {
  it("E1 허용목록 셋만 남고 키·토큰은 빠진다", () => {
    const env = {
      SPONGE_DATA_DIR: "/d",
      PORT: "19000",
      PATH: "/usr/bin",
      ANTHROPIC_API_KEY: "sk-x",
      TELEGRAM_BOT_TOKEN: "t",
      SPONGE_WORKING_DIR: "/w",
    };
    expect(pickDaemonEnv(env)).toEqual({ SPONGE_DATA_DIR: "/d", PORT: "19000", PATH: "/usr/bin" });
  });

  it("E2·E3 빈 문자열과 undefined 는 키째 빠진다", () => {
    expect(pickDaemonEnv({ PORT: "", PATH: "/p" })).toEqual({ PATH: "/p" });
    expect(pickDaemonEnv({ SPONGE_DATA_DIR: undefined, PATH: "/p" })).toEqual({ PATH: "/p" });
  });

  it("E4 빈 입력이면 빈 객체", () => {
    expect(pickDaemonEnv({})).toEqual({});
  });

  it("E5 결과 키는 허용목록의 부분집합이고 원본은 바뀌지 않는다", () => {
    const env = Object.freeze({ PATH: "/p", HOME: "/h", PORT: "1" });
    const allowed: readonly string[] = DAEMON_ENV_ALLOWLIST;
    expect(Object.keys(pickDaemonEnv(env)).every((k) => allowed.includes(k))).toBe(true);
    expect(env).toEqual({ PATH: "/p", HOME: "/h", PORT: "1" });
  });
});

describe("설정 오류 기동 거부의 재기동 정책 (T-1265)", () => {
  it("S1·S2 설정 오류 종료 코드는 78(EX_CONFIG), launchd 재기동 간격은 60초", () => {
    expect(CONFIG_ERROR_EXIT_CODE).toBe(78);
    expect(LAUNCHD_THROTTLE_INTERVAL_SECONDS).toBe(60);
  });

  it("S3 plist 에 ThrottleInterval 이 한 번, 값은 상수 — 비정상 종료만 되살리는 KeepAlive 는 그대로", () => {
    const plist = renderLaunchdPlist(spec);
    expect(plist.match(/<key>ThrottleInterval<\/key>/g)).toHaveLength(1);
    expect(plist).toMatch(
      new RegExp(`<key>ThrottleInterval</key>\\s*<integer>${LAUNCHD_THROTTLE_INTERVAL_SECONDS}</integer>`),
    );
    expect(plistValue(plist, "SuccessfulExit")).toBe("<false/>");
    // 최상위 dict 의 key 와 값 원소 수가 맞아야 plist 가 깨지지 않는다.
    const top = /<plist version="1.0">\s*<dict>([\s\S]*)<\/dict>\s*<\/plist>/.exec(plist)?.[1] ?? "";
    const flat = top.replace(/<(dict|array)>[\s\S]*?<\/\1>/g, "<v/>");
    const keys = flat.match(/<key>/g)?.length ?? 0;
    const values = flat.match(/<(string|integer)>[^<]*<\/\1>|<true\/>|<false\/>|<v\/>/g)?.length ?? 0;
    expect(values).toBe(keys);
  });

  it("S4 unit 의 [Service] 에 RestartPreventExitStatus 가 한 번 — on-failure·5초 재기동은 그대로", () => {
    const unit = renderSystemdUnit(spec);
    const service = /\[Service\]\n([\s\S]*?)\n\[/.exec(unit)?.[1] ?? "";
    expect(service.split("\n").filter((l) => l.startsWith("RestartPreventExitStatus="))).toEqual([
      "RestartPreventExitStatus=78",
    ]);
    expect(unit.match(/RestartPreventExitStatus=/g)).toHaveLength(1);
    expect(service).toContain("Restart=on-failure");
    expect(service).toContain("RestartSec=5");
  });

  it("S5 unit 이 막는 종료 코드는 진입점이 쓰는 상수와 같은 값이다", () => {
    const line = renderSystemdUnit(spec).split("\n").find((l) => l.startsWith("RestartPreventExitStatus="));
    expect(line?.slice("RestartPreventExitStatus=".length)).toBe(String(CONFIG_ERROR_EXIT_CODE));
  });
});

describe("launchd 가 다음 기동을 늦추는 남은 시간 (T-1418)", () => {
  const now = 1_000_000_000;
  const intervalMs = LAUNCHD_THROTTLE_INTERVAL_SECONDS * 1000;

  it("T1418-D1 직전 기동을 모르면 0", () => {
    expect(launchdRespawnDelayMs(undefined, now)).toBe(0);
  });

  it("T1418-D2 35초 전에 떴으면 25초 남는다", () => {
    expect(launchdRespawnDelayMs(now - 35_000, now)).toBe(25_000);
  });

  it("T1418-D3 정확히 60초 전이면 0", () => {
    expect(launchdRespawnDelayMs(now - 60_000, now)).toBe(0);
  });

  it("T1418-D4 60초가 지났으면 음수 없이 0", () => {
    expect(launchdRespawnDelayMs(now - 61_000, now)).toBe(0);
    expect(launchdRespawnDelayMs(now - 3_600_000, now)).toBe(0);
  });

  it("T1418-D5 미래 시각(시계 어긋남)은 간격 전체로 자른다 — 그 이상은 없다", () => {
    expect(launchdRespawnDelayMs(now + 10_000, now)).toBe(intervalMs);
  });

  it("T1418-D6 0 이 되는 경계는 plist 의 ThrottleInterval 상수와 같다", () => {
    expect(launchdRespawnDelayMs(now - intervalMs + 1, now)).toBe(1);
    expect(launchdRespawnDelayMs(now - intervalMs, now)).toBe(0);
    expect(renderLaunchdPlist(spec)).toMatch(
      new RegExp(`<key>ThrottleInterval</key>\\s*<integer>${LAUNCHD_THROTTLE_INTERVAL_SECONDS}</integer>`),
    );
  });
});
