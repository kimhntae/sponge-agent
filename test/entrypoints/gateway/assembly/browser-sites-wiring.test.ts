/**
 * 사이트 경험 기록의 배선 (T-1473 design §5 R-9 · W1·W2).
 * W1 은 소스 텍스트 검사라 `test/tooling/entrypoints/gateway/assembly/browser-sites-wiring.test.ts` 에 있다(T-1599).
 * W2 는 실제 저장소·도구·서비스를 이어 기록이 다음 조립에 보이는지 본다.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBrowserTools } from "../../../../src/adapters/tools/browser/browser-tools.js";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import { READ_SCRIPT } from "../../../../src/adapters/tools/browser/page-scripts.js";
import { ProjectContextService } from "../../../../src/app/projects/project-context-service.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { BrowserFleet } from "../../../../src/platform/browser/fleet.js";
import { SiteExperienceStore } from "../../../../src/platform/browser/site-experience-store.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { ProjectStore } from "../../../../src/platform/projects/store.js";
import { fakeFleetDeps } from "../../../helpers/fake-browser.js";
import { realBlockPrompts } from "../../../helpers/prompt-templates.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";

describe("사이트 경험 기록 왕복 (T-1473 W2)", () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(path.join(tmpdir(), "sponge-sites-wiring-"));
  });
  afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

  it("W2 도구로 연 사이트가 같은 프로젝트의 다음 owner 조립에 보인다", async () => {
    const store = new ProjectStore({ dataDir });
    store.createProject({ name: "stocks", purpose: "배당주 포트폴리오 관리", tone: "concise and natural." });
    const layout = dataLayout(dataDir);
    const logger = new InMemoryStructuredLogger();
    const experience = new SiteExperienceStore({ sitesFile: (id) => layout.projectState(id).browserSitesFile, logger });

    const fake = fakeFleetDeps({ spacingMs: 0 }, (cdp) => {
      cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url: "https://fin.land.naver.com/" } } }));
      cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: 101 }));
      cdp.handlers.set("Page.navigate", async () => ({ frameId: "F" }));
      cdp.handlers.set("Runtime.evaluate", async (params) =>
        String(params["expression"]).startsWith(READ_SCRIPT)
          ? { result: { value: { title: "t", url: "https://fin.land.naver.com/", text: "매물", elements: [], more: 0 } } }
          : { result: {} },
      );
    });
    const tools = toolRegistryForTest(createBrowserTools({
      fleet: new BrowserFleet(fake.deps),
      windows: new BrowserWindows(),
      grants: { view: () => ({ session: [], persistent: [] }), add: () => ({ ok: true }) },
      sessionKey: normalizeStoreSessionKey("project:stocks:cli"),
      getTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channelType: () => "cli",
      requestApproval: async () => "once",
      homeDir: store.projectDir("stocks"),
      resolveHost: async () => ["93.184.216.34"],
      wait: async () => undefined,
      experience,
    }));
    await tools.executeTool("browser_open", { url: "https://fin.land.naver.com/" });

    const service = new ProjectContextService({
      blockPrompts: realBlockPrompts(),
      store,
      skillsPrompt: async () => undefined,
      logger,
      browserSites: experience,
    });
    const context = (await service.assembleWithParts({ sessionKey: "project:stocks:main", reach: "owner-only", trust: "live-owner" }))?.context;
    expect(context?.variable ?? "").toContain("<browser_sites>");
    expect(context?.variable ?? "").toContain("fin.land.naver.com");
  });
});
