/**
 * claudecode provider의 커널 경계 전달 검증.
 *
 * `claude`를 sandbox-exec으로 감싸지 않고 `--settings`로 조종한다 — Claude Code
 * 자체가 OS 커널 샌드박스를 탑재하고 있어 감싸면 중첩 샌드박스가 되기 때문이다.
 *
 * spawn 수명주기를 흉내내는 대신 인자 조립 함수를 직접 검증한다. 실제 `claude`
 * 호출로만 확인 가능한 것(홈 파일 차단·프롬프트 탈출 차단)은 수동 스모크
 * SM-1·SM-2가 담당한다.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";
import { buildSettingsArgs, claudeSandboxSkipReason } from "../../../../src/adapters/providers/claudecode/executor.js";
import { claudeSandboxSettings } from "../../../../src/adapters/providers/claudecode/sandbox-claude-settings.js";
import { makeTempDir, cleanupDir } from "../../../helpers/temp-dir.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";

/**
 * `buildSettingsArgs`가 내부에서 `normalizeSandboxSpec`(realpath 정규화)을 거친다.
 * 순수 문자열(`/code/alpha`처럼)은 이 테스트 머신에 실재하지 않아 호스트마다 결과가
 * 달라지므로(macOS automount·심링크 특성 — 직접 겪은 사례) 실제로 존재하는 임시
 * 디렉토리를 쓴다.
 */
let tmp: string;
let writeDir: string;
let denyDir: string;
/**
 * `buildSettingsArgs`는 2026-09-18부터 `KernelSandbox`를 받는다 — 이 provider는 다른
 * 런타임의 커널 샌드박스에 위임하는 경로라 가용성 게이트를 유지하기 때문이다(D6).
 */
let kernel: KernelSandbox;

beforeEach(() => {
  tmp = makeTempDir("sponge-sandbox-args-");
  writeDir = path.join(tmp, "code", "alpha");
  denyDir = path.join(tmp, "home", "u", ".ssh");
  kernel = {
    backend: "macos-seatbelt",
    spec: makeSandboxSpec({ writePaths: [writeDir], denyReadPaths: [denyDir] }),
  };
});

afterEach(() => cleanupDir(tmp));

/** `tmp` 밑 경로의 정규화된 기대값 — fs-tools.test.ts와 같은 관례. */
function rp(p: string): string {
  return path.join(fs.realpathSync.native(tmp), path.relative(tmp, p));
}

function settingsOf(args: string[]): Record<string, any> {
  const idx = args.indexOf("--settings");
  expect(idx).toBeGreaterThan(-1);
  return JSON.parse(args[idx + 1] as string);
}

describe("buildSettingsArgs", () => {
  // 커널을 넘겼는데 claude 쪽에서 걸 수 없으면 무격리로 돌지 않고 기동이 실패해야 한다.
  it("PM-04 K1 커널이 있으면 failIfUnavailable은 항상 true다", () => {
    expect(settingsOf(buildSettingsArgs(kernel)).sandbox.failIfUnavailable).toBe(true);
  });

  // cwd는 여기서 정하지 않는다 — `AttemptInput.workingDir`이 커널 유무와 무관하게 정한다
  // (project-fs-boundary D-A1). 예전에는 쓰기 목록 첫 항목을 cwd로 돌려줬다.
  it("샌드박스 인자만 만든다 — cwd를 돌려주지 않는다", () => {
    expect(Array.isArray(buildSettingsArgs(kernel))).toBe(true);
  });

  // 샌드박스를 모르는 조립 경로(테스트·CLI 단독)가 깨지지 않아야 한다.
  // 2026-10-13 — 예전에는 `[]` 였다. 언어 키는 커널과 무관하게 나가야 한다(단발 호출·Linux 에도 누수가 있다).
  // T-2236 — CLI 가 글 속 `@경로` 를 스스로 펼쳐 읽는다. 커널 값이 없는 호출(한 번 호출)에도 읽기 금지가 나가야 한다.
  it("PM-05 K2·C1 커널이 없으면 sandbox 없이 언어와 모든 읽기 금지만 든 --settings 를 넘긴다", () => {
    expect(settingsOf(buildSettingsArgs(undefined))).toEqual({ language: "", permissions: { deny: ["Read(//**)"] } });
  });

  // 2026-10-13 — 사용자의 Claude Code `language` 설정이 claude -p 로 새지 않게 빈 값으로 덮는다.
  it("PM-06 S1·C2 language 를 뺀 나머지는 샌드박스 설정에 모든 읽기 금지 하나를 끝에 더한 것과 같다", () => {
    const { language: _language, ...rest } = settingsOf(buildSettingsArgs(kernel));
    const expected = claudeSandboxSettings(
        makeSandboxSpec({ writePaths: [rp(writeDir)], denyReadPaths: [rp(denyDir)] }),
        true,
      );
    expect(rest).toEqual({
      ...expected,
      permissions: { deny: [...expected.permissions.deny, "Read(//**)"] },
    });
    expect(rest["permissions"].deny.filter((rule: string) => rule === "Read(//**)")).toHaveLength(1);
  });

  it("S2 최상위 키는 sandbox·permissions·language 셋뿐이다", () => {
    expect(Object.keys(settingsOf(buildSettingsArgs(kernel))).sort()).toEqual(["language", "permissions", "sandbox"]);
  });

  it("S3 --settings 는 한 번만 나간다 — 두 번 주면 보안 블록이 덮일 수 있다", () => {
    for (const args of [buildSettingsArgs(kernel), buildSettingsArgs(undefined)]) {
      expect(args.filter((a) => a === "--settings")).toHaveLength(1);
      expect(args).toHaveLength(4);
    }
  });

  it("L1 language 는 정확히 빈 문자열이다 — null·누락·언어 이름이 아니다", () => {
    expect(settingsOf(buildSettingsArgs(kernel)).language).toBe("");
    expect(settingsOf(buildSettingsArgs(undefined)).language).toBe("");
  });

  // 2026-10-13 — 설정 파일(user·project·local)을 하나도 읽지 않는다. 사용자 설정의 폴더 하나가 상시 모드의
  // 모든 run 을 멈췄고, 작업 폴더의 설정 파일에 적힌 훅은 sponge 정책 밖에서 실행됐다.
  it("N1 --setting-sources 의 값은 빈 문자열이고, 바로 뒤에 --settings 와 JSON 이 온다", () => {
    for (const args of [buildSettingsArgs(kernel), buildSettingsArgs(undefined)]) {
      const at = args.indexOf("--setting-sources");
      expect(at).toBeGreaterThan(-1);
      expect(args[at + 1]).toBe("");
      expect(args[at + 2]).toBe("--settings");
      expect(() => JSON.parse(args[at + 3] as string)).not.toThrow();
      expect(args.filter((a) => a === "--setting-sources")).toHaveLength(1);
    }
  });

  it("N2 설정 파일을 꺼도 --settings 의 샌드박스와 language 는 그대로 나간다", () => {
    const settings = settingsOf(buildSettingsArgs(kernel));
    expect(settings.sandbox.enabled).toBe(true);
    expect(settings.sandbox.failIfUnavailable).toBe(true);
    expect(settings.permissions.deny.length).toBeGreaterThan(0);
    expect(settings.language).toBe("");
  });

  // T-176 판정(스펙 4) — 중첩 denyWrite 를 빼고 socat 게이트를 둔 설정으로 2026-11-23 재측정한 다섯 항목(기동·읽기·쓰기·
  // 네트워크·탈출)이 macOS 와 같았다. 그래서 socat 이 있는 Linux 커널도 macOS 와 같은 설정을 받는다(옛 C-1 "커널 없음과 같다"를 대체).
  it("PM-04 C-1 socat 이 있는 linux-bwrap 커널은 같은 spec 의 macOS 커널과 같은 인자를 내고 failIfUnavailable 은 true", () => {
    const linux: KernelSandbox = {
      backend: "linux-bwrap",
      tools: { bwrap: "/usr/bin/bwrap", slirp4netns: "/usr/bin/slirp4netns", socat: "/usr/bin/socat" },
      launchFilesDir: "/unused",
      spec: kernel.spec,
    };
    expect(buildSettingsArgs(linux)).toEqual(buildSettingsArgs(kernel));
    expect(settingsOf(buildSettingsArgs(linux)).sandbox.failIfUnavailable).toBe(true);
  });
});

// T-176 F-2 — Claude Code 의 Linux 샌드박스는 socat 이 없으면 기동 자체를 거부한다. 그래서 socat 없는 Linux 커널은 설정을 싣지 않는다.
describe("claudeSandboxSkipReason · socat 게이트", () => {
  const linuxTools = { bwrap: "/usr/bin/bwrap", slirp4netns: "/usr/bin/slirp4netns" };

  it("G-1 커널 없음 · macOS 커널은 사유가 없다", () => {
    expect(claudeSandboxSkipReason(undefined)).toBeUndefined();
    expect(claudeSandboxSkipReason(kernel)).toBeUndefined();
  });

  it("G-2 socat 없는 Linux 커널은 socat 을 말하는 사유를 낸다", () => {
    expect(claudeSandboxSkipReason({ backend: "linux-bwrap", tools: linuxTools, launchFilesDir: "/unused", spec: kernel.spec })).toContain("socat");
  });

  it("G-3 socat 있는 Linux 커널은 사유가 없다", () => {
    expect(claudeSandboxSkipReason({ backend: "linux-bwrap", tools: { ...linuxTools, socat: "/usr/bin/socat" }, launchFilesDir: "/unused", spec: kernel.spec })).toBeUndefined();
  });

  it("G-4 socat 없는 Linux 커널의 인자는 커널 없음과 같다 — sandbox 키가 없다", () => {
    const args = buildSettingsArgs({ backend: "linux-bwrap", tools: linuxTools, launchFilesDir: "/unused", spec: kernel.spec });
    expect(args).toEqual(buildSettingsArgs(undefined));
    expect(settingsOf(args)).not.toHaveProperty("sandbox");
    expect(settingsOf(args)["permissions"].deny).toContain("Read(//**)");
  });

  it("G-5 macOS 커널의 인자는 sandbox 를 싣는다 (K1·S1 과 같은 경로)", () => {
    expect(settingsOf(buildSettingsArgs(kernel)).sandbox.enabled).toBe(true);
  });
});
