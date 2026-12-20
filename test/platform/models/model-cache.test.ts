import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCachedAnthropicProfiles, readModelCache, readModelCacheFor } from "../../../src/platform/models/model-cache.js";

describe("readCachedAnthropicProfiles", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "model-cache-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("파일이 없으면 빈 배열", () => {
    expect(readCachedAnthropicProfiles(join(dir, "none.json"))).toEqual([]);
  });

  it("손상된 JSON이면 빈 배열", async () => {
    const p = join(dir, "c.json");
    await writeFile(p, "{not json");
    expect(readCachedAnthropicProfiles(p)).toEqual([]);
  });

  it("anthropic 항목만, 형식이 맞는 모델 ID만 돌려준다 (TTL 만료와 무관)", async () => {
    const p = join(dir, "c.json");
    await writeFile(p, JSON.stringify({
      fetchedAt: 0,
      profiles: [
        { profileId: "claude-sonnet-5-5", provider: "anthropic", model: "claude-sonnet-5-5", isDefault: false },
        { profileId: "gpt-4o", provider: "openai", model: "gpt-4o", isDefault: false },
        { profileId: "x", provider: "anthropic", model: "claude-sonnet; rm -rf /", isDefault: false },
        { profileId: "y", provider: "anthropic", model: 5, isDefault: false },
        null,
      ],
    }));
    expect(readCachedAnthropicProfiles(p).map((m) => m.model)).toEqual(["claude-sonnet-5-5"]);
  });
});

describe("readModelCache — T-555 D3 경계 검사", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "model-cache-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const GOOD = { profileId: "claude-haiku-5-5", provider: "anthropic", model: "claude-haiku-5-5", isDefault: false };

  it("T555-D3-04 바깥 모양이 틀린 파일은 손상 JSON 과 같은 반환", async () => {
    const corrupt = join(dir, "corrupt.json");
    await writeFile(corrupt, "{not json");
    for (const body of [{ fetchedAt: 0, profiles: {} }, { fetchedAt: "0", profiles: [GOOD] }, [GOOD]]) {
      const p = join(dir, "c.json");
      await writeFile(p, JSON.stringify(body));
      expect(readModelCache(p), JSON.stringify(body)).toBe(readModelCache(corrupt));
      expect(readCachedAnthropicProfiles(p)).toEqual([]);
    }
  });

  it("T555-D3-05 모양이 틀린 항목은 나타나지 않고 나머지는 나타난다", async () => {
    const p = join(dir, "c.json");
    const { isDefault: _drop, ...noDefault } = { ...GOOD, profileId: "x", model: "claude-opus-5-5" };
    await writeFile(p, JSON.stringify({ fetchedAt: 0, profiles: [GOOD, noDefault] }));
    expect(readModelCache(p)?.profiles.map((m) => m.profileId)).toEqual(["claude-haiku-5-5"]);
    expect(readCachedAnthropicProfiles(p).map((m) => m.model)).toEqual(["claude-haiku-5-5"]);
  });
});

describe("readModelCacheFor — 목록을 만든 업체와 지금 켜진 업체의 대조 (T-2121)", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "model-cache-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const A = { profileId: "a1", provider: "a", model: "a1", isDefault: false };
  const read = async (stored: string[], enabled: string[]) => {
    const p = join(dir, "c.json");
    await writeFile(p, JSON.stringify({ fetchedAt: 1, profiles: [A], providers: stored }));
    return readModelCacheFor(p, enabled);
  };

  it("T-2121 C03 순서·중복만 다르면 같은 업체다", async () => {
    for (const [stored, enabled] of [
      [["a", "b"], ["a", "b"]],
      [["a", "b"], ["b", "a"]],
      [["a", "b"], ["a", "b", "a"]],
      [["a", "a", "b"], ["a", "b"]],
    ] as const) {
      expect((await read([...stored], [...enabled]))?.profiles, `${stored} / ${enabled}`).toEqual([A]);
    }
  });

  it("T-2121 C04 더 켜거나 끄거나 바꾸면 null", async () => {
    for (const [stored, enabled] of [
      [["a"], ["a", "b"]],
      [["a", "b"], ["a"]],
      [["a"], ["b"]],
      [["a"], []],
    ] as const) {
      expect(await read([...stored], [...enabled]), `${stored} / ${enabled}`).toBeNull();
    }
  });

  it("T-2121 C05 항목이 하나도 없는 업체도 적힌 이름으로 대조한다", async () => {
    expect((await read(["a", "local"], ["a", "local"]))?.profiles).toEqual([A]);
  });
});
