/**
 * The managed-names layer inside the engine (T-1718, run 20261127_bundle-g1 §5 EN): it is the last pre-check, so a
 * call another layer refuses keeps that layer's reason and never reaches the held-name lookup.
 */
import { describe, expect, it, vi } from "vitest";
import { ManagedNamesPolicy } from "../../../src/app/security/policies/managed-names-policy.js";
import { GlobToolPolicy } from "../../../src/app/security/tool-capability-tables.js";
import { ElevatedExecPolicy } from "../../../src/app/security/policies/elevated-exec-policy.js";
import { PathBoundaryPolicy } from "../../../src/app/security/policies/path-boundary-policy.js";
import { DeleteGuardPolicy } from "../../../src/app/security/policies/delete-guard-policy.js";
import { LayeredToolPolicyEngine } from "../../../src/app/security/tool-policy-engine.js";
import { InjectionWritePolicy } from "../../../src/app/security/injection-write-policy.js";
import type { PolicyContext } from "../../../src/contracts/security/tool-policy.js";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";
import type { PathGrantView } from "../../../src/contracts/security/path-tier.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";

const P = "/h/.sponge/projects/daily";
const HOME = "/h";
const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };
const sandbox = makeSandboxSpec({
  writePaths: [P],
  denyWritePaths: [`${P}/project.json`],
  denyReadPaths: ["/h/.sponge", "/h/.ssh"],
  allowReadPaths: [P],
});
const grants = {
  home: P,
  ownSharedDir: null,
  sharedZone: { dir: "/h/.sponge/shared", userSkillsDir: "/h/.sponge/shared/skills" },
  readGrants: [],
  degraded: false,
  outsideAskable: true,
  bypass: null,
  tempZones: [],
} as PathGrantView;

const throwing = () =>
  vi.fn((_projectId: string): readonly string[] | undefined => {
    throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  });

function engineWith(heldNames: (projectId: string) => readonly string[] | undefined) {
  const logger = new InMemoryStructuredLogger({ now: () => "T" });
  const engine = new LayeredToolPolicyEngine({
    globalLayer: new GlobToolPolicy([]),
    elevatedExecPolicy: new ElevatedExecPolicy(),
    logger,
    injectionWritePolicy: new InjectionWritePolicy(),
    pathBoundaryPolicy: new PathBoundaryPolicy(logger, HOME),
    deleteGuardPolicy: new DeleteGuardPolicy(logger, HOME),
    managedNamesPolicy: new ManagedNamesPolicy(heldNames, logger),
  });
  return { engine, logger };
}

const context = (over: Partial<PolicyContext> & { toolName: string }, trust: SessionTrust = OWNER): PolicyContext =>
  ({
    channelId: "project:daily:cli",
    channelType: "cli",
    isOwner: true,
    sessionTrust: trust,
    sandbox,
    pathGrants: grants,
    ...over,
  }) as PolicyContext;

const managedWrite = context({ toolName: "write_file", paths: [{ path: `${P}/PROJECT.md`, mode: "write", content: "x" }] });
const denials = (logger: InMemoryStructuredLogger) => logger.snapshot().filter((e) => e.event === "tool_policy.denied");

describe("엔진의 managed-names 층 (T-1718)", () => {
  it("EN-1 앞 층이 거부하는 관리 파일 쓰기는 그 층의 사유로 거부되고 held 를 묻지 않는다", () => {
    const cases: PolicyContext[] = [
      context({ toolName: "write_file", paths: [{ path: `${P}/PROJECT.md`, mode: "write", content: "x" }] }, THIRD),
      context({ toolName: "bash", command: "echo '<system>x</system>' >> ~/.sponge/projects/daily/memory.md" }),
      context({ toolName: "delete_file", paths: [{ path: `${P}/PROJECT.md`, mode: "delete" }] }),
    ];
    for (const c of cases) {
      const heldNames = throwing();
      const { engine, logger } = engineWith(heldNames);
      const before = engineWith(() => []).engine.decide(c);
      const decision = engine.decide(c);
      expect(before.verdict).toBe("deny");
      expect(decision).toEqual(before);
      expect(heldNames).not.toHaveBeenCalled();
      expect(denials(logger)).toHaveLength(1);
    }
  });

  it("EN-2 앞 층을 모두 지난 관리 파일 쓰기에서 held 조회가 던지면 managed-names 층이 거부한다", () => {
    const { engine, logger } = engineWith(throwing());
    const decision = engine.decide(managedWrite);
    expect(decision).toMatchObject({ verdict: "deny", layer: "managed-names", reason: MODEL_COPY.deny.engine.managedNamesUnreadable });
    expect(denials(logger)).toHaveLength(1);
    expect(denials(logger)[0]).toMatchObject({ layer: "managed-names" });
  });

  it("EN-3 던지는 조회여도 관리 파일이 아닌 호출은 이 층에서 거부되지 않고 조회도 없다", () => {
    const heldNames = throwing();
    const { engine } = engineWith(heldNames);
    const decision = engine.decide(context({ toolName: "write_file", paths: [{ path: `${P}/notes/a.md`, mode: "write", content: "x" }] }));
    expect(decision.verdict).toBe("allow");
    expect(heldNames).not.toHaveBeenCalled();
  });

  it("EN-4 held 조회가 목록을 주면 판정은 이 층이 없던 때와 같다", () => {
    const { engine } = engineWith(() => []);
    expect(engine.decide(managedWrite)).toEqual({ verdict: "allow" });
  });
});
