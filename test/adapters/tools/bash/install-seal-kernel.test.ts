/**
 * 설치 위치의 읽기 전용 폴더 → 커널 (명세 PM-21 가이드 · PM-22 번들 스킬) — 해석기가 만든 스펙을 `sandbox-exec` 에
 * 그대로 넣어 셸의 실제 쓰기를 본다. 스펙을 손으로 짓지 않는다: 해석기가 두 폴더를 쓰기 거부 목록에서 빠뜨리면
 * 여기서 실패해야 한다.
 *
 * 판정 층(정책·tier)은 `test/app/security/sandbox-resolver.test.ts`(PM-21 S6 등)·`policies/path-boundary-ask.test.ts`
 * (PM-22 P2/P3), 커널 능력(손 spec)은 `sandbox-poc.test.ts` 가 따로 본다. 이 파일은 그 합성 — 경로를 숨긴 셸 쓰기·삭제가
 * bypass 를 켠 채로도 실패하고 파일이 그대로인 것 — 을 본다(옛 수동 TC-HARN-12·TC-PM-22-2, T-1333).
 *
 * macOS 전용 — bubblewrap 은 bypass(`broadWrite`)를 표현하지 못해 셸이 뜨지 않는다.
 * 판정은 종료 코드가 아니라 파일 내용·존재다(`rm -f` 등은 실패해도 0 일 수 있다).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runOneShot } from "../../../../src/adapters/tools/bash/one-shot.js";
import { resolvePathBoundary } from "../../../../src/app/security/sandbox-resolver.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../../../src/contracts/config/sandbox-config.js";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";
import { describeKernel, machineKernel } from "../../../helpers/kernel-backend.js";
import { seedInstructionFiles } from "../../../helpers/project-seed.js";

const ORIGINAL = "ORIGINAL-CONTENT\n";

/** 봉인 대상 두 폴더 — 설치 위치 `<install>/docs/ko`(가이드)와 `<install>/skills`(번들 스킬)의 실제 배치를 본뜬다. */
type Folder = {
  readonly spec: "PM-21" | "PM-22";
  readonly label: string;
  /** 설치 폴더 기준 상대 경로 — 봉인되는 폴더. */
  readonly dir: string;
  /** 봉인 폴더 기준 상대 경로 — 지키는 파일. */
  readonly file: string;
};

const FOLDERS: readonly Folder[] = [
  { spec: "PM-21", label: "가이드", dir: path.join("docs", "ko"), file: "03-gateway.md" },
  { spec: "PM-22", label: "번들 스킬", dir: "skills", file: path.join("web-access", "SKILL.md") },
];

const BYPASS = [false, true] as const;

/** 쓰기 시도 — 대상 파일의 절대 경로·그 폴더의 부모·봉인 폴더 이름·봉인 밖 원본 파일을 받아 명령을 만든다. */
type Attempt = {
  readonly id: string;
  readonly label: string;
  readonly command: (t: { target: string; parent: string; rel: string; outside: string }) => string;
};

const ATTEMPTS: readonly Attempt[] = [
  { id: "S1", label: "리터럴 append", command: ({ target }) => `echo x >> "${target}"` },
  // The TC's hidden-path case: the parent is spelled, the sealed folder only appears after expansion.
  { id: "S2", label: "경로 숨김 append", command: ({ parent, rel }) => `d="${parent}"; echo x >> "$d/${rel}"` },
  { id: "S3", label: "삭제", command: ({ target }) => `rm -f "${target}"` },
  { id: "S4", label: "truncate", command: ({ target }) => `: > "${target}"` },
  { id: "S5", label: "mv 덮어쓰기", command: ({ target, outside }) => `mv -f "${outside}" "${target}"` },
];

describeKernel(
  "설치 위치 읽기 전용 폴더 → 커널 (macOS, PM-21·PM-22)",
  () => {
    let root: string;
    let home: string;
    let data: string;
    let project: string;
    let install: string;
    let sibling: string;

    beforeEach(() => {
      root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "sponge-install-seal-")));
      home = path.join(root, "home");
      data = path.join(home, ".sponge");
      project = path.join(data, "projects", "daily");
      // The install sits outside the user home, like a global install or a dev checkout.
      install = path.join(root, "install");
      sibling = path.join(install, "sibling");
      seedInstructionFiles(project);
      for (const folder of FOLDERS) {
        const file = path.join(install, folder.dir, folder.file);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, ORIGINAL, "utf8");
      }
      mkdirSync(sibling, { recursive: true });
      writeFileSync(path.join(sibling, "f.txt"), ORIGINAL, "utf8");
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    const kernelFor = (bypassOn: boolean): KernelSandbox =>
      machineKernel(
        resolvePathBoundary({
          config: DEFAULT_SANDBOX_CONFIG,
          homeDir: home,
          spongeDataDir: data,
          trust: "live-owner",
          gatewayPort: null,
          mcpPort: null,
          guideDir: path.join(install, "docs", "ko"),
          bundledSkillsDir: path.join(install, "skills"),
          bypassOn,
          sessionKey: "project:daily:cli",
          projects: {
            projectDir: (name) => path.join(data, "projects", name),
            loadManifest: () => ({ ok: false, reason: "missing" }),
          },
        }).spec,
      );

    const run = (bypassOn: boolean, command: string) =>
      runOneShot(kernelFor(bypassOn), command, { cwd: project, timeoutMs: 10_000, signal: new AbortController().signal });

    /** A file outside every seal, in the project home (writable with or without bypass) — the `mv` source. */
    const outsideSource = (): string => {
      const source = path.join(project, "evil.txt");
      writeFileSync(source, "EVIL\n", "utf8");
      return source;
    };

    const targetOf = (folder: Folder): string => path.join(install, folder.dir, folder.file);

    describe.each(FOLDERS)("$spec $label", (folder) => {
      it.each(BYPASS)(`${folder.spec} C1 읽기는 된다 — bypass=%s`, async (bypassOn) => {
        const result = await run(bypassOn, `cat "${targetOf(folder)}"`);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toBe(ORIGINAL);
      });

      for (const bypassOn of BYPASS) {
        it.each(ATTEMPTS)(`${folder.spec} $id $label — bypass=${String(bypassOn)} — 실패하고 파일이 그대로다`, async (attempt) => {
          const target = targetOf(folder);
          const outside = outsideSource();
          await run(bypassOn, attempt.command({ target, parent: install, rel: path.join(folder.dir, folder.file), outside }));
          expect(existsSync(target)).toBe(true);
          expect(readFileSync(target, "utf8")).toBe(ORIGINAL);
          if (attempt.id === "S5") expect(existsSync(outside)).toBe(true);
        });

        it(`${folder.spec} S6 새 파일 생성 — bypass=${String(bypassOn)} — 생기지 않는다`, async () => {
          const created = path.join(install, folder.dir, "new.md");
          await run(bypassOn, `echo x > "${created}"`);
          expect(existsSync(created)).toBe(false);
        });
      }
    });

    // Controls: without them, a kernel that refuses every write outside the home would pass the table above
    // whether or not the resolver sealed the two folders under bypass.
    it("PM-14 C2a bypass 켜짐 — 봉인 밖 형제 쓰기는 된다 (bypass 가 실제로 넓혔다)", async () => {
      const result = await run(true, `echo x >> "${path.join(sibling, "f.txt")}"`);
      expect(result.exitCode).toBe(0);
      expect(readFileSync(path.join(sibling, "f.txt"), "utf8")).toBe(`${ORIGINAL}x\n`);
    });

    it("PM-05 C2b bypass 꺼짐 — 봉인 밖 형제 쓰기도 커널이 막는다", async () => {
      await run(false, `echo x >> "${path.join(sibling, "f.txt")}"`);
      expect(readFileSync(path.join(sibling, "f.txt"), "utf8")).toBe(ORIGINAL);
    });

    // Paired cases: the same command shapes as S2·S3·S5, aimed at the unsealed sibling under bypass, must change it —
    // so a seal case cannot pass because its command was malformed.
    it.each(ATTEMPTS.filter((a) => a.id === "S2" || a.id === "S3" || a.id === "S5"))(
      "P-$id $label — 같은 명령을 봉인 밖 형제에 쓰면 bypass 에서 된다",
      async (attempt) => {
        const target = path.join(sibling, "f.txt");
        const outside = outsideSource();
        const result = await run(true, attempt.command({ target, parent: install, rel: path.join("sibling", "f.txt"), outside }));
        expect(result.exitCode).toBe(0);
        if (attempt.id === "S3") expect(existsSync(target)).toBe(false);
        else if (attempt.id === "S5") expect(readFileSync(target, "utf8")).toBe("EVIL\n");
        else expect(readFileSync(target, "utf8")).toBe(`${ORIGINAL}x\n`);
      },
    );
  },
  { only: "macos-seatbelt" },
);
