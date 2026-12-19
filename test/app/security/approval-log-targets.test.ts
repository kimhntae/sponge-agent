/**
 * T-070 — the approval and path-boundary logs name the paths they were about (home-collapsed).
 * run 20261017_approval-log-paths §5 G1~G6 · P1~P5. Decisions stay as they were: only log fields change.
 */
import { describe, it, expect, vi } from "vitest";
import { PathGrantStore, createSessionApproval } from "../../../src/app/security/path-grant-store.js";
import { PathBoundaryPolicy } from "../../../src/app/security/policies/path-boundary-policy.js";
import type { ManifestParseResult } from "../../../src/contracts/projects/manifest.js";
import type { ApprovalAnswer, ApprovalPort, ApprovalRequest } from "../../../src/contracts/security/approval.js";
import type { PolicyContext } from "../../../src/contracts/security/tool-policy.js";
import type { PathGrantView } from "../../../src/contracts/security/path-tier.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";

const HOME = "/Users/tester";
const SESSION = "project:daily:cli";

function approvalWith(answer: ApprovalAnswer, homeDir?: string) {
  const missing = (): ManifestParseResult => ({ ok: false, reason: "missing" });
  const store = new PathGrantStore({ notApplied: () => [], manifests: { loadManifest: missing, updateManifest: () => ({ ok: false, reason: "missing" }) } });
  const port: ApprovalPort = { request: vi.fn(async (_req: ApprovalRequest) => answer) };
  const logger = new InMemoryStructuredLogger();
  const approve = createSessionApproval({
    port,
    store,
    sessionKey: normalizeStoreSessionKey(SESSION),
    channelType: () => "cli",
    runId: () => "run-1",
    trust: () => ({ reach: "owner-only", trust: "live-owner" }),
    logger,
    ...(homeDir ? { homeDir } : {}),
  });
  const events = (name: string) => logger.snapshot().filter((e) => e.event === name);
  return { approve, events };
}

const request = (paths: string[]) => ({
  kind: "path" as const,
  toolName: "read_file",
  accesses: paths.map((path) => ({ path, mode: "read" as const })),
});

describe("createSessionApproval — targets in the ask and denied logs", () => {
  it("G1 ask keeps the count in `paths` and adds home-collapsed `targets`", async () => {
    const { approve, events } = approvalWith("once", HOME);
    await approve(request([`${HOME}/a.txt`, "/tmp/b"]));
    const ask = events("path_boundary.ask");
    expect(ask).toHaveLength(1);
    expect(ask[0]).toMatchObject({ paths: 2, targets: ["~/a.txt", "/tmp/b"] });
  });

  it("G2 user denial carries the same targets", async () => {
    const { approve, events } = approvalWith("deny", HOME);
    await approve(request([`${HOME}/a.txt`]));
    expect(events("path_boundary.denied")[0]).toMatchObject({ rule: "user-denied", targets: ["~/a.txt"] });
  });

  it("G3 PM-11 no approval surface still names the paths", async () => {
    const { approve, events } = approvalWith("unavailable", HOME);
    await approve(request([`${HOME}/a.txt`]));
    expect(events("path_boundary.denied")[0]).toMatchObject({ rule: "no-surface", targets: ["~/a.txt"] });
  });

  it("G4 seven paths: count stays 7, targets are capped at 5", async () => {
    const { approve, events } = approvalWith("once", HOME);
    await approve(request(Array.from({ length: 7 }, (_, i) => `/o/f${i}`)));
    const ask = events("path_boundary.ask")[0]!;
    expect(ask.paths).toBe(7);
    expect((ask.targets as string[]).length).toBe(5);
  });

  it("G5 without a home there is no `targets` key, and `paths` is still a number", async () => {
    const { approve, events } = approvalWith("deny");
    await approve(request(["/Users/tester/a.txt"]));
    const ask = events("path_boundary.ask")[0]!;
    const denied = events("path_boundary.denied")[0]!;
    expect("targets" in ask).toBe(false);
    expect("targets" in denied).toBe(false);
    expect(ask.paths).toBe(1);
  });

  it("G6 the home directory does not appear in the logged lines", async () => {
    const { approve, events } = approvalWith("deny", HOME);
    await approve(request([`${HOME}/secret/a.txt`]));
    const text = JSON.stringify([...events("path_boundary.ask"), ...events("path_boundary.denied")]);
    expect(text).not.toContain(HOME);
  });
});

describe("PathBoundaryPolicy — targets in the denied log", () => {
  const sandbox = makeSandboxSpec({
    writePaths: [`${HOME}/work`],
    denyReadPaths: [`${HOME}/.ssh`],
  });
  const grants = (over: Partial<PathGrantView> = {}): PathGrantView => ({
    home: `${HOME}/work`,
    ownSharedDir: null,
    sharedZone: { dir: `${HOME}/.sponge/shared`, userSkillsDir: `${HOME}/.sponge/shared/skills` },
    readGrants: [],
    degraded: false,
    outsideAskable: true,
    bypass: null,
    tempZones: [],
    ...over,
  });
  const ctx = (over: Partial<PolicyContext>): PolicyContext => ({
    toolName: "read_file",
    channelId: SESSION,
    channelType: "cli",
    isOwner: true,
    sessionTrust: { reach: "owner-only", trust: "live-owner" },
    ...over,
  });
  const run = (homeDir: string | undefined, over: Partial<PolicyContext>) => {
    const logger = new InMemoryStructuredLogger();
    const decision = new PathBoundaryPolicy(logger, homeDir).check(ctx(over));
    return { decision, denied: logger.snapshot().filter((e) => e.event === "path_boundary.denied") };
  };

  it("P1 no-grants denial names the paths", () => {
    const { denied } = run(HOME, { paths: [{ path: `${HOME}/.ssh/id`, mode: "read" }], sandbox });
    expect(denied).toHaveLength(1);
    expect(denied[0]!.targets).toEqual(["~/.ssh/id"]);
  });

  it("P2 hard tier denial names the refused path with its rule", () => {
    const { denied } = run(HOME, {
      paths: [
        { path: `${HOME}/work/a`, mode: "read" },
        { path: `${HOME}/.ssh/id`, mode: "read" },
      ],
      sandbox,
      pathGrants: grants(),
    });
    expect(denied[0]).toMatchObject({ rule: expect.any(String), targets: ["~/.ssh/id"] });
  });

  it("P3 grants-unreadable denial names the asked paths", () => {
    const { denied } = run(HOME, {
      paths: [{ path: "/o/x", mode: "read" }],
      sandbox,
      pathGrants: grants({ degraded: true }),
    });
    expect(denied[0]).toMatchObject({ rule: "grants-unreadable", targets: ["/o/x"] });
  });

  it("P4 the decision does not depend on the home being injected", () => {
    const inputs: Array<Partial<PolicyContext>> = [
      { paths: [{ path: `${HOME}/.ssh/id`, mode: "read" }], sandbox },
      { paths: [{ path: `${HOME}/.ssh/id`, mode: "read" }], sandbox, pathGrants: grants() },
      { paths: [{ path: "/o/x", mode: "read" }], sandbox, pathGrants: grants({ degraded: true }) },
      { paths: [{ path: `${HOME}/work/a`, mode: "read" }], sandbox, pathGrants: grants() },
    ];
    for (const input of inputs) {
      expect(run(HOME, input).decision).toBe(run(undefined, input).decision);
    }
  });

  it("P5 without a home the denied logs carry no `targets`", () => {
    const { denied } = run(undefined, {
      paths: [{ path: `${HOME}/.ssh/id`, mode: "read" }],
      sandbox,
      pathGrants: grants(),
    });
    expect(denied).toHaveLength(1);
    expect("targets" in denied[0]!).toBe(false);
  });
});
