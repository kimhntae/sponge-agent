// T-2430 G1~G4·G7 — 도는 중에 바뀐 키: 다음 시도가 새 키로 만든 실행기를 쓰고, 흐르던 답은 옛 실행기로 끝난다.
import { describe, expect, it, vi } from "vitest";
import { liveKeyExecutor } from "../../../src/app/bootstrap/live-key-executor.js";
import type { AttemptInput, AttemptExecutor } from "../../../src/contracts/execution.js";
import { ProviderAuthError } from "../../../src/contracts/providers/auth-failure.js";
import type { ProviderCredential } from "../../../src/contracts/providers/descriptor.js";
import { KEY_UNREADABLE, ProviderKeyUnreadableError } from "../../../src/contracts/providers/key-unreadable.js";

const INPUT = {} as unknown as AttemptInput;

function setup(first: ProviderCredential | undefined) {
  let key = first;
  const create = vi.fn((value: string): AttemptExecutor => async () => ({ assistantText: value }));
  const execute = liveKeyExecutor({ provider: "Anthropic", currentKey: async () => key, create });
  return { execute, create, setKey: (next: ProviderCredential | undefined) => (key = next) };
}

describe("liveKeyExecutor (T-2430)", () => {
  it("G1·G2 같은 키면 실행기 하나, 바뀌면 다음 시도부터 새 실행기", async () => {
    const h = setup("k1");
    expect((await h.execute(INPUT)).assistantText).toBe("k1");
    await h.execute(INPUT);
    expect(h.create).toHaveBeenCalledTimes(1);
    h.setKey("k2");
    expect((await h.execute(INPUT)).assistantText).toBe("k2");
    expect(h.create).toHaveBeenCalledTimes(2);
  });

  it("G3 답이 흐르는 중에 바뀌면 그 답은 옛 실행기로 끝난다", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let key = "k1";
    const execute = liveKeyExecutor({
      provider: "Anthropic",
      currentKey: async () => key,
      create: (value) => async () => {
        if (value === "k1") await gate;
        return { assistantText: value };
      },
    });
    const running = execute(INPUT);
    await Promise.resolve();
    await Promise.resolve();
    key = "k2";
    expect((await execute(INPUT)).assistantText).toBe("k2");
    release();
    expect((await running).assistantText).toBe("k1");
  });

  it("G5·G7 못 읽으면 실행기를 만들지 않고 던지고, 읽히면 바로 돈다", async () => {
    const h = setup(KEY_UNREADABLE);
    await expect(h.execute(INPUT)).rejects.toBeInstanceOf(ProviderKeyUnreadableError);
    expect(h.create).not.toHaveBeenCalled();
    h.setKey("k1");
    expect((await h.execute(INPUT)).assistantText).toBe("k1");
    h.setKey(undefined);
    await expect(h.execute(INPUT)).rejects.toBeInstanceOf(ProviderAuthError);
  });
});
