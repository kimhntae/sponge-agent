/**
 * 해석기가 채우는 `carveOuts.personalWrite` — run 20261025_cron-check-bash-gate §5 CB-07 (D5).
 *
 * 예약 실행 뷰의 개인 기억 쓰기 목록은 realpath 철자이고 스펙의 쓰기 거부 목록과 문자열이 같으며,
 * 그 뷰로 판정하면 개인 기억 쓰기가 `write-personal` 이 된다. 데이터 폴더를 심볼릭 링크 경유로 줘도 같다(SR-4 모양).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { resolvePathBoundary } from "../../../src/app/security/sandbox-resolver.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../../src/contracts/config/sandbox-config.js";
import { decidePathTier } from "../../../src/core/security/path-tier.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../helpers/shared-zone-fixture.js";

describe("예약 실행 — 개인 기억 쓰기 carve-out 이름 (CB-07)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  const personal = (): string[] => [
    path.join(f.projectDir, "memory.md"),
    path.join(f.projectDir, "todo.md"),
    path.join(f.projectDir, "memory"),
  ];

  it("PM-15 CB-07 예약 실행 뷰의 personalWrite 는 개인층 3경로이고 스펙의 쓰기 거부 목록에 있다", () => {
    const cron = f.boundary({ trust: "deferred-owner" });
    expect(cron.grants.carveOuts?.personalWrite).toEqual(personal());
    for (const p of cron.grants.carveOuts?.personalWrite ?? []) expect(cron.spec.denyWritePaths, p).toContain(p);
    const decision = decidePathTier({ path: path.join(f.projectDir, "memory.md"), mode: "write" }, cron.spec, cron.grants);
    expect(decision).toEqual({ tier: "hard", rule: "write-personal" });
  });

  it("PM-15 CB-07 소유자 뷰의 personalWrite 는 비었고 개인 기억 쓰기는 집 안 free 그대로", () => {
    const owner = f.boundary({ trust: "live-owner" });
    expect(owner.grants.carveOuts?.personalWrite ?? []).toEqual([]);
    const decision = decidePathTier({ path: path.join(f.projectDir, "memory.md"), mode: "write" }, owner.spec, owner.grants);
    expect(decision.rule).not.toBe("write-personal");
  });

  it("PM-15 CB-07 데이터 폴더가 심볼릭 링크 아래여도 personalWrite 는 realpath 이고 판정은 write-personal", () => {
    const link = path.join(f.tmp, "link");
    fs.symlinkSync(f.tmp, link);
    const viaLink = (p: string): string => path.join(link, path.relative(f.tmp, p));
    const resolved = resolvePathBoundary({
      sessionKey: "project:daily:cron:job",
      config: DEFAULT_SANDBOX_CONFIG,
      projects: {
        projectDir: (name) => viaLink(path.join(path.dirname(f.projectDir), name)),
        loadManifest: () => ({ ok: false, reason: "missing" }) as never,
      },
      homeDir: viaLink(f.homeDir),
      spongeDataDir: viaLink(f.dataDir),
      trust: "deferred-owner",
      gatewayPort: null,
      mcpPort: null,
      bypassOn: false,
      guideDir: null,
      bundledSkillsDir: null,
    });
    const carve = resolved.grants.carveOuts!;
    expect(carve.personalWrite).toEqual(personal());
    for (const p of carve.personalWrite ?? []) expect(resolved.spec.denyWritePaths, p).toContain(p);
    for (const p of [path.join(f.projectDir, "memory.md"), path.join(f.projectDir, "memory", "2026-10-25.md")]) {
      expect(decidePathTier({ path: p, mode: "write" }, resolved.spec, resolved.grants), p).toEqual({
        tier: "hard",
        rule: "write-personal",
      });
    }
  });
});
