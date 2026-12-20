// T-2119 — setup 의 키 확인은 모델 목록 조회의 실패 이유로만 판정한다. 업체가 키를 거절한 `auth` 만 거절이고, 403 은 아니다(T-2125).
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ListFailure, ListModelsInput } from "../../../src/adapters/providers/_common/list-models.js";
import { PROVIDER_DESCRIPTORS } from "../../../src/contracts/providers/descriptor.js";

const state = vi.hoisted(() => ({ failure: undefined as unknown, throws: false, keys: [] as string[] }));

const fakeList = async (input: ListModelsInput) => {
  state.keys.push(input.apiKey);
  if (state.throws) throw new Error(`unexpected ${input.apiKey}`);
  if (state.failure !== undefined) {
    input.onFailure?.(state.failure as ListFailure);
    return input.fallback;
  }
  return [{ profileId: "m", provider: input.providerId, model: "m", isDefault: false }];
};
vi.mock("../../../src/adapters/providers/anthropic/models.js", () => ({ listAnthropicModels: fakeList }));
vi.mock("../../../src/adapters/providers/openai/models.js", () => ({ listOpenAIModels: fakeList }));
vi.mock("../../../src/adapters/providers/openai-responses/models.js", () => ({ listOpenAIResponsesModels: fakeList }));
vi.mock("../../../src/adapters/providers/gemini/models.js", () => ({ listGeminiModels: fakeList }));

const { checkProviderKey } = await import("../../../src/app/bootstrap/model-selection.js");

const KEY = "FAKE-T2119-canary";
const LIVE = ["anthropic", "openai", "google"] as const;

beforeEach(() => {
  state.failure = undefined;
  state.throws = false;
  state.keys = [];
});

describe("checkProviderKey (T-2119)", () => {
  it("P1 목록을 받으면 accepted, auth 실패면 rejected 이고 넣은 키로 묻는다", async () => {
    for (const provider of LIVE) {
      state.failure = undefined;
      expect(await checkProviderKey({ provider, apiKey: KEY })).toBe("accepted");
      state.failure = { reason: "auth", status: 401 };
      expect(await checkProviderKey({ provider, apiKey: KEY })).toBe("rejected");
    }
    expect(state.keys).toEqual(Array.from({ length: 6 }, () => KEY));
  });

  it("K1 권한 부족(403)은 틀린 키라는 답이 아니라 unconfirmed 다 (T-2125)", async () => {
    state.failure = { reason: "auth", status: 403 };
    for (const provider of LIVE) expect(await checkProviderKey({ provider, apiKey: KEY }), provider).toBe("unconfirmed");
  });

  it("K2 400 으로 오는 틀린 키(Google 의 API_KEY_INVALID)는 rejected 다 (T-2125)", async () => {
    state.failure = { reason: "auth", status: 400 };
    for (const provider of LIVE) expect(await checkProviderKey({ provider, apiKey: KEY }), provider).toBe("rejected");
  });

  it.each(["network", "timeout", "http", "parse", "empty"])("P2 %s 실패는 unconfirmed 다", async (reason) => {
    state.failure = { reason };
    expect(await checkProviderKey({ provider: "anthropic", apiKey: KEY })).toBe("unconfirmed");
  });

  it("P3 목록을 실시간으로 받지 않는 키 업체는 묻지 않고 unconfirmed 다", async () => {
    const fetched = vi.spyOn(globalThis, "fetch");
    try {
      const unlisted = PROVIDER_DESCRIPTORS.filter((d) => d.keyEnvName !== null && d.modelListing === "static");
      expect(unlisted.length).toBeGreaterThan(0);
      for (const { id } of unlisted) expect(await checkProviderKey({ provider: id, apiKey: KEY }), id).toBe("unconfirmed");
      expect(state.keys).toEqual([]);
      expect(fetched).not.toHaveBeenCalled();
    } finally {
      fetched.mockRestore();
    }
  });

  it("P4·P5 예상 밖 오류에도 던지지 않고 unconfirmed 이며, 어디에도 쓰지 않는다", async () => {
    const written: string[] = [];
    const spies = [process.stdout, process.stderr].map((stream) =>
      vi.spyOn(stream, "write").mockImplementation((chunk) => (written.push(String(chunk)), true)),
    );
    try {
      state.throws = true;
      expect(await checkProviderKey({ provider: "anthropic", apiKey: KEY })).toBe("unconfirmed");
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(written.join("")).not.toContain(KEY);
  });

  it("K4 403 일 때도 넣은 키로 묻고, 그 키를 어디에도 쓰지 않는다 (T-2125)", async () => {
    const written: string[] = [];
    const spies = [process.stdout, process.stderr].map((stream) =>
      vi.spyOn(stream, "write").mockImplementation((chunk) => (written.push(String(chunk)), true)),
    );
    try {
      state.failure = { reason: "auth", status: 403 };
      await checkProviderKey({ provider: "openai", apiKey: KEY });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(state.keys).toEqual([KEY]);
    expect(written.join("")).not.toContain(KEY);
  });
});
