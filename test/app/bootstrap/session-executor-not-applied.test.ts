/**
 * `/grants` 의 "적용 안 됨" 재료 — 실행기의 `notAppliedGrants` (T-1246 design §5 E1~E5).
 * 목록용 해석은 기록된 신뢰(없으면 live-owner)로, 로그 없이, 아무것도 기록하지 않고 한다.
 * 판정 경로(run 의 경계 해석)는 지금처럼 경고를 남긴다.
 */
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSessionAwareExecutor } from "../../../src/app/bootstrap/session-executor.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import { ALL_CHANNEL_DESCRIPTORS } from "../../../src/adapters/channels/descriptors.js";
import { claimedByAnyChannel } from "../../../src/core/routing/channel-ownership.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import type { ProjectManifest } from "../../../src/contracts/projects/manifest.js";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";
import { readableManifest, makeSandboxOptions } from "../../helpers/sandbox-options.js";
import { makeTempDir, cleanupDir } from "../../helpers/temp-dir.js";
import { requiredExecutorDeps } from "../../helpers/session-executor-deps.js";

const KEY = normalizeStoreSessionKey("project:main:cli");
const DROP_EVENTS = ["path_grant.stale", "sandbox.write_root_dropped", "path_grant.manifest_unreadable"];

let tmp: string;
let home: string;
let sealed: string;
let link: string;

beforeEach(() => {
  tmp = fs.realpathSync.native(makeTempDir("sponge-exec-not-applied-"));
  home = path.join(tmp, "home");
  const data = path.join(home, ".sponge");
  sealed = path.join(data, "projects", "beta");
  fs.mkdirSync(sealed, { recursive: true });
  fs.mkdirSync(path.join(data, "projects", "main"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "real"));
  fs.symlinkSync(path.join(tmp, "real"), path.join(tmp, "link"));
  link = path.join(tmp, "link");
});

afterEach(() => cleanupDir(tmp));

function makeBundle() {
  const logger = new InMemoryStructuredLogger();
  const base = readableManifest();
  const grants: ProjectManifest["grants"] = [
    { path: sealed, mode: "write", grantedAt: "2026-11-12T00:00:00.000Z", via: "cli" },
    { path: link, mode: "read", grantedAt: "2026-11-12T00:00:00.000Z", via: "cli" },
  ];
  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps(),
    locale: "ko",
    defaultWorkspaceRoot: tmpdir(),
    sandbox: makeSandboxOptions(home, {
      projects: {
        projectDir: (name) => path.join(home, ".sponge", "projects", name),
        loadManifest: () => (base.ok ? { ok: true, value: { ...base.value, grants } } : base),
      },
      tempZoneRoots: [],
    }),
    router: { execute: (_input: AttemptInput): AttemptOutput => ({ assistantText: "ok" }) },
    config: {},
    logger,
    shellManager: new PersistentShellManager({ workingDir: process.cwd(), logger }),
    permissionGate: new BashPermissionGate({ logger }),
    claimedByChannel: (sessionKey) => claimedByAnyChannel(ALL_CHANNEL_DESCRIPTORS, sessionKey),
    channelConversationLabel: () => "Telegram",
    channelDrawsTables: () => false,
    ownerCommands: [],
  });
  return { bundle, logger };
}

const run = (sessionTrust: SessionTrust): AttemptInput => ({
  runId: "run-1",
  sessionId: "sess-1",
  attempt: 1,
  provider: "anthropic",
  model: "claude-x",
  history: [],
  turn: "hi",
  sessionKey: KEY,
  abortSignal: new AbortController().signal,
  isOwner: sessionTrust.trust === "live-owner",
  sessionTrust,
});

const dropEvents = (logger: InMemoryStructuredLogger) => logger.snapshot().filter((e) => DROP_EVENTS.includes(e.event));

describe("createSessionAwareExecutor — notAppliedGrants (T-1246)", () => {
  it("E1 신뢰가 기록되지 않은 세션은 live-owner 로 평가해 봉인·stale 승인을 보고한다", () => {
    const { bundle } = makeBundle();
    expect(bundle.notAppliedGrants(KEY)).toEqual([
      { path: sealed, mode: "write", reason: "sealed" },
      { path: link, mode: "read", reason: "stale" },
    ]);
  });

  it.each([
    ["third-party", { reach: "third-party", trust: "third-party" }],
    ["deferred-owner", { reach: "owner-only", trust: "deferred-owner" }],
  ] as const)("E2 기록된 신뢰(%s)를 쓴다 — 봉인 쓰기 승인을 보고하지 않는다", async (_label, trust) => {
    const { bundle } = makeBundle();
    await bundle.execute(run(trust));
    expect(bundle.notAppliedGrants(KEY).filter((g) => g.reason === "sealed")).toEqual([]);
  });

  it("E3 목록용 해석은 drop 경고 로그를 남기지 않는다", () => {
    const { bundle, logger } = makeBundle();
    expect(bundle.notAppliedGrants(KEY)).toHaveLength(2);
    expect(dropEvents(logger)).toEqual([]);
  });

  it("E4 같은 세션의 run 경계 해석은 지금처럼 drop 경고를 남긴다", async () => {
    const { bundle, logger } = makeBundle();
    bundle.notAppliedGrants(KEY);
    await bundle.execute(run({ reach: "owner-only", trust: "live-owner" }));
    const events = dropEvents(logger).map((e) => e.event);
    expect(events).toContain("path_grant.stale");
    expect(events).toContain("sandbox.write_root_dropped");
  });

  it("E5 목록용 해석은 세션 신뢰를 기록하지 않는다", () => {
    const { bundle } = makeBundle();
    expect(bundle.getSessionTrust(KEY)).toBeUndefined();
    bundle.notAppliedGrants(KEY);
    expect(bundle.getSessionTrust(KEY)).toBeUndefined();
    expect(bundle.getSessionChannelType(KEY)).toBeUndefined();
  });
});
