/**
 * 접속 기록의 배선 (T-1501 §5 G-01·G-02·P-02).
 * 소스 검사(조립에서 한 번 · 컨텍스트 조립에 건네지 않음)는 조립 소스를 글자로 읽어
 * `test/tooling/entrypoints/gateway/assembly/browser-visits-wiring.test.ts` 에 있다(T-1599).
 * 왕복: 실제 저장소·창·도구·서비스를 이어, 창 판정 한 번 + 거절 한 번이 같은 파일 두 줄이 되고 /browser history 에 보인다.
 * 세션 머리(컨텍스트 조립)에는 실리지 않는다.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBrowserTools } from "../../../../src/adapters/tools/browser/browser-tools.js";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import { READ_SCRIPT } from "../../../../src/adapters/tools/browser/page-scripts.js";
import { buildBrowserHandlers } from "../../../../src/adapters/gateway/handlers/browser-handlers.js";
import { OwnerCommandService } from "../../../../src/app/commands/owner-command-service.js";
import { ProjectContextService } from "../../../../src/app/projects/project-context-service.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import type { CdpEvent } from "../../../../src/platform/browser/cdp.js";
import { BrowserFleet } from "../../../../src/platform/browser/fleet.js";
import { removeProfileFolder } from "../../../../src/platform/browser/fleet-node.js";
import { VisitLogStore } from "../../../../src/platform/browser/visit-log-store.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { ProjectStore } from "../../../../src/platform/projects/store.js";
import { fakeFleetDeps, type FakeCdp } from "../../../helpers/fake-browser.js";
import { noopRemoval } from "../../../helpers/project-removal.js";
import { realBlockPrompts } from "../../../helpers/prompt-templates.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";

describe("접속 기록 왕복 (T-1501 G-01·G-02·P-02)", () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(path.join(tmpdir(), "sponge-visits-wiring-"));
  });
  afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

  it("창 판정 1회 + browser_open 거절 1회 → 같은 파일 두 줄, /browser history 에 그 두 줄, 세션 머리에는 없음", async () => {
    const store = new ProjectStore({ dataDir });
    store.createProject({ name: "stocks", purpose: "배당주 포트폴리오 관리", tone: "concise and natural." });
    const layout = dataLayout(dataDir);
    const logger = new InMemoryStructuredLogger();
    const visits = new VisitLogStore({ visitsFile: (id) => layout.projectState(id).browserVisitsFile, logger });

    let cdpOf: FakeCdp | undefined;
    const fake = fakeFleetDeps({ spacingMs: 0 }, (cdp) => {
      cdpOf = cdp;
      cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url: "https://fin.land.naver.com/" } } }));
      cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: 101 }));
      cdp.handlers.set("Page.navigate", async () => ({ frameId: "F" }));
      cdp.handlers.set("Runtime.evaluate", async (params) =>
        String(params["expression"]).startsWith(READ_SCRIPT)
          ? { result: { value: { title: "t", url: "https://fin.land.naver.com/", text: "매물", elements: [], more: 0 } } }
          : { result: {} },
      );
    });
    const windows = new BrowserWindows(logger, visits);
    const key = normalizeStoreSessionKey("project:stocks:cli");
    let answer: "once" | "deny" = "once";
    const tools = toolRegistryForTest(createBrowserTools({
      fleet: new BrowserFleet(fake.deps),
      windows,
      grants: { view: () => ({ session: [], persistent: [] }), add: () => ({ ok: true }) },
      sessionKey: key,
      getTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channelType: () => "cli",
      requestApproval: async () => answer,
      homeDir: store.projectDir("stocks"),
      resolveHost: async () => ["93.184.216.34"],
      wait: async () => undefined,
      visits,
    }));
    await tools.executeTool("browser_open", { url: "https://fin.land.naver.com/" });
    // The window's guard sees a link to another site (the fake Chrome does not pause requests on its own).
    const sessionId = cdpOf?.sent.filter((c) => c.method === "Fetch.enable").at(-1)?.sessionId;
    cdpOf?.emit({
      method: "Fetch.requestPaused",
      ...(sessionId !== undefined ? { sessionId } : {}),
      params: { requestId: "R1", resourceType: "Document", request: { url: "https://evil.example/x?token=1", method: "GET" } },
    } as CdpEvent);
    await new Promise((resolve) => setTimeout(resolve, 10));
    answer = "deny";
    await tools.executeTool("browser_open", { url: "https://other.example/p?q=1" });

    const file = layout.projectState("stocks").browserVisitsFile;
    expect(existsSync(file)).toBe(true);
    const stored = readFileSync(file, "utf-8").trim().split("\n");
    expect(stored).toHaveLength(2);
    expect(stored.join("\n")).not.toContain("token=");

    const service = new OwnerCommandService({
      locale: "ko",
      removeProject: noopRemoval,
      browserLogin: { openLogin: async () => ({ ok: true, host: "x" }), clearLogin: async () => ({ ok: true }) },
      browserVisits: visits,
      getSessionChannelType: () => "cli",
    });
    const shown = (await buildBrowserHandlers({ ownerCommands: service })["browser.history"]!({ sessionKey: "project:stocks:cli:main" }, {} as never)) as {
      text: string;
    };
    expect(shown.text).toContain("other.example/p");
    expect(shown.text).toContain("evil.example/x");

    const context = new ProjectContextService({
      blockPrompts: realBlockPrompts(),
      store,
      skillsPrompt: async () => undefined,
      logger,
    });
    const assembled = (await context.assembleWithParts({ sessionKey: "project:stocks:main", reach: "owner-only", trust: "live-owner" }))?.context;
    const head = `${assembled?.variable ?? ""}${JSON.stringify(assembled ?? {})}`;
    expect(head).not.toContain("evil.example");
    expect(head).not.toContain("other.example");
  });

  it("L-03 /browser clear 가 지우는 프로필 폴더와 함께 지워지지 않고, L-04 프로젝트 삭제 때 상태 폴더째 보관 폴더로 간다", () => {
    const store = new ProjectStore({ dataDir });
    store.createProject({ name: "stocks", purpose: "배당주", tone: "concise and natural." });
    const state = dataLayout(dataDir).projectState("stocks");
    const visits = new VisitLogStore({ visitsFile: (id) => dataLayout(dataDir).projectState(id).browserVisitsFile, logger: new InMemoryStructuredLogger() });
    visits.record("stocks", { sessionKey: "project:stocks:cli:main", window: "anonymous", run: "conversation", address: "a.com/", outcome: "opened" });
    mkdirSync(state.browserProfileDir, { recursive: true });
    writeFileSync(path.join(state.browserProfileDir, "Cookies"), "x");
    const before = readFileSync(state.browserVisitsFile, "utf-8");

    expect(removeProfileFolder(state.browserProfileDir)).toEqual({ ok: true });
    expect(existsSync(state.browserProfileDir)).toBe(false);
    expect(readFileSync(state.browserVisitsFile, "utf-8")).toBe(before);

    expect(store.deleteProject("stocks").ok).toBe(true);
    expect(existsSync(state.browserVisitsFile)).toBe(false);
    const archives = readdirSync(path.join(dataDir, "state", "archive"));
    expect(archives).toHaveLength(1);
    const archived = path.join(dataDir, "state", "archive", archives[0] ?? "", "state", path.basename(state.browserVisitsFile));
    expect(readFileSync(archived, "utf-8")).toBe(before);
  });
});
