/**
 * 사이트 경험 기록 저장소 (T-1473 design §5 R-4 · S1~S7). 실제 임시 폴더에 쓴다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SiteExperienceStore } from "../../../src/platform/browser/site-experience-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { failFsCalls } from "../../helpers/fs-failure.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const NOW = new Date("2026-11-25T03:00:00.000Z");
let root: string;
let logger: InMemoryStructuredLogger;
const fileOf = (id: string) => path.join(root, id, "browser-sites.json");
const store = () => new SiteExperienceStore({ sitesFile: fileOf, logger, now: () => NOW });
const visit = { site: "a.com", window: "anonymous", outcome: { kind: "worked" } } as const;

beforeEach(() => {
  root = makeTempDir("sponge-site-exp-");
  logger = new InMemoryStructuredLogger();
  fs.mkdirSync(path.join(root, "p"), { recursive: true });
});
afterEach(() => cleanupDir(root));

describe("SiteExperienceStore", () => {
  it("S1 파일이 없으면 빈 기록", () => {
    expect(store().read("p")).toEqual({ version: 1, sites: [] });
  });

  it("S2 기록 뒤 읽기 — 왕복 일치, 임시 파일이 남지 않는다", () => {
    expect(store().record("p", visit)).toEqual({ ok: true });
    expect(store().read("p").sites).toEqual([{ site: "a.com", lastVisit: NOW.toISOString(), worked: { anonymous: NOW.toISOString() } }]);
    expect(fs.readdirSync(path.join(root, "p"))).toEqual(["browser-sites.json"]);
  });

  it("S3 깨진 파일은 읽을 때 빈 기록 (경고 로그)", () => {
    fs.writeFileSync(fileOf("p"), "{ not json");
    expect(store().read("p").sites).toEqual([]);
    expect(logger.snapshot().some((e) => e.event === "browser_sites.unreadable")).toBe(true);
    fs.writeFileSync(fileOf("p"), JSON.stringify({ version: 1, sites: [{ site: "a b", lastVisit: "x" }] }));
    expect(store().read("p").sites).toEqual([]);
  });

  it("S4 깨진 파일 상태에서 기록 → 옆으로 옮기고 그 방문 하나만 담은 새 파일", () => {
    fs.writeFileSync(fileOf("p"), "{ not json");
    expect(store().record("p", visit)).toEqual({ ok: true });
    expect(store().read("p").sites.map((s) => s.site)).toEqual(["a.com"]);
    expect(fs.readdirSync(path.join(root, "p")).some((f) => f.startsWith("browser-sites.json.corrupt-"))).toBe(true);
    expect(logger.snapshot().some((e) => e.event === "browser_sites.quarantined")).toBe(true);
  });

  it("S5 프로젝트 상태 폴더가 없으면 만들지 않고 실패 결과", () => {
    expect(store().record("gone", visit)).toEqual({ ok: false, reason: "no-project" });
    expect(fs.existsSync(path.join(root, "gone"))).toBe(false);
  });

  it("S6 쓰기 실패는 예외 없이 실패 결과, 기존 내용 보존", () => {
    store().record("p", visit);
    const before = fs.readFileSync(fileOf("p"), "utf-8");
    const write = failFsCalls(fs, "writeFileSync", (p) => path.dirname(p) === path.join(root, "p"));
    try {
      const out = store().record("p", { ...visit, site: "b.com" });
      expect(out.ok).toBe(false);
    } finally {
      write.restore();
    }
    expect(fs.readFileSync(fileOf("p"), "utf-8")).toBe(before);
  });

  it("S7 프로젝트마다 따로 — 섞이지 않는다", () => {
    fs.mkdirSync(path.join(root, "q"));
    store().record("p", visit);
    store().record("q", { ...visit, site: "b.com" });
    expect(store().read("p").sites.map((s) => s.site)).toEqual(["a.com"]);
    expect(store().read("q").sites.map((s) => s.site)).toEqual(["b.com"]);
  });

  it("저장 형식 밖의 호스트·신호는 적지 않는다(파일 전체가 깨지지 않게)", () => {
    expect(store().record("p", { ...visit, site: "a b.com" })).toEqual({ ok: false, reason: "invalid" });
    expect(store().record("p", { site: "a.com", window: "anonymous", outcome: { kind: "blocked", signal: "Page Text" } })).toEqual({ ok: false, reason: "invalid" });
    expect(fs.existsSync(fileOf("p"))).toBe(false);
  });
});
