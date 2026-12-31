import type { SandboxBackend } from "../../src/contracts/security/sandbox.js";
import fs from "node:fs";
import path from "node:path";
import { resolvePathBoundary, type ResolvedPathBoundary } from "../../src/app/security/sandbox-resolver.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../src/contracts/config/sandbox-config.js";
import type { InputTrust } from "../../src/contracts/projects/context.js";
import type { ProjectManifest } from "../../src/contracts/projects/manifest.js";
import type { PathGrant, PathTierDecision } from "../../src/contracts/security/path-tier.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import type { StructuredLogger } from "../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDirOutsideTmp } from "./temp-dir.js";
import { seedInstructionFiles } from "./project-seed.js";

/**
 * 공용 구역이 있는 데이터 폴더를 임시 폴더에 짓고, **실제 해석기**로 세션의 경계를 만든다(명세 PM-18·PM-19).
 * 파일 도구 관문과 셸 관문 테스트가 같은 픽스처·같은 행(`sharedZoneRows`)으로 판정을 본다 — 두 관문의
 * 결과가 행마다 같아야 한다는 것이 합격선이다(run `20261013_agent-harness-5-shared-zone` C-30).
 *
 * 프로젝트는 `daily`(세션의 기본 프로젝트)와 `news`(다른 프로젝트). 경로는 전부 realpath 철자다.
 * `shared/`와 `shared/news/`·`shared/skills/`는 있고, **`shared/daily/`는 없다** — 공유 폴더는 첫 쓰기 때 생긴다.
 */
export interface SharedZoneFixture {
  readonly tmp: string;
  readonly homeDir: string;
  readonly dataDir: string;
  /** `daily`의 집. */
  readonly projectDir: string;
  /** `news`의 집 — `daily` 세션에서 닿으면 안 된다. */
  readonly otherHome: string;
  /** 다른 프로젝트 집 안의 실재하는 파일. */
  readonly otherHomeFile: string;
  /** 공용 구역 `shared/`. */
  readonly sharedDir: string;
  /** `daily`의 공유 폴더 — 아직 없다. */
  readonly ownShared: string;
  /** `news`의 공유 폴더 — 있다. */
  readonly otherShared: string;
  /** `news`가 내놓은 실재하는 파일. */
  readonly otherSharedFile: string;
  readonly userSkillsDir: string;
  /** 사용자 스킬의 실재하는 지침 파일. */
  readonly userSkillMd: string;
  /** sponge 상태 폴더 안의 실재하는 파일. */
  readonly stateFile: string;
  readonly sessionKey: string;
  boundary(options?: {
    trust?: InputTrust;
    bypassOn?: boolean;
    /** 주지 않으면 `daily`. 레지스트리에 없는 이름도 줄 수 있다. */
    project?: string;
    sessionGrants?: readonly PathGrant[];
    /** `project.json`에 적힌 영구 승인. */
    permanentGrants?: readonly PathGrant[];
    /** 임시 구역 루트(명세 PM-23) — 주지 않으면 없다. */
    tempZoneRoots?: readonly string[];
    /** 쓰기를 늘 막는 개발 도구 캐시(T-2331) — 표지 파일 경로만 준다. 주지 않으면 없다. */
    developerCacheFile?: string;
    /** 구역 루트마다 쓰기를 늘 막는 코드 캐시 폴더 이름(T-2345) — 주지 않으면 없다. */
    tempCodeCacheNames?: readonly string[];
    /** 에이전트 셸의 `$TMPDIR` 폴더(T-2345) — 주지 않으면 없다. */
    agentTempDir?: string | null;
    /** 가이드 문서·번들 스킬 위치(명세 PM-21·PM-22) — 주지 않으면 없다. */
    guideDir?: string;
    bundledSkillsDir?: string;
    /** 셸 커널 백엔드(T-1162) — 주지 않으면 없다(좁힌 세션의 셸 네트워크는 닫힘). */
    shellBackend?: SandboxBackend;
    /** 승인한 경로를 다른 글자 크기로도 여는지(T-2347) — 주지 않으면 파일 시스템에 묻는다. */
    everyLetterCaseOpens?: (target: string) => boolean;
    logger?: StructuredLogger;
  }): ResolvedPathBoundary;
  cleanup(): void;
}

export function makeSharedZoneFixture(): SharedZoneFixture {
  const tmp = fs.realpathSync.native(makeTempDirOutsideTmp("sponge-shared-zone-"));
  const homeDir = path.join(tmp, "home", "u");
  const dataDir = path.join(homeDir, ".sponge");
  const layout = dataLayout(dataDir);
  const projectDir = layout.projectHome("daily");
  const otherHome = layout.projectHome("news");
  const otherHomeFile = path.join(otherHome, "memory.md");
  const ownShared = layout.projectShared("daily");
  const otherShared = layout.projectShared("news");
  const otherSharedFile = path.join(otherShared, "summary", "a.md");
  const userSkillMd = path.join(layout.userSkillsDir, "x", "SKILL.md");
  const stateFile = layout.projectState("daily").sessionStoreFile;
  for (const file of [otherHomeFile, otherSharedFile, userSkillMd, stateFile]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "x\n");
  }
  seedInstructionFiles(projectDir);

  const manifest = (name: string, grants: readonly PathGrant[]): ProjectManifest => ({
    name,
    createdAt: "2026-01-01",
    templateVersion: 1,
    agent: {} as ProjectManifest["agent"],
    ...(grants.length > 0
      ? { grants: grants.map((grant) => ({ ...grant, grantedAt: "2026-10-13T00:00:00.000Z", via: "test" })) }
      : {}),
  });

  return {
    tmp,
    homeDir,
    dataDir,
    projectDir,
    otherHome,
    otherHomeFile,
    sharedDir: layout.sharedDir,
    ownShared,
    otherShared,
    otherSharedFile,
    userSkillsDir: layout.userSkillsDir,
    userSkillMd,
    stateFile,
    sessionKey: "project:daily:cli",
    boundary: (options = {}) =>
      resolvePathBoundary({
        sessionKey: `project:${options.project ?? "daily"}:cli`,
        config: DEFAULT_SANDBOX_CONFIG,
        projects: {
          projectDir: (name) => layout.projectHome(name),
          loadManifest: (name) => ({ ok: true, value: manifest(name, options.permanentGrants ?? []) }),
        },
        homeDir,
        spongeDataDir: dataDir,
        trust: options.trust ?? "live-owner",
        gatewayPort: null,
        mcpPort: null,
        bypassOn: options.bypassOn ?? false,
        guideDir: options.guideDir ?? null,
        bundledSkillsDir: options.bundledSkillsDir ?? null,
        ...(options.sessionGrants ? { sessionGrants: options.sessionGrants } : {}),
        ...(options.tempZoneRoots ? { tempZoneRoots: options.tempZoneRoots } : {}),
        ...(options.developerCacheFile ? { developerCacheFile: options.developerCacheFile } : {}),
        ...(options.tempCodeCacheNames ? { tempCodeCacheNames: options.tempCodeCacheNames } : {}),
        ...(options.agentTempDir === undefined ? {} : { agentTempDir: options.agentTempDir }),
        ...(options.shellBackend ? { shellBackend: options.shellBackend } : {}),
        ...(options.everyLetterCaseOpens ? { everyLetterCaseOpens: options.everyLetterCaseOpens } : {}),
        ...(options.logger ? { logger: options.logger } : {}),
      }),
    cleanup: () => cleanupDir(tmp),
  };
}

export interface SharedZoneRow {
  /** 합격선의 케이스 번호 — 실패 메시지에 싣는다. */
  readonly label: string;
  readonly trust: InputTrust;
  readonly mode: "read" | "write";
  readonly path: string;
  readonly expected: PathTierDecision;
}

/**
 * 공용 구역의 판정 표 — (신뢰 × 경로 × 읽기/쓰기) → 등급·규칙. `daily` 세션 기준이다.
 * 파일 도구 관문과 셸 관문이 **이 표 하나**를 본다. 예약 실행(`deferred-owner`)은 공용 구역 판정에서 소유자와 같다 —
 * 예약 실행이 소유자와 다른 곳(개인층·지시 파일 carve-out, 셸 네트워크)은 이 표 밖에서 본다(PM-15·PM-25).
 */
export function sharedZoneRows(f: SharedZoneFixture): SharedZoneRow[] {
  const shared = (...parts: string[]): string => path.join(f.sharedDir, ...parts);
  const rows: SharedZoneRow[] = [];
  for (const trust of ["live-owner", "deferred-owner"] as const) {
    // C-15 (PM-18) — 공용 구역 읽기
    for (const target of [f.otherSharedFile, shared("daily", "a.md"), f.sharedDir]) {
      rows.push({ label: "C-15", trust, mode: "read", path: target, expected: { tier: "free", rule: "shared-read" } });
    }
    // C-09 (PM-19) — 자기 공유 폴더 쓰기. 폴더가 아직 없어도, 폴더 자신이어도.
    for (const target of [shared("daily", "out", "a.md"), f.ownShared]) {
      rows.push({ label: "C-09", trust, mode: "write", path: target, expected: { tier: "free", rule: "shared-own" } });
    }
    // C-11 (PM-19) — 공용 구역의 그 밖의 곳 쓰기. 사용자 스킬과 나머지는 사유가 갈린다(T-096).
    for (const target of [shared("news", "x"), shared("x.md"), f.sharedDir, shared("daily-2", "x"), shared("dailyx")]) {
      rows.push({ label: "C-11", trust, mode: "write", path: target, expected: { tier: "hard", rule: "write-shared-other" } });
    }
    rows.push({ label: "C-11", trust, mode: "write", path: shared("skills", "x"), expected: { tier: "hard", rule: "write-user-skills" } });
    // C-18 (PM-06·PM-10) — 공용 구역을 연 뒤에도 다른 프로젝트의 집과 sponge 상태는 닫혀 있다
    for (const target of [f.otherHomeFile, f.stateFile]) {
      rows.push({ label: "C-18", trust, mode: "read", path: target, expected: { tier: "hard", rule: "read-denied" } });
    }
  }
  // C-13 (PM-18) — 제3자 입력 세션은 공용 구역을 읽지 못한다. 자기 프로젝트의 공유 폴더도. 사유는 봉인이 아니라
  // "이 대화에서는" 이다(T-111) — 공용 구역은 소유자 세션에서는 열린다.
  for (const target of [f.otherSharedFile, shared("daily", "a.md"), shared("x.md")]) {
    rows.push({ label: "C-13", trust: "third-party", mode: "read", path: target, expected: { tier: "hard", rule: "third-party-shared" } });
  }
  // C-22 (PM-16·PM-19) — 제3자 입력 세션은 공용 구역 어디에도 쓰지 못한다. 자기 공유 폴더·사용자 스킬 폴더도 같은 사유다(T-111).
  for (const target of [shared("daily", "out", "a.md"), shared("x.md"), shared("skills", "x")]) {
    rows.push({ label: "C-22", trust: "third-party", mode: "write", path: target, expected: { tier: "hard", rule: "third-party-shared" } });
  }
  // C-81 (PM-06) — 데이터 폴더 자신의 읽기는 어느 세션에서도 거부다. 커널이 그 폴더의 `stat`을 여는 것(D12)은
  // 셸이 경로를 내려갈 때의 일이고, 에이전트가 그 폴더를 읽겠다고 하는 것의 판정은 바뀌지 않는다.
  for (const trust of ["live-owner", "deferred-owner", "third-party"] as const) {
    for (const target of [f.dataDir, `${f.dataDir}${path.sep}`]) {
      rows.push({ label: "C-81", trust, mode: "read", path: target, expected: { tier: "hard", rule: "read-denied" } });
    }
  }
  // C-14 (PM-06) — 사용자 스킬은 제3자 입력 세션에서도 읽힌다
  rows.push({ label: "C-14", trust: "third-party", mode: "read", path: f.userSkillMd, expected: { tier: "free", rule: "shared-read" } });
  return rows;
}
