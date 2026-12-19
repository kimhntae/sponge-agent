import { describe, it, expect } from "vitest";
import { definitionIsCurrent, readDefinitionSpec } from "../../../src/core/daemon/definition-freshness.js";
import { renderLaunchdPlist, renderSystemdUnit, type DaemonSpec } from "../../../src/core/daemon/service-definition.js";

const base: DaemonSpec = {
  label: "com.sponge.gateway",
  nodePath: "/usr/local/bin/node",
  loaderPath: "/opt/sponge/node_modules/tsx/dist/loader.mjs",
  entryPath: "/opt/sponge/src/entrypoints/gateway/index.ts",
  workingDir: "/Users/u/.sponge",
  env: { SPONGE_DATA_DIR: "/Users/u/.sponge", PORT: "3000", PATH: "/usr/local/bin:/usr/bin" },
  logPath: "/Users/u/.sponge/logs/daemon.log",
};

/** 렌더러의 이스케이프를 건드리는 spec 변형들. */
const variants: Array<[string, DaemonSpec]> = [
  ["기본", base],
  ["공백 든 경로", { ...base, nodePath: "/Users/u/My Apps/node", workingDir: "/Users/u/My Data/.sponge" }],
  ["XML 특수문자 경로", { ...base, entryPath: `/opt/a&b<c>"d'/gateway.ts`, logPath: "/tmp/a&b/daemon.log" }],
  ["한글 경로", { ...base, loaderPath: "/Users/u/문서/sponge/loader.mjs", workingDir: "/Users/u/문서/.sponge" }],
  ["env 값에 % $ \\", { ...base, env: { PATH: "/a%b:/c$d:/e\\f", PORT: "3000" }, nodePath: "/opt/$HOME/n%de" }],
  ["env 없음", { ...base, env: {} }],
  ["큰따옴표·지정자 모양", { ...base, entryPath: '/opt/"q"/%h/gateway.ts', logPath: "/tmp/%h/log" }],
];

describe("definitionIsCurrent — 왕복 (F1·F2)", () => {
  for (const [name, spec] of variants) {
    it(`F1 launchd: 지금 렌더러가 쓴 plist 는 최신이다 — ${name}`, () => {
      expect(definitionIsCurrent("launchd", renderLaunchdPlist(spec))).toBe(true);
    });
    it(`F2 systemd: 지금 렌더러가 쓴 unit 은 최신이다 — ${name}`, () => {
      expect(definitionIsCurrent("systemd", renderSystemdUnit(spec))).toBe(true);
    });
  }
});

describe("definitionIsCurrent — 셸 환경과 무관 (F3)", () => {
  it("F3 PATH·nodePath·SPONGE_DATA_DIR·label 만 다른 두 정의는 둘 다 최신이다", () => {
    const other: DaemonSpec = {
      ...base,
      label: "com.example.other",
      nodePath: "/Users/u/.nvm/versions/node/v22.1.0/bin/node",
      env: { SPONGE_DATA_DIR: "/data/elsewhere", PATH: "/opt/homebrew/bin:/bin" },
    };
    for (const spec of [base, other]) {
      expect(definitionIsCurrent("launchd", renderLaunchdPlist(spec))).toBe(true);
      expect(definitionIsCurrent("systemd", renderSystemdUnit(spec))).toBe(true);
    }
  });
});

describe("definitionIsCurrent — 옛 정의·낯선 파일 (F4~F8)", () => {
  it("F4 T-1265 이전 plist(ThrottleInterval 없음)는 최신이 아니다", () => {
    const old = renderLaunchdPlist(base).replace("  <key>ThrottleInterval</key>\n  <integer>60</integer>\n", "");
    expect(old).not.toContain("ThrottleInterval");
    expect(definitionIsCurrent("launchd", old)).toBe(false);
  });

  it("F5 T-1265 이전 unit(RestartPreventExitStatus 없음)은 최신이 아니다", () => {
    const old = renderSystemdUnit(base).replace("RestartPreventExitStatus=78\n", "");
    expect(old).not.toContain("RestartPreventExitStatus");
    expect(definitionIsCurrent("systemd", old)).toBe(false);
  });

  it("F6 낯선 텍스트는 던지지 않고 최신이 아니다", () => {
    const strange = [
      "",
      "<plist><dict><key>Label</key><string>x</string></dict></plist>",
      "[Service]\nExecStart=/usr/bin/node /gateway.js\n",
      "\u0000\u0001\uFFFD binary-ish \u0007",
    ];
    for (const text of strange) {
      expect(() => definitionIsCurrent("launchd", text)).not.toThrow();
      expect(definitionIsCurrent("launchd", text)).toBe(false);
      expect(definitionIsCurrent("systemd", text)).toBe(false);
    }
  });

  it("F7 백엔드가 엇갈리면 최신이 아니다", () => {
    expect(definitionIsCurrent("systemd", renderLaunchdPlist(base))).toBe(false);
    expect(definitionIsCurrent("launchd", renderSystemdUnit(base))).toBe(false);
  });

  it("F8 정책 값만 바꾸거나 서비스 마커를 지우면 최신이 아니다", () => {
    const plist = renderLaunchdPlist(base);
    const unit = renderSystemdUnit(base);
    expect(definitionIsCurrent("launchd", plist.replace("<integer>60</integer>", "<integer>10</integer>"))).toBe(false);
    expect(definitionIsCurrent("systemd", unit.replace("RestartPreventExitStatus=78", "RestartPreventExitStatus=1"))).toBe(false);
    expect(
      definitionIsCurrent("launchd", plist.replace("    <key>SPONGE_GATEWAY_SERVICE</key>\n    <string>1</string>\n", "")),
    ).toBe(false);
    expect(definitionIsCurrent("systemd", unit.replace('Environment="SPONGE_GATEWAY_SERVICE=1"\n', ""))).toBe(false);
  });
});

describe("readDefinitionSpec — 정의가 섬기는 폴더·포트를 되읽는다 (T-1890 C1)", () => {
  const spec: DaemonSpec = {
    ...base,
    workingDir: "/Users/u/sponge-itest-daemon",
    env: { SPONGE_DATA_DIR: "/Users/u/sponge-itest-daemon", PORT: "3917", PATH: "/usr/bin" },
  };
  it("C1 launchd·systemd 모두 workingDir·SPONGE_DATA_DIR·PORT 를 그대로 돌려준다", () => {
    const fromPlist = readDefinitionSpec("launchd", renderLaunchdPlist(spec));
    const fromUnit = readDefinitionSpec("systemd", renderSystemdUnit(spec));
    for (const read of [fromPlist, fromUnit]) {
      expect(read.workingDir).toBe("/Users/u/sponge-itest-daemon");
      expect(read.env).toMatchObject(spec.env);
    }
    expect(fromPlist.label).toBe("com.sponge.gateway");
  });
  it("C1 PORT·SPONGE_DATA_DIR 가 없는 정의는 env 에 그 키가 없다", () => {
    const bare: DaemonSpec = { ...base, env: { PATH: "/usr/bin" } };
    expect(Object.keys(readDefinitionSpec("launchd", renderLaunchdPlist(bare)).env)).not.toContain("PORT");
    expect(Object.keys(readDefinitionSpec("systemd", renderSystemdUnit(bare)).env)).not.toContain("SPONGE_DATA_DIR");
  });
});
