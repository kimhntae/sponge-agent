import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildCandidateChain } from "../../../src/core/models/candidate-chain.js";
import { ProfileStore } from "../../../src/platform/models/profile-store.js";
import { makeTempDir } from "../../helpers/temp-dir.js";

// Real ProfileStore + real buildCandidateChain, the way `executeRun` combines them. The runtime
// tests use a fake store that returns the received order, which cannot see a re-sort here (T-1352).
const LIST = ["cc-haiku", "cc-sonnet", "cc-opus"];
const FALLBACKS = ["cc-sonnet"];

type TestStore = ProfileStore & { readonly filePath: string };

function makeStore(): TestStore {
  const dir = makeTempDir("sponge-fallback-order-");
  const storePath = path.join(dir, "profiles.json");
  return Object.assign(new ProfileStore(storePath, { cacheTtlMs: 0 }), { filePath: storePath });
}

/** A success on a fresh profile leaves its in-memory state at the default, so the write is awaited on the file. */
async function markSucceededAndWait(store: TestStore, id: string): Promise<void> {
  store.markSucceeded(id);
  await vi.waitFor(() => {
    const data = JSON.parse(fs.readFileSync(store.filePath, "utf-8")) as Record<string, unknown>;
    expect(data[id]).toBeDefined();
  });
}

function attemptOrder(store: ProfileStore, opts?: { pinDuringCooldown?: boolean }): string[] {
  const chain = buildCandidateChain("cc-haiku", LIST, undefined, FALLBACKS);
  return store.sortByAvailability(chain, "cc-haiku", opts);
}

describe("T-1352 models.fallbacks 선언 순서", () => {
  it("I1 이력이 없으면 [고른 모델, fallbacks, 목록 나머지]", () => {
    expect(attemptOrder(makeStore())).toEqual(["cc-haiku", "cc-sonnet", "cc-opus"]);
  });

  it("I2 fallback 을 한 번 쓴 뒤에도 같은 순서", async () => {
    const store = makeStore();
    await markSucceededAndWait(store, "cc-sonnet");
    expect(attemptOrder(store)).toEqual(["cc-haiku", "cc-sonnet", "cc-opus"]);
  });

  it("I3 그 뒤 목록 나머지를 써도 같은 순서", async () => {
    const store = makeStore();
    await markSucceededAndWait(store, "cc-sonnet");
    await markSucceededAndWait(store, "cc-opus");
    expect(attemptOrder(store)).toEqual(["cc-haiku", "cc-sonnet", "cc-opus"]);
  });

  it("I4 기본 모델이 쿨다운이어서 양보해도 첫 시도가 선언 순서로 정해진다", async () => {
    const store = makeStore();
    await markSucceededAndWait(store, "cc-sonnet");
    store.markFailure("cc-haiku", "unknown");
    await vi.waitFor(() => expect(store.isAvailable("cc-haiku")).toBe(false));
    expect(attemptOrder(store, { pinDuringCooldown: false })).toEqual([
      "cc-sonnet",
      "cc-opus",
      "cc-haiku",
    ]);
  });
});
