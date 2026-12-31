/**
 * 개인층 읽기 정책 (PM-25·PM-15) — 지금 말하는 소유자만 개인 기억을 읽는다. 크론은 memory.md·todo.md·일일 로그 모두 읽지 못한다.
 * 쓰기는 바뀌지 않는다(회귀는 personal-write*.test.ts 가 지킨다).
 */
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { ManagedNamesPolicy } from "../../../../src/app/security/policies/managed-names-policy.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { GlobToolPolicy } from "../../../../src/app/security/tool-capability-tables.js";
import { ElevatedExecPolicy } from "../../../../src/app/security/policies/elevated-exec-policy.js";
import { PersonalReadPolicy } from "../../../../src/app/security/policies/personal-layer-policies.js";
import { PathBoundaryPolicy } from "../../../../src/app/security/policies/path-boundary-policy.js";
import { DeleteGuardPolicy } from "../../../../src/app/security/policies/delete-guard-policy.js";
import { LayeredToolPolicyEngine } from "../../../../src/app/security/tool-policy-engine.js";
import { InjectionWritePolicy } from "../../../../src/app/security/injection-write-policy.js";
import { resolvePathBoundary, type SandboxProjectSource } from "../../../../src/app/security/sandbox-resolver.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../../../src/contracts/config/sandbox-config.js";
import type { PolicyContext } from "../../../../src/contracts/security/tool-policy.js";
import type { SessionTrust } from "../../../../src/contracts/projects/context.js";
import type { ProjectManifest } from "../../../../src/contracts/projects/manifest.js";
import { declarePathsFor } from "../../../../src/adapters/tools/path-declarations.js";
import { createFsTools } from "../../../../src/adapters/tools/fs/index.js";
import { makeTempDir, cleanupDir } from "../../../helpers/temp-dir.js";
import { testPathBoundary } from "../../../helpers/path-boundary.js";

const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const CRON: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };

const P = "/home/u/.sponge/projects/acme";

function ctx(overrides: Partial<PolicyContext>): PolicyContext {
  return {
    toolName: "read_file",
    channelId: "project:acme:cron:job",
    channelType: "cli",
    isOwner: true,
    sessionTrust: CRON,
    ...overrides,
  };
}

const read = (p: string) => ({ path: p, mode: "read" as const });
const policy = new PersonalReadPolicy();

describe("PM-25 PersonalReadPolicy — 개인 기억 읽기", () => {
  const ITEMS = [`${P}/memory.md`, `${P}/todo.md`, `${P}/memory/2026-10-17.md`];

  it("PM-25 TR-1 크론의 파일 도구 읽기는 세 항목 모두 거부된다", () => {
    for (const p of ITEMS) expect(policy.check(ctx({ paths: [read(p)] }))).toBe("deny");
  });

  it("PM-02 TR-2 거부는 묻지 않는 deny 이고 사유가 있다", () => {
    const engine = new LayeredToolPolicyEngine({
      globalLayer: new GlobToolPolicy([]),
      elevatedExecPolicy: new ElevatedExecPolicy(),
      injectionWritePolicy: new InjectionWritePolicy(),
      pathBoundaryPolicy: new PathBoundaryPolicy(),
      deleteGuardPolicy: new DeleteGuardPolicy(undefined, "/home/test"),
      managedNamesPolicy: new ManagedNamesPolicy(() => []),
    });
    const decision = engine.decide(ctx({ paths: [read(`${P}/memory.md`)] }));
    expect(decision.verdict).toBe("deny");
    if (decision.verdict === "deny") {
      expect(decision.reason.length).toBeGreaterThan(0);
      expect(decision.reason).toContain("scheduled runs");
    }
  });

  it("PM-25 TR-3 크론의 bash 는 개인층 파일이 들어간 읽기 명령을 거부한다", () => {
    for (const command of [`cat ${P}/memory.md`, `grep x ${P}/MEMORY.md`, `cat ${P}/todo.md`, `tail ${P}/memory/2026-10-17.md`]) {
      expect(policy.check(ctx({ toolName: "bash", command }))).toBe("deny");
    }
  });

  it("PM-25 TR-4 크론이 개인층이 아닌 파일을 읽는 것은 막지 않는다", () => {
    expect(policy.check(ctx({ paths: [read(`${P}/notes/a.md`)] }))).toBe("allow");
    expect(policy.check(ctx({ toolName: "bash", command: `cat ${P}/notes/a.md` }))).toBe("allow");
  });

  it("PM-15 TR-5 크론의 쓰기 접근과 변이 명령은 읽기 정책의 몫이 아니다 — 쓰기 정책의 거부 사유를 지킨다", () => {
    expect(policy.check(ctx({ paths: [{ path: `${P}/memory.md`, mode: "write", content: "x" }] }))).toBe("allow");
    expect(policy.check(ctx({ toolName: "bash", command: `echo x > ${P}/memory.md` }))).toBe("allow");
  });

  it("PM-25 TR-6 크론의 grep·glob 이 개인층 파일을 경로로 지정하면 거부된다", () => {
    const workingDir = P;
    const grep = declarePathsFor("grep", { pattern: "x", path: `${P}/memory.md` }, { workingDir }) ?? [];
    const glob = declarePathsFor("glob", { pattern: "*.md", path: P }, { workingDir }) ?? [];
    expect(policy.check(ctx({ toolName: "grep", paths: grep }))).toBe("deny");
    // glob 이 집 폴더를 루트로 받는 것은 개인층 경로가 아니라 정책은 통과시킨다 — 걷기 결과에서
    // 개인층을 빼는 일은 걷기 도구의 몫이다(아래 WB-18, walker-personal-boundary.test.ts).
    expect(policy.check(ctx({ toolName: "glob", paths: glob }))).toBe("allow");
  });

  it("PM-25 WB-18 정책이 집 폴더 glob 을 통과시켜도 실제 걷기 결과에는 개인층이 없다 (하드 링크는 커널이 막는 한계)", async () => {
    const home = path.join(fs.realpathSync(makeTempDir("sponge-wb18-")), "projects", "acme");
    try {
      fs.mkdirSync(path.join(home, "notes"), { recursive: true });
      fs.writeFileSync(path.join(home, "memory.md"), "SECRET", "utf-8");
      fs.writeFileSync(path.join(home, "notes", "plan.md"), "plan", "utf-8");
      const paths = declarePathsFor("glob", { pattern: "**/*.md", path: home }, { workingDir: home }) ?? [];
      expect(policy.check(ctx({ toolName: "glob", paths }))).toBe("allow");
      const registry = new CompositeToolRegistry(createFsTools({ workingDir: home, getBoundary: () => testPathBoundary(home), getTrust: () => CRON }));
      const out = (await registry.executeTool("glob", { pattern: "**/*.md", path: home }, new AbortController().signal)) as string;
      expect(out).not.toContain("memory.md");
      expect(out).toContain("plan.md");
    } finally {
      cleanupDir(path.dirname(path.dirname(home)));
    }
  });

  it("PM-02 TR-7 소유자 대화는 세 항목을 모두 읽는다", () => {
    for (const p of ITEMS) {
      expect(policy.check(ctx({ sessionTrust: OWNER, paths: [read(p)] }))).toBe("allow");
    }
    expect(policy.check(ctx({ sessionTrust: OWNER, toolName: "bash", command: `cat ${P}/memory.md` }))).toBe("allow");
  });

  it("PM-15 TR-8 제3자는 읽기뿐 아니라 쓰기 접근도 이 정책에서 거부된다 — 변경 전과 같다", () => {
    for (const p of ITEMS) {
      expect(policy.check(ctx({ sessionTrust: THIRD, paths: [read(p)] }))).toBe("deny");
    }
    expect(policy.check(ctx({ sessionTrust: THIRD, paths: [{ path: `${P}/todo.md`, mode: "write", content: "x" }] }))).toBe("deny");
  });

  it("PM-15 TR-9 좌표가 없으면 거부한다 (fail-closed)", () => {
    const { sessionTrust: _omit, ...withoutTrust } = ctx({ paths: [read(`${P}/memory.md`)] });
    expect(policy.check(withoutTrust)).toBe("deny");
  });
});

describe("PM-25 링크 경유 읽기 (D8)", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = makeTempDir("sponge-personal-read-");
  });
  afterEach(() => cleanupDir(tmp));

  function setup() {
    const data = path.join(tmp, "data");
    const projectDir = path.join(data, "projects", "alpha");
    fs.mkdirSync(path.join(projectDir, "notes"), { recursive: true });
    fs.writeFileSync(path.join(projectDir, "memory.md"), "SECRET", "utf-8");
    fs.writeFileSync(path.join(projectDir, "todo.md"), "TODO", "utf-8");
    const manifest = { name: "alpha" } as unknown as ProjectManifest;
    const projects: SandboxProjectSource = {
      projectDir: () => projectDir,
      loadManifest: () => ({ ok: true, value: manifest }),
    };
    const spec = resolvePathBoundary({
      config: DEFAULT_SANDBOX_CONFIG,
      homeDir: path.join(tmp, "home"),
      spongeDataDir: data,
      trust: "deferred-owner",
      gatewayPort: null,
      mcpPort: null,
      guideDir: null,
      bundledSkillsDir: null,
      bypassOn: false,
      sessionKey: "project:alpha:cron:job",
      projects,
    }).spec;
    return { projectDir, spec };
  }

  const decide = (spec: ReturnType<typeof setup>["spec"], projectDir: string, target: string, trust: SessionTrust) => {
    const engine = new LayeredToolPolicyEngine({
      globalLayer: new GlobToolPolicy([]),
      elevatedExecPolicy: new ElevatedExecPolicy(),
      pathBoundaryPolicy: new PathBoundaryPolicy(),
      injectionWritePolicy: new InjectionWritePolicy(),
      deleteGuardPolicy: new DeleteGuardPolicy(undefined, "/home/test"),
      managedNamesPolicy: new ManagedNamesPolicy(() => []),
    });
    const paths = declarePathsFor("read_file", { path: target }, { workingDir: projectDir }) ?? [];
    return engine.decide(ctx({ sessionTrust: trust, paths, sandbox: spec })).verdict;
  };

  it("PM-25 TR-11 memory.md 를 가리키는 심볼릭 링크를 크론이 읽으면 거부된다", () => {
    const { projectDir, spec } = setup();
    const link = path.join(projectDir, "notes", "m.md");
    fs.symlinkSync(path.join(projectDir, "memory.md"), link);
    expect(decide(spec, projectDir, link, CRON)).toBe("deny");
  });

  it("PM-25 TR-12 개인층이 아닌 파일을 가리키는 링크는 허용된다 (과차단하지 않는다)", () => {
    const { projectDir, spec } = setup();
    fs.writeFileSync(path.join(projectDir, "notes", "plain.md"), "PLAIN", "utf-8");
    const link = path.join(projectDir, "notes", "t.md");
    fs.symlinkSync(path.join(projectDir, "notes", "plain.md"), link);
    expect(decide(spec, projectDir, link, CRON)).toBe("allow");
  });
});
