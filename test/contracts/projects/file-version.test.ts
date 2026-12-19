/**
 * T-1627 — `projects.json`·`project.json` had no format version. They now read one (absent = 1): a higher version is a
 * newer build's file (read-only), not a broken one, even when it also carries a value this build does not know.
 */
import { describe, expect, it } from "vitest";
import { validateProjectManifest } from "../../../src/contracts/projects/manifest.js";
import { validateProjectRegistry } from "../../../src/contracts/projects/registry.js";
import { createManifest } from "../../../src/platform/projects/templates.js";

const registry = { projects: { daily: { dir: "/x/daily" } }, lastProject: { "cli:default": "daily" } };

describe("T-1627 projects.json version", () => {
  it("FV-1 version 없음·1 은 지금처럼 읽힌다", () => {
    expect(validateProjectRegistry(registry)).toEqual({ ok: true, value: registry, invalidEntries: [] });
    const v1 = { version: 1, ...registry };
    expect(validateProjectRegistry(v1)).toEqual({ ok: true, value: v1, invalidEntries: [] });
  });

  it("FV-2 version 2 는 깨짐이 아니라 더 새 파일 — 읽을 수 있는 것이 없다", () => {
    const read = validateProjectRegistry({ version: 2, ...registry });
    expect(read).toMatchObject({ ok: false, newer: { kind: "version", found: 2, known: 1 } });
  });
});

describe("T-1627 project.json version", () => {
  const manifest = createManifest({ name: "daily" });

  it("FV-3 version 없음·1 은 지금처럼 읽힌다", () => {
    expect(validateProjectManifest(manifest)).toEqual({ ok: true, value: manifest });
    expect(validateProjectManifest({ ...manifest, version: 1 })).toEqual({ ok: true, value: { ...manifest, version: 1 } });
  });

  it("FV-4 version 2 에 모르는 grant mode 가 있어도 깨짐이 아니라 더 새 파일", () => {
    const read = validateProjectManifest({ ...manifest, version: 2, grants: [{ path: "/x", mode: "execute", grantedAt: "2026-11-26T00:00:00Z", via: "cli" }] });
    expect(read).toMatchObject({ ok: false, newer: { kind: "version", found: 2, known: 1 } });
  });

  it("FV-5 version 1 에 모르는 grant mode 는 지금처럼 깨짐 — 판을 올리지 않은 값은 더 새 파일이 아니다", () => {
    const read = validateProjectManifest({ ...manifest, grants: [{ path: "/x", mode: "execute", grantedAt: "2026-11-26T00:00:00Z", via: "cli" }] });
    expect(read.ok).toBe(false);
    expect(read).not.toHaveProperty("newer");
  });

  it("FV-6 이 빌드가 만든 project.json 에는 version 칸이 없다 (쓰지 않는다)", () => {
    expect(manifest).not.toHaveProperty("version");
  });
});

describe("표지 없는 지금 파일은 정상이다 (T-1766)", () => {
  it("T-1766 RG-1 표지 없는 registry — readOnly 없이 그대로 읽힌다", () => {
    expect(validateProjectRegistry(registry)).toStrictEqual({ ok: true, value: registry, invalidEntries: [] });
  });

  it("T-1766 RG-2 표지 없는 manifest — readOnly 없이 그대로 읽힌다", () => {
    const manifest = createManifest({ name: "daily" });
    expect(validateProjectManifest(manifest)).toStrictEqual({ ok: true, value: manifest });
  });
});
