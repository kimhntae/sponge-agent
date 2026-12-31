import fs from "node:fs";
import path from "node:path";
import { resolvePathBoundary, type ResolvedPathBoundary } from "../../src/app/security/sandbox-resolver.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../src/contracts/config/sandbox-config.js";
import type { InputTrust } from "../../src/contracts/projects/context.js";
import type { ProjectManifest } from "../../src/contracts/projects/manifest.js";
import { cleanupDir, makeTempDir } from "./temp-dir.js";

/**
 * 가이드 폴더가 있는 설치를 임시 폴더에 짓고, **실제 해석기**로 세션의 경계를 만든다(명세 PM-21).
 * 정책 엔진·셸 게이트 테스트가 손으로 적은 스펙이 아니라 해석기가 낸 스펙으로 판정을 본다.
 *
 * 경로는 전부 realpath 철자다. 심링크 경유 철자는 `linkRoot`로 따로 준다.
 */
export interface GuideBoundaryFixture {
  /** 임시 루트(realpath). */
  readonly tmp: string;
  readonly homeDir: string;
  /** 프로젝트 집. */
  readonly projectDir: string;
  /** 설치 위치. */
  readonly installRoot: string;
  /** 가이드 폴더 `G`. */
  readonly guideDir: string;
  /** `G` 안의 실재하는 문서. */
  readonly doc: string;
  /** 설치 위치를 가리키는 심링크 — `G`의 다른 철자를 만들 때 쓴다. */
  readonly linkRoot: string;
  /** 가이드가 아닌 밖 파일. */
  readonly outsideFile: string;
  /** 번들 스킬 폴더 `<install>/skills`(명세 PM-22). 경계에는 `boundary({ bundledSkillsDir })`로 줄 때만 실린다. */
  readonly bundledSkillsDir: string;
  /** 번들 스킬의 지침 파일. */
  readonly skillMd: string;
  /** 번들 스킬에 딸린 파일. */
  readonly skillScript: string;
  /** 번들 스킬 폴더의 형제 — 설치 위치의 다른 파일. */
  readonly installSibling: string;
  readonly sessionKey: string;
  boundary(options?: {
    trust?: InputTrust;
    bypassOn?: boolean;
    guideDir?: string | null;
    /** 주지 않으면 `null` — 가이드만 보는 기존 테스트의 스펙이 그대로다. */
    bundledSkillsDir?: string | null;
  }): ResolvedPathBoundary;
  cleanup(): void;
}

export function makeGuideBoundaryFixture(): GuideBoundaryFixture {
  const tmp = fs.realpathSync.native(makeTempDir("sponge-guide-boundary-"));
  const homeDir = path.join(tmp, "home", "u");
  const dataDir = path.join(homeDir, ".sponge");
  const projectDir = path.join(dataDir, "projects", "daily");
  const installRoot = path.join(tmp, "install");
  const guideDir = path.join(installRoot, "docs");
  const doc = path.join(guideDir, "03-gateway.md");
  const linkRoot = path.join(tmp, "install-link");
  const outsideFile = path.join(tmp, "outside", "x.md");
  const bundledSkillsDir = path.join(installRoot, "skills");
  const skillMd = path.join(bundledSkillsDir, "web-access", "SKILL.md");
  const skillScript = path.join(bundledSkillsDir, "web-access", "scripts", "fetch.sh");
  const installSibling = path.join(installRoot, "package.json");
  for (const dir of [projectDir, guideDir, path.dirname(outsideFile), path.dirname(skillScript)]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(skillMd, "---\nname: web-access\ndescription: 웹 조회\n---\n번들 스킬 지침 본문\n");
  fs.writeFileSync(skillScript, "echo fetch\n");
  fs.writeFileSync(installSibling, "{}\n");
  fs.writeFileSync(path.join(guideDir, "01-installation.md"), "# 설치\n");
  fs.writeFileSync(doc, "# 게이트웨이\n");
  fs.writeFileSync(outsideFile, "밖\n");
  fs.symlinkSync(installRoot, linkRoot);

  const manifest: ProjectManifest = {
    name: "daily",
    createdAt: "2026-01-01",
    templateVersion: 1,
    agent: {} as ProjectManifest["agent"],
  };

  return {
    tmp,
    homeDir,
    projectDir,
    installRoot,
    guideDir,
    doc,
    linkRoot,
    outsideFile,
    bundledSkillsDir,
    skillMd,
    skillScript,
    installSibling,
    sessionKey: "project:daily:cli",
    boundary: (options = {}) =>
      resolvePathBoundary({
        sessionKey: "project:daily:cli",
        config: DEFAULT_SANDBOX_CONFIG,
        projects: {
          projectDir: (name) => path.join(dataDir, "projects", name),
          loadManifest: () => ({ ok: true, value: manifest }),
        },
        homeDir,
        spongeDataDir: dataDir,
        trust: options.trust ?? "live-owner",
        gatewayPort: null,
        mcpPort: null,
        bypassOn: options.bypassOn ?? false,
        guideDir: options.guideDir === undefined ? guideDir : options.guideDir,
        bundledSkillsDir: options.bundledSkillsDir ?? null,
      }),
    cleanup: () => cleanupDir(tmp),
  };
}
