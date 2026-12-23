/**
 * 예약 등록에서 받은 사이트 영구 승인이 예약 실행까지 이어진다 — spec PM-30, T-2162, design §5 K1~K5·E6.
 * 실제 세션 실행기·사전 점검·`browser_open`·승인 저장소를 쓴다. 가짜는 Chrome·모델(부를 도구를 정해 둔 라우터)·승인 답뿐이다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionAwareExecutor } from "../../../src/app/bootstrap/session-executor.js";
import { createCronDryRun } from "../../../src/app/cron/dry-run.js";
import { BrowserGrantStore } from "../../../src/app/security/browser-grant-store.js";
import { SessionBypassStore } from "../../../src/app/security/session-bypass-store.js";
import { TrustClampPolicy } from "../../../src/app/security/tool-capability-tables.js";
import { executeToolCall } from "../../../src/adapters/providers/_common/tool-executor.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { BrowserWindows } from "../../../src/adapters/tools/browser/browser-windows.js";
import { DESCRIBE_SCRIPT, FOCUS_SCRIPT, READ_SCRIPT } from "../../../src/adapters/tools/browser/page-scripts.js";
import type { CronRegistrationEntry } from "../../../src/contracts/cron/registrar.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import type { ProjectManifest } from "../../../src/contracts/projects/manifest.js";
import type { ApprovalAnswer, ApprovalRequest } from "../../../src/contracts/security/approval.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { CRON_SESSION_TRUST } from "../../../src/core/routing/session-trust.js";
import { BrowserFleet } from "../../../src/platform/browser/fleet.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { FakeCdp, fakeFleetDeps, quietSettleAnswer } from "../../helpers/fake-browser.js";
import { makeSandboxOptions } from "../../helpers/sandbox-options.js";
import { noSurfaceApproval, requiredExecutorDeps } from "../../helpers/session-executor-deps.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const SITE = "land.example.com";
const URL_ = `https://${SITE}/list`;
const LIVE_KEY = normalizeStoreSessionKey("project:daily:cli:main");
const JOB_KEY = normalizeStoreSessionKey("project:daily:cron:job-1");
const SIGNAL = new AbortController().signal;
const COPY = MODEL_COPY.results;

let base: string;
beforeEach(() => {
  base = makeTempDir("sponge-cron-site-");
});
afterEach(() => cleanupDir(base));

/** 로그인한 창의 행동 승인이 읽는 요소 — 번호 1 은 버튼, 2 는 글자 칸이다. */
const ELEMENTS = [
  { ok: true, tag: "button", kind: "button", label: "주문", pageUrl: URL_ },
  { ok: true, tag: "input", kind: "input:search", label: "검색", inputType: "search", pageUrl: URL_ },
];
const LISTED = ELEMENTS.map(({ kind, label }, i) => ({ n: i + 1, kind, label }));

function answerPage(cdp: FakeCdp) {
  let world = 100;
  cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url: URL_ } } }));
  cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: ++world }));
  cdp.handlers.set("Page.navigate", async () => ({ frameId: "F" }));
  cdp.handlers.set("Page.getNavigationHistory", async () => ({ currentIndex: 0, entries: [{ url: URL_, title: "매물" }] }));
  cdp.handlers.set("Runtime.evaluate", async (params) => {
    const expression = String(params["expression"]);
    const settle = quietSettleAnswer(expression);
    if (settle !== undefined) return settle;
    if (expression.startsWith(READ_SCRIPT)) return { result: { value: { title: "매물", url: URL_, text: "매물 목록", elements: LISTED, more: 0 } } };
    if (expression.startsWith(DESCRIBE_SCRIPT)) return { result: { value: ELEMENTS[/"n":\s*2\b|\(2\b/.test(expression.slice(DESCRIBE_SCRIPT.length)) ? 1 : 0] } };
    if (expression.startsWith(FOCUS_SCRIPT)) return { result: { value: ELEMENTS[1] } };
    return { result: { value: { y: 0, max: 0 } } };
  });
}

function harness(answer: ApprovalAnswer) {
  const logger = new InMemoryStructuredLogger();
  let manifest: ProjectManifest = { name: "daily", createdAt: "2026-01-01", templateVersion: 1, agent: {} };
  const grants = new BrowserGrantStore({
    manifests: {
      loadManifest: () => ({ ok: true, value: manifest }),
      updateManifest: (_name, mutate) => {
        manifest = mutate(manifest);
        return { ok: true, manifest };
      },
    },
  });
  const jobs: CronRegistrationEntry[] = [];
  /** 창이 뜬 순간의 영구 승인 수 — 답 전에는 아무것도 저장되지 않는다. */
  const savedWhenAsked: number[] = [];
  const windows: ApprovalRequest[] = [];
  const actions: ApprovalRequest[] = [];
  const request = vi.fn(async (asked: ApprovalRequest): Promise<ApprovalAnswer> => {
    if (asked.kind === "browser-action") actions.push(asked);
    if (asked.kind !== "browser") return "deny";
    windows.push(asked);
    savedWhenAsked.push(manifest.browserGrants?.length ?? 0);
    return answer;
  });
  const fake = fakeFleetDeps({ spacingMs: 0 }, answerPage);
  const fleet = new BrowserFleet(fake.deps);
  const openings = vi.spyOn(fleet, "run");
  const bypassStore = new SessionBypassStore();
  let last: AttemptInput | undefined;
  /** 모델 대역: 점검 run 에서는 지시가 시키는 `browser_open` 을 실제 깔때기로 부른다. */
  const execute = async (input: AttemptInput): Promise<AttemptOutput> => {
    last = input;
    if (input.probeTools === true) {
      await executeToolCall({ id: "t1", name: "browser_open", input: { url: URL_ } }, input, input.abortSignal, {
        model: "m",
        toolPolicy: new TrustClampPolicy(),
      });
    }
    return { assistantText: "ok" } as AttemptOutput;
  };
  let run: ReturnType<typeof createSessionAwareExecutor>["execute"] | undefined;
  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps(),
    locale: "ko",
    defaultWorkspaceRoot: base,
    sandbox: makeSandboxOptions(base),
    router: { execute },
    config: {},
    logger,
    shellManager: new PersistentShellManager({ workingDir: base, logger }),
    permissionGate: new BashPermissionGate({ logger }),
    claimedByChannel: () => false,
    channelConversationLabel: () => "Telegram",
    channelDrawsTables: () => false,
    ownerCommands: [],
    approval: noSurfaceApproval({ request }),
    bypassStore,
    browser: {
      fleet,
      windows: new BrowserWindows(),
      grants,
      resolveHost: async () => ["93.184.216.34"],
      stepsDir: (projectId) => `/nonexistent/browser-steps/${projectId}`,
    },
    cron: {
      registrar: {
        addJob: (job) => {
          jobs.push({ id: job.id, name: job.name, sessionKey: job.sessionKey, prompt: job.message, schedule: job.schedule, nextRunAtMs: 0 });
          return { ok: true };
        },
        updateJob: (id, patch) => {
          const at = jobs.findIndex((job) => job.id === id);
          if (at === -1) return { ok: false, reason: "not-found" };
          jobs[at] = { ...jobs[at]!, prompt: patch.message ?? jobs[at]!.prompt };
          return { ok: true, entry: jobs[at]! };
        },
        holdOneShot: () => () => {},
        removeJob: () => ({ ok: true }),
        listJobs: () => jobs,
      },
      dryRun: createCronDryRun({
        robots: async () => "allowed",
        executor: () => run,
        resolveModel: () => ({ provider: "anthropic", model: "m" }),
        logger,
      }),
    },
  });
  run = bundle.execute;

  /** 그 신뢰의 세션이 받는 실제 레지스트리로 도구를 부른다. */
  const callAs = async (who: "live" | "schedule", tool: string, input: unknown): Promise<string> => {
    await bundle.execute({
      runId: `run-${who}`,
      sessionId: who,
      attempt: 1,
      provider: "anthropic",
      model: "m",
      history: [],
      turn: "hi",
      sessionKey: who === "live" ? LIVE_KEY : JOB_KEY,
      abortSignal: SIGNAL,
      isOwner: true,
      sessionTrust: who === "live" ? { reach: "owner-only", trust: "live-owner" } : CRON_SESSION_TRUST,
      channelType: "cli",
    });
    return String(await last!.toolRegistry!.executeTool(tool, input, SIGNAL));
  };
  return {
    register: () => callAs("live", "cron_create", { when: "0 9 * * *", prompt: "매물 확인" }),
    update: (id: string) => callAs("live", "cron_update", { id, prompt: "매물 다시 확인" }),
    fire: (window: "anonymous" | "logged-in" = "anonymous") => callAs("schedule", "browser_open", { url: URL_, window }),
    live: (tool: string, input: unknown) => callAs("live", tool, input),
    grants,
    jobs,
    windows,
    actions,
    savedWhenAsked,
    openings,
    fake,
    logger,
    bypassStore,
    saved: () => manifest.browserGrants ?? [],
  };
}

const BLOCKED = COPY.cronPrecheck.blockReasons["browser-site"];

describe("예약 등록 → 사이트 영구 승인 → 예약 실행 (PM-30, T-2162)", () => {
  it.each([
    ["K1 세션 승인만 있는 사이트", true],
    ["K2 승인한 적 없는 사이트", false],
  ])("PM-30 %s: 영구로 답하면 예약 실행이 익명·숨긴 창으로 연다", async (_label, sessionGrant) => {
    const h = harness("persistent");
    if (sessionGrant) h.grants.add(LIVE_KEY, { site: SITE, domain: false, window: "anonymous" }, "session", "cli");
    const out = await h.register();
    expect(h.windows).toHaveLength(1);
    expect(h.fake.launched).toHaveLength(0);
    expect(out).toContain("the steps after that were not checked");
    expect(out).not.toContain(BLOCKED);
    expect(await h.fire()).toContain("매물 목록");
    expect(h.openings.mock.calls.map((call) => call[3])).toEqual([{ hidden: true }]);
  });

  it("PM-30 K3 아니요면 예약은 남고, 실행은 영구 승인 없음으로 막힌다", async () => {
    const h = harness("deny");
    expect(await h.register()).toContain(BLOCKED);
    expect(h.jobs).toHaveLength(1);
    const before = h.logger.snapshot().length;
    expect(await h.fire()).toBe(COPY.browser.scheduled);
    expect(h.logger.snapshot().slice(before).filter((e) => e.event === "browser.denied")).toEqual([
      expect.objectContaining({ reason: "scheduled-not-persistent" }),
    ]);
    expect(h.fake.launched).toHaveLength(0);
  });

  it("PM-30 PM-26 K4 익명 창 승인은 예약 실행의 로그인한 창을 열지 않는다", async () => {
    const h = harness("persistent");
    await h.register();
    expect(await h.fire("logged-in")).toBe(COPY.browser.scheduled);
    expect(h.fake.launched).toHaveLength(0);
  });

  it("PM-30 K5 승인한 뒤 다시 등록하거나 고치면 묻지 않고 막힘 경고도 없다", async () => {
    const h = harness("persistent");
    await h.register();
    const again = await h.register();
    const updated = await h.update(h.jobs[0]!.id);
    expect(h.windows).toHaveLength(1);
    for (const out of [again, updated]) {
      expect(out.startsWith("✅")).toBe(true);
      expect(out).not.toContain(BLOCKED);
    }
  });

  it("PM-30 PM-26 E6 bypass 를 켠 소유자 세션에서도 묻고, 답하기 전에는 저장하지 않는다", async () => {
    const h = harness("persistent");
    h.bypassStore.set(LIVE_KEY, true);
    await h.register();
    expect(h.savedWhenAsked).toEqual([0]);
    expect(h.saved()).toHaveLength(1);
  });

  it("PM-26 bypass 를 켠 소유자 세션의 사이트 열기도 묻고, 거부하면 Chrome 이 뜨지 않는다", async () => {
    const h = harness("deny");
    h.bypassStore.set(LIVE_KEY, true);
    expect(await h.live("browser_open", { url: URL_ })).toBe(COPY.browser.denied);
    expect(h.windows).toHaveLength(1);
    expect(h.fake.launched).toHaveLength(0);
  });

  it("PM-29 bypass 를 켠 소유자 세션에서도 로그인한 창의 누르기와 치기를 각각 묻고, 거부하면 일어나지 않는다", async () => {
    const h = harness("once");
    h.bypassStore.set(LIVE_KEY, true);
    expect(await h.live("browser_open", { url: URL_, window: "logged-in" })).toContain("매물 목록");
    expect(await h.live("browser_click", { element: 1 })).toBe(COPY.browser.actionDenied);
    expect(await h.live("browser_type", { element: 2, text: "강남" })).toBe(COPY.browser.actionDenied);
    expect(h.actions.map((asked) => asked.toolName)).toEqual(["browser_click", "browser_type"]);
    expect(h.fake.launched.at(-1)!.cdp.methods().filter((m) => m.startsWith("Input."))).toEqual([]);
  });
});
