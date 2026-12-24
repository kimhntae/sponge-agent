/**
 * 브라우저 사이트 승인 저장소 + `/grants` 합치기 (spec PM-26·PM-13, T-046 design §4 R-7).
 */
import { describe, expect, it } from "vitest";
import { BrowserGrantStore, combineGrantAdmins } from "../../../src/app/security/browser-grant-store.js";
import { PathGrantStore } from "../../../src/app/security/path-grant-store.js";
import type { ManifestParseResult, ProjectManifest } from "../../../src/contracts/projects/manifest.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { decideBrowserAccess } from "../../../src/core/security/browser-access.js";
import { formatGrantList } from "../../../src/contracts/security/path-grants.js";
import { WebGrantStore } from "../../../src/app/security/web-grant-store.js";

/** 이 파일은 웹 주소 승인을 보지 않는다 — 빈 저장소. */
const noWebGrants = (): WebGrantStore => new WebGrantStore({ file: { read: () => [], update: () => true } });

const DAILY = normalizeStoreSessionKey("project:daily:cli");
const DAILY_OTHER = normalizeStoreSessionKey("project:daily:cli:other");
const NEWS = normalizeStoreSessionKey("project:news:cli");

function makeManifests(initial?: Partial<ProjectManifest>) {
  const base = (name: string): ProjectManifest => ({
    name,
    createdAt: "2026-01-01",
    templateVersion: 1,
    agent: {},
  });
  const files = new Map<string, ProjectManifest>([
    ["daily", { ...base("daily"), ...initial }],
    ["news", base("news")],
  ]);
  let writes = 0;
  return {
    files,
    writes: () => writes,
    source: {
      loadManifest: (name: string): ManifestParseResult => {
        const m = files.get(name);
        return m ? { ok: true, value: m } : { ok: false, reason: "missing" };
      },
      updateManifest: (name: string, mutate: (m: ProjectManifest) => ProjectManifest) => {
        const current = files.get(name);
        if (!current) return { ok: false as const, reason: "missing" };
        const next = mutate(current);
        if (next !== current) {
          writes += 1;
          files.set(name, next);
        }
        return { ok: true as const, manifest: next };
      },
    },
  };
}

const site = { site: "fin.land.naver.com", domain: false, window: "anonymous" } as const;
const ask = (store: BrowserGrantStore, key = DAILY, host = "fin.land.naver.com") =>
  decideBrowserAccess({ address: { ok: true, host }, trust: "live-owner", window: "anonymous", grants: store.view(key), hasSurface: true }).kind;

describe("BrowserGrantStore", () => {
  it("PM-26 세션 승인은 그 세션에만, 세션 끝 정리 뒤 사라진다", () => {
    const { source } = makeManifests();
    const store = new BrowserGrantStore({ manifests: source });
    store.add(DAILY, site, "session", "cli");
    expect(ask(store)).toBe("allow");
    expect(ask(store, DAILY_OTHER)).toBe("ask");
    store.clearSession(DAILY);
    expect(ask(store)).toBe("ask");
  });

  it("PM-26 영구 승인은 project.json browserGrants 에 남고 다른 프로젝트에는 적용되지 않는다", () => {
    const m = makeManifests();
    new BrowserGrantStore({ manifests: m.source, now: () => new Date("2026-11-24T00:00:00Z") }).add(DAILY, site, "persistent", "telegram");
    expect(m.files.get("daily")?.browserGrants).toEqual([{ ...site, grantedAt: "2026-11-24T00:00:00.000Z", via: "telegram" }]);
    expect(m.files.get("daily")?.grants).toBeUndefined();
    // 재시작한 저장소도 같은 판정.
    const restarted = new BrowserGrantStore({ manifests: m.source });
    expect(ask(restarted)).toBe("allow");
    expect(ask(restarted, NEWS)).toBe("ask");
  });

  it("같은 승인을 두 번 기록해도 한 줄, 파일 쓰기도 한 번", () => {
    const m = makeManifests();
    const store = new BrowserGrantStore({ manifests: m.source });
    store.add(DAILY, site, "persistent", "cli");
    store.add(DAILY, site, "persistent", "cli");
    expect(m.files.get("daily")?.browserGrants).toHaveLength(1);
    expect(m.writes()).toBe(1);
  });

  it("영구 기록이 실패하면 io 를 돌려준다", () => {
    const store = new BrowserGrantStore({
      manifests: {
        loadManifest: () => ({ ok: false, reason: "x" }),
        updateManifest: () => ({ ok: false, reason: "disk" }),
      },
    });
    expect(store.add(DAILY, site, "persistent", "cli")).toEqual({ ok: false, reason: "io" });
  });
});

describe("/grants — 경로 승인 다음에 사이트 승인 (PM-13·PM-26)", () => {
  const pathGrants = [{ path: "/outside/a", mode: "write" as const, grantedAt: "2026-01-01T00:00:00.000Z", via: "cli" }];

  function setup() {
    const m = makeManifests({ grants: pathGrants });
    const paths = new PathGrantStore({ manifests: m.source, notApplied: () => [] });
    const browser = new BrowserGrantStore({ manifests: m.source });
    return { m, paths, browser, admin: combineGrantAdmins(paths, browser, noWebGrants()) };
  }

  it("PM-26 R-7 사이트 승인은 경로 승인 뒤 번호로 이어지고, 그 번호로 철회하면 사이트만 지워진다", () => {
    const { m, browser, admin } = setup();
    browser.add(DAILY, { site: "naver.com", domain: true, window: "anonymous" }, "persistent", "cli");
    browser.add(DAILY, site, "session", "cli");
    const rows = admin.list(DAILY);
    expect(rows.map((r) => [r.n, r.kind ?? "path", r.scope])).toEqual([
      [1, "path", "persistent"],
      [2, "browser", "persistent"],
      [3, "browser", "session"],
    ]);
    const revoked = admin.revoke(DAILY, 2);
    expect(revoked.ok && revoked.revoked.kind).toBe("browser");
    expect(m.files.get("daily")?.browserGrants).toEqual([]);
    expect(m.files.get("daily")?.grants).toEqual(pathGrants);
    // 경로 승인 번호는 그대로.
    expect(admin.list(DAILY)[0]).toMatchObject({ n: 1, path: "/outside/a" });
    // 철회 직후 같은 판정이 다시 묻기.
    expect(ask(browser, DAILY, "mail.naver.com")).toBe("ask");
  });

  it("PM-13 경로 번호로 철회하면 경로만 지워진다", () => {
    const { m, browser, admin } = setup();
    browser.add(DAILY, site, "persistent", "cli");
    const revoked = admin.revoke(DAILY, 1);
    expect(revoked.ok && revoked.revoked.kind).toBeUndefined();
    expect(m.files.get("daily")?.grants).toEqual([]);
    expect(m.files.get("daily")?.browserGrants).toHaveLength(1);
  });

  it("없는 번호는 not_found, 세션 끝은 두 저장소를 함께 비운다", () => {
    const { paths, browser, admin } = setup();
    expect(admin.revoke(DAILY, 9)).toEqual({ ok: false, reason: "not_found" });
    paths.add(DAILY, [{ path: "/outside/b", mode: "read" }], "session", "cli");
    browser.add(DAILY, site, "session", "cli");
    admin.clearSession(DAILY);
    expect(paths.sessionGrants(DAILY)).toEqual([]);
    expect(browser.view(DAILY).session).toEqual([]);
  });

  it.each(["ko", "en"] as const)("PM-26 %s 목록 줄에 사이트·창 종류·도메인 표시가 보인다", (locale) => {
    const { browser, admin } = setup();
    browser.add(DAILY, { site: "naver.com", domain: true, window: "anonymous" }, "persistent", "cli");
    const lines = formatGrantList(admin.list(DAILY), locale).split("\n");
    expect(lines[2]).toMatch(/^2\. \[.+\] naver\.com \(.+\)$/);
  });
});

describe("누르기 세션 범위 (spec PM-29, T-1859 C22–C27)", () => {
  function setup() {
    const m = makeManifests();
    const paths = new PathGrantStore({ manifests: m.source, notApplied: () => [] });
    const browser = new BrowserGrantStore({ manifests: m.source });
    return { m, browser, admin: combineGrantAdmins(paths, browser, noWebGrants()) };
  }

  it("PM-29 누르기 범위는 그 세션·그 사이트에만 있다 (C22·C23)", () => {
    const { browser } = setup();
    browser.addPress(DAILY, "a.com");
    expect(browser.pressAllowed(DAILY, "a.com")).toBe(true);
    expect(browser.pressAllowed(DAILY, "b.com")).toBe(false);
    expect(browser.pressAllowed(DAILY_OTHER, "a.com")).toBe(false);
    expect(browser.pressAllowed(NEWS, "a.com")).toBe(false);
  });

  it("PM-26 누르기 범위는 사이트 열기 승인이 아니고, 열기 승인은 누르기 범위가 아니다 (C24·C25)", () => {
    const { m, browser } = setup();
    browser.addPress(DAILY, "a.com");
    expect(browser.view(DAILY)).toEqual({ session: [], persistent: [] });
    expect(m.writes()).toBe(0);
    browser.add(DAILY, { site: "b.com", domain: false, window: "logged-in" }, "session", "cli");
    expect(browser.pressAllowed(DAILY, "b.com")).toBe(false);
  });

  it.each(["ko", "en"] as const)("PM-29 %s /grants 에 누르기 행이 사이트 행 뒤에 보이고, 그 번호로 끈다 (C26)", (locale) => {
    const { browser, admin } = setup();
    browser.add(DAILY, { site: "b.com", domain: false, window: "logged-in" }, "session", "cli");
    browser.addPress(DAILY, "a.com");
    const rows = admin.list(DAILY);
    expect(rows.map((r) => [r.n, r.kind === "browser" && r.press === true])).toEqual([
      [1, false],
      [2, true],
    ]);
    const lines = formatGrantList(rows, locale).split("\n");
    const press = locale === "ko" ? "누르기" : "presses";
    expect(lines[2]).toMatch(new RegExp(`^2\\. \\[.+·${press}·.+\\] a\\.com$`));
    const revoked = admin.revoke(DAILY, 2);
    expect(revoked.ok).toBe(true);
    expect(browser.pressAllowed(DAILY, "a.com")).toBe(false);
    expect(browser.view(DAILY).session).toHaveLength(1);
  });

  it("PM-29 한국어 누르기 행은 세션·누르기·로그인한 창과 사이트를 말한다", () => {
    const { browser, admin } = setup();
    browser.addPress(DAILY, "a.com");
    expect(formatGrantList(admin.list(DAILY), "ko").split("\n")[1]).toBe("1. [세션·누르기·로그인한 창] a.com");
  });

  it("PM-08 세션 끝 정리는 그 세션의 누르기 범위만 지운다 (C27)", () => {
    const { browser, admin } = setup();
    browser.addPress(DAILY, "a.com");
    browser.addPress(DAILY_OTHER, "a.com");
    admin.clearSession(DAILY);
    expect(browser.pressAllowed(DAILY, "a.com")).toBe(false);
    expect(browser.pressAllowed(DAILY_OTHER, "a.com")).toBe(true);
  });
});
