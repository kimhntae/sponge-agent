/**
 * T-1737 — `profiles.json` 의 판 표지 `$version`: 읽기만, 없으면 1, 더 높으면 newer(읽기 전용).
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isNewerParse } from "../../../src/contracts/persisted-format.js";
import { parseProfileStateFile, profileStateFileFormat } from "../../../src/contracts/models/profile-state.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { ProfileStore } from "../../../src/platform/models/profile-store.js";
import { makeTempDir } from "../../helpers/temp-dir.js";

const STATE = { profileId: "anthropic:a", errorCount: 1, cooldownUntil: 5 };

describe("profiles.json 판 표지 (T-1737)", () => {
  it("T-1737 P1 표지 없는 지금 모양은 지도 그대로, newer 아님", () => {
    const file = { "anthropic:a": STATE };
    expect(profileStateFileFormat.parse(file)).toEqual({ ok: true, value: file });
  });

  it("T-1737 P2 $version:1 은 읽고, 결과 지도에 표지가 없다", () => {
    const read = profileStateFileFormat.parse({ $version: 1, "anthropic:a": STATE });
    expect(read).toEqual({ ok: true, value: { "anthropic:a": STATE } });
    expect(parseProfileStateFile({ $version: 1, "anthropic:a": STATE })).not.toHaveProperty("$version");
  });

  it("T-1737 P3 $version:2 는 판 newer", () => {
    const read = profileStateFileFormat.parse({ $version: 2, "anthropic:a": STATE });
    expect(isNewerParse(read) ? read.newer : undefined).toEqual({ kind: "version", found: 2, known: 1 });
  });

  it.each([[0], ["1"], [null]])("T-1737 P4 $version 이 %j 이면 깨짐(newer 아님)", (marker) => {
    const read = profileStateFileFormat.parse({ $version: marker, "anthropic:a": STATE });
    expect(read.ok).toBe(false);
    expect(isNewerParse(read)).toBe(false);
  });

  it("T-1737 P5 엔트리 하나가 틀리면 지금처럼 파일 단위 깨짐", () => {
    const read = profileStateFileFormat.parse({ "anthropic:a": STATE, "anthropic:b": { profileId: "b", errorCount: "2" } });
    expect(read.ok).toBe(false);
    expect(isNewerParse(read)).toBe(false);
  });

  it("T-1737 P6 엔트리 안의 모르는 칸은 지금처럼 통과한다(엔트리는 열린 모양 — T1357-05)", () => {
    const file = { $version: 1, "anthropic:a": { ...STATE, lastUsedAt: 9 } };
    expect(profileStateFileFormat.parse(file)).toEqual({ ok: true, value: { "anthropic:a": { ...STATE, lastUsedAt: 9 } } });
  });
});

describe("ProfileStore — 판 표지 (T-1737)", () => {
  const storeAt = (content: unknown) => {
    const dir = makeTempDir("sponge-profile-version-");
    const storePath = path.join(dir, "profiles.json");
    fs.writeFileSync(storePath, JSON.stringify(content));
    const logger = new InMemoryStructuredLogger();
    return { dir, storePath, logger, store: new ProfileStore(storePath, { cacheTtlMs: 0, logger }) };
  };

  it("T-1737 P7 더 새 판 파일에는 쓰지 않고 옮기지 않는다", async () => {
    const { dir, storePath, logger, store } = storeAt({ $version: 2, "anthropic:a": STATE });
    const before = fs.readFileSync(storePath, "utf-8");
    store.markFailure("anthropic:a", "unknown");
    await vi.waitFor(() => expect(store.getWriteErrorCount()).toBe(1));
    expect(logger.snapshot().map((e) => e.event)).toContain("profile-store.write_refused");
    expect(fs.readFileSync(storePath, "utf-8")).toBe(before);
    expect(fs.readdirSync(dir).filter((name) => name.includes(".corrupt-"))).toEqual([]);
  });

  it("T-1737 P8 표지 없는 파일은 쿨다운을 지키며 다시 쓰고, 표지를 쓰지 않는다", async () => {
    const { storePath, store } = storeAt({ "anthropic:a": STATE, "anthropic:b": { profileId: "anthropic:b", errorCount: 0 } });
    store.markFailure("anthropic:b", "unknown");
    await vi.waitFor(() => {
      const written = JSON.parse(fs.readFileSync(storePath, "utf-8")) as Record<string, unknown>;
      expect(written["anthropic:b"]).toMatchObject({ errorCount: 1 });
    });
    const written = JSON.parse(fs.readFileSync(storePath, "utf-8")) as Record<string, unknown>;
    expect(written["anthropic:a"]).toEqual(STATE);
    expect(written).not.toHaveProperty("$version");
  });
});

describe("표지 없는 지금 profiles.json 은 정상이다 (T-1766)", () => {
  it("T-1766 RG-4 표지 없는 지도와 빈 지도", () => {
    for (const raw of [{ "anthropic:a": STATE }, {}]) {
      expect(profileStateFileFormat.parse(raw)).toStrictEqual({ ok: true, value: raw });
    }
  });
});
