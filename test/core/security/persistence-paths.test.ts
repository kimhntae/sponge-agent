import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  HOME_PERSISTENCE_DIRS,
  HOME_PERSISTENCE_FILES,
  SYSTEM_PERSISTENCE_DIRS,
  buildPersistenceRoots,
  isPersistencePath,
} from "../../../src/core/security/persistence-paths.js";
import { decidePathTier } from "../../../src/core/security/path-tier.js";
import type { PathGrantView } from "../../../src/contracts/security/path-tier.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";

// OS-specific autostart locations are kept as separate case blocks so a list that only covers
// one OS fails visibly (T-1586).
const HOME = "/Users/someone";
const roots = buildPersistenceRoots(HOME);
const LINUX_HOME = "/home/u";
const linuxRoots = buildPersistenceRoots(LINUX_HOME);

describe("S2 core/security/persistence-paths — 지속성 경로 판정 (PM-14 결정 G)", () => {
  it("roots 는 홈 기준 파일·폴더를 절대 경로로, 시스템 폴더는 그대로 담는다", () => {
    expect(roots).toEqual([
      ...HOME_PERSISTENCE_FILES.map((f) => path.join(HOME, f)),
      ...HOME_PERSISTENCE_DIRS.map((d) => path.join(HOME, d)),
      ...SYSTEM_PERSISTENCE_DIRS,
    ]);
  });

  describe("macOS 홈", () => {
    it.each([
      `${HOME}/.zshrc`,
      `${HOME}/.config/fish/config.fish`,
      `${HOME}/Library/LaunchAgents/evil.plist`,
      "/private/var/at/tabs/someone",
      "/tmp/repo/.git/hooks/pre-commit",
      "/tmp/repo/.git/hooks",
      "/tmp/repo/.git/config",
      "/tmp/proj/.envrc",
    ])("PM-14 %s 는 지속성 경로다", (target) => {
      expect(isPersistencePath(target, roots)).toBe(true);
    });

    it.each([
      `${HOME}/.zshrc.bak`,
      `${HOME}/.config/other/x`,
      "/tmp/repo/.git/HEAD",
      "/tmp/repo/.git/config.d/x",
      "/tmp/proj/envrc",
      "/opt/homebrew/bin/tool",
    ])("PM-14 %s 는 지속성 경로가 아니다", (target) => {
      expect(isPersistencePath(target, roots)).toBe(false);
    });
  });

  describe("Linux 홈 — 로그인 자동 실행 (T-1586)", () => {
    it.each([
      `${LINUX_HOME}/.config/systemd/user/x.service`,
      `${LINUX_HOME}/.config/systemd/user.control/x.service`,
      `${LINUX_HOME}/.local/share/systemd/user/x.service`,
      `${LINUX_HOME}/.config/autostart/x.desktop`,
      `${LINUX_HOME}/.config/systemd/user`,
      `${LINUX_HOME}/.config/autostart`,
      `${LINUX_HOME}/.config/systemd/user/default.target.wants/x.service`,
      `${LINUX_HOME}/.bashrc`,
      `${LINUX_HOME}/projects/../.config/autostart/x.desktop`,
    ])("PM-14 %s 는 지속성 경로다", (target) => {
      expect(isPersistencePath(target, linuxRoots)).toBe(true);
    });

    it.each([
      `${LINUX_HOME}/.config/systemd/other/x`,
      `${LINUX_HOME}/.config/systemd/user.conf`,
      `${LINUX_HOME}/.config/autostartx/x.desktop`,
      `${LINUX_HOME}/.config/autostart.bak`,
      `${LINUX_HOME}/.local/share/systemd/other/x`,
      "/etc/systemd/user/x.service",
      "/run/user/1000/systemd/user/x.service",
    ])("PM-14 %s 는 지속성 경로가 아니다", (target) => {
      expect(isPersistencePath(target, linuxRoots)).toBe(false);
    });
  });

  it("상대 경로와 `..` 는 해석한 뒤 판정한다", () => {
    expect(isPersistencePath(`${HOME}/projects/../.bashrc`, roots)).toBe(true);
  });
});

describe("S2 bypass 판정 연결 — Linux 홈의 자동 실행 폴더 (PM-14 · T-1586)", () => {
  const PROJ = "/srv/proj";
  const spec = makeSandboxSpec({ writePaths: [PROJ] });
  const bypassView: PathGrantView = {
    home: PROJ,
    ownSharedDir: null,
    sharedZone: { dir: "/srv/data/shared", userSkillsDir: "/srv/data/shared/skills" },
    readGrants: [],
    degraded: false,
    outsideAskable: true,
    bypass: { persistenceRoots: linuxRoots },
    tempZones: [],
  };
  const write = (p: string) => decidePathTier({ path: p, mode: "write" }, spec, bypassView);

  it.each([
    `${LINUX_HOME}/.config/systemd/user/x.service`,
    `${LINUX_HOME}/.config/systemd/user.control/x.service`,
    `${LINUX_HOME}/.local/share/systemd/user/x.service`,
    `${LINUX_HOME}/.config/autostart/x.desktop`,
  ])("PM-14 bypass 에서도 %s 쓰기는 묻는다", (target) => {
    expect(write(target).tier).toBe("ask");
  });

  it.each([`${LINUX_HOME}/.config/systemd/other/x`, "/o/x"])("PM-14 bypass 에서 %s 쓰기는 묻지 않는다", (target) => {
    expect(write(target).tier).toBe("free");
  });
});
