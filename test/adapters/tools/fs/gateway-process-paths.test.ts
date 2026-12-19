/**
 * 파일 도구가 Gateway 프로세스 경로를 승인 없이 거부한다 — run 20261103_t319-proc-seal §5 F1~F9·B1~B3 (T-319).
 *
 * 실제 선언(`declarePathsFor`) → 실제 `PathBoundaryPolicy` 로 잇는다. 판정이 실행보다 먼저라 파일은 열리지 않는다 —
 * `/proc` 가 없는 macOS 에서도 돈다. 링크는 실제 임시 디렉토리에 만든다.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { declarePathsFor } from "../../../../src/adapters/tools/path-declarations.js";
import { toAbsolute, toDeletionTarget } from "../../../../src/adapters/tools/fs/shared.js";
import { PathBoundaryPolicy } from "../../../../src/app/security/policies/path-boundary-policy.js";
import type { PolicyContext } from "../../../../src/contracts/security/tool-policy.js";
import type { PathGrantView } from "../../../../src/contracts/security/path-tier.js";
import { APPROVAL_DENY_REASON } from "../../../../src/contracts/security/approval.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { isProcessRelativePath } from "../../../../src/core/security/proc-path.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { makeTempDir, cleanupDir } from "../../../helpers/temp-dir.js";

describe("파일 도구 — Gateway 프로세스 경로 (T-319)", () => {
  let root: string;
  let logger: InMemoryStructuredLogger;
  let policy: PathBoundaryPolicy;
  beforeEach(() => {
    root = fs.realpathSync(makeTempDir("sponge-gwproc-"));
    logger = new InMemoryStructuredLogger();
    policy = new PathBoundaryPolicy(logger);
  });
  afterEach(() => cleanupDir(root));

  const view = (overrides: Partial<PathGrantView> = {}): PathGrantView => ({
    home: root,
    ownSharedDir: null,
    sharedZone: { dir: "/nowhere/shared", userSkillsDir: "/nowhere/shared/skills" },
    readGrants: [],
    degraded: false,
    outsideAskable: true,
    bypass: null,
    tempZones: [root],
    ...overrides,
  });

  function decide(toolName: string, input: Record<string, unknown>, grants = view(), writePaths = [root]) {
    const paths = declarePathsFor(toolName, input, { workingDir: root });
    const context: PolicyContext = {
      toolName,
      channelId: "project:p:cli",
      channelType: "cli",
      isOwner: true,
      sessionTrust: { reach: "owner-only", trust: "live-owner" },
      paths,
      sandbox: makeSandboxSpec({ writePaths, denyReadPaths: [], allowReadPaths: [] }),
      pathGrants: grants,
    };
    return policy.decide(context);
  }

  const expectSealed = (decision: ReturnType<typeof decide>, label: string) => {
    expect(decision, label).toMatchObject({ verdict: "deny", rule: "gateway-process-path" });
    expect(decision.verdict === "deny" && decision.reason, label).toContain(APPROVAL_DENY_REASON.gatewayProcessPath);
  };

  it("F1 B1 read_file /proc/self/environ 은 승인 요청 없이 거부되고 rule 이 로그에 남는다", () => {
    expectSealed(decide("read_file", { path: "/proc/self/environ" }), "read");
    const denied = logger.snapshot().filter((e) => e.event === "path_boundary.denied");
    expect(denied[0]).toMatchObject({ rule: "gateway-process-path", tool: "read_file" });
  });

  it("F2 read_file /dev/stdin · /dev/fd/0 은 거부", () => {
    for (const p of ["/dev/stdin", "/dev/fd/0"]) expectSealed(decide("read_file", { path: p }), p);
  });

  it("F3 write_file /dev/stderr · edit_file /dev/fd/2 는 거부", () => {
    expectSealed(decide("write_file", { path: "/dev/stderr", content: "x" }), "write");
    expectSealed(decide("edit_file", { path: "/dev/fd/2", old_string: "a", new_string: "b" }), "edit");
  });

  it("F4 delete_file /proc/self/environ · /dev/fd/3 은 거부", () => {
    for (const p of ["/proc/self/environ", "/dev/fd/3"]) expectSealed(decide("delete_file", { path: p }), p);
  });

  it("F5 glob·grep 기준 경로 /proc · /dev/fd 는 거부", () => {
    for (const p of ["/proc", "/dev/fd"]) {
      expectSealed(decide("glob", { pattern: "*", path: p }), `glob ${p}`);
      expectSealed(decide("grep", { pattern: "KEY", path: p }), `grep ${p}`);
    }
  });

  it("F6 임시 구역의 링크가 /proc/self/environ · 없는 fd 를 가리키면 판정 경로가 봉인에 걸린다", () => {
    for (const [name, target] of [["a", "/proc/self/environ"], ["b", "/dev/fd/987"]] as const) {
      fs.symlinkSync(target, path.join(root, name));
      expect(isProcessRelativePath(toAbsolute(root, name)), name).toBe(true);
      expectSealed(decide("read_file", { path: name }), name);
    }
  });

  it("F7 write_file 로 /dev/stderr 를 가리키는 링크에 쓰면 거부", () => {
    fs.symlinkSync("/dev/stderr", path.join(root, "a"));
    expectSealed(decide("write_file", { path: "a", content: "x" }), "write link");
  });

  it("F8 일반 링크는 지금처럼 실파일로 풀리고 허용된다", () => {
    fs.writeFileSync(path.join(root, "real.txt"), "hello");
    fs.symlinkSync(path.join(root, "real.txt"), path.join(root, "a"));
    expect(toAbsolute(root, "a")).toBe(path.join(root, "real.txt"));
    expect(decide("read_file", { path: "a" })).toEqual({ verdict: "allow" });
  });

  it("F9 delete_file 은 마지막 링크를 따르지 않는다 — /dev/stderr 링크 자체 삭제는 지금처럼 허용", () => {
    fs.symlinkSync("/dev/stderr", path.join(root, "a"));
    expect(toDeletionTarget(root, "a")).toBe(path.join(root, "a"));
    expect(decide("delete_file", { path: "a" })).toEqual({ verdict: "allow" });
  });

  it("B2 bypass 세션의 write·delete 도 승인 요청 없이 거부", () => {
    const bypass = view({ bypass: { persistenceRoots: [] } });
    expectSealed(decide("write_file", { path: "/proc/self/environ", content: "x" }, bypass), "write");
    expectSealed(decide("delete_file", { path: "/dev/fd/3" }, bypass), "delete");
  });

  it("B3 /proc 와 / 를 덮는 grant 가 있어도 거부", () => {
    const granted = view({ readGrants: ["/", "/proc"] });
    expectSealed(decide("read_file", { path: "/proc/self/environ" }, granted, [root, "/proc", "/"]), "read");
    expectSealed(decide("write_file", { path: "/dev/stdout", content: "x" }, granted, [root, "/dev", "/"]), "write");
  });
});
