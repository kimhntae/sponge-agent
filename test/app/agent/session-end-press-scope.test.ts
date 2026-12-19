/**
 * 세션이 끝나면 누르기 세션 범위도 사라진다 (spec PM-29·PM-08, T-1859 C28).
 */
import { describe, expect, it } from "vitest";
import { createSessionEnd, type SessionEndReason } from "../../../src/app/agent/session-end.js";
import { BrowserGrantStore, combineGrantAdmins } from "../../../src/app/security/browser-grant-store.js";
import { PathGrantStore } from "../../../src/app/security/path-grant-store.js";
import type { ManifestParseResult } from "../../../src/contracts/projects/manifest.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { WebGrantStore } from "../../../src/app/security/web-grant-store.js";

/** 이 파일은 웹 주소 승인을 보지 않는다 — 빈 저장소. */
const noWebGrants = (): WebGrantStore => new WebGrantStore({ file: { read: () => [], update: () => true } });

const KEY = normalizeStoreSessionKey("project:daily:cli");
const manifests = {
  loadManifest: (): ManifestParseResult => ({ ok: false, reason: "missing" }),
  updateManifest: () => ({ ok: false as const, reason: "missing" }),
};

describe("SessionEnd — 누르기 세션 범위", () => {
  it.each(["reset", "delete", "project-removed", "job-removed"] as const)(
    "PM-29 %s 로 세션이 끝나면 그 세션의 누르기 범위가 사라진다 (C28)",
    async (reason: SessionEndReason) => {
      const browser = new BrowserGrantStore({ manifests });
      const admin = combineGrantAdmins(new PathGrantStore({ manifests, notApplied: () => [] }), browser, noWebGrants());
      const end = createSessionEnd({
        grants: admin,
        bypass: { clearSession: () => undefined },
        forgetExecutorSession: () => undefined,
        closeShell: () => Promise.resolve(),
        closeBrowserWindow: () => Promise.resolve(),
        endProviderSessions: () => Promise.resolve(),
      });
      browser.addPress(KEY, "a.com");
      await end(KEY, reason);
      expect(browser.pressAllowed(KEY, "a.com")).toBe(false);
    },
  );
});
