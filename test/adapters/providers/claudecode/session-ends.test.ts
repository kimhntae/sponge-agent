import { describe, expect, it, vi } from "vitest";
import { ClaudeCodeSessionEnds, type CliSessionOwner } from "../../../../src/adapters/providers/claudecode/session-ends.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";

// T-1878 — 조립이 Gateway 마다 하나 만드는 허브. 세션 끝·종료를 등록된 claudecode 실행기 모두에 전한다.

const KEY = normalizeStoreSessionKey("project:news:cli:main");

function owner(over: Partial<CliSessionOwner> = {}): CliSessionOwner & { endSession: ReturnType<typeof vi.fn>; endAll: ReturnType<typeof vi.fn> } {
  return {
    endSession: vi.fn(over.endSession ?? (async () => undefined)),
    endAll: vi.fn(over.endAll ?? (async () => undefined)),
  };
}

describe("ClaudeCodeSessionEnds (T-1878)", () => {
  it("C1 등록된 실행기 모두에 그 키의 끝을 한 번씩 전한다", async () => {
    const hub = new ClaudeCodeSessionEnds();
    const a = owner();
    const b = owner();
    hub.register(a);
    hub.register(b);
    await hub.endSession(KEY);
    expect(a.endSession).toHaveBeenCalledTimes(1);
    expect(a.endSession).toHaveBeenCalledWith(KEY);
    expect(b.endSession).toHaveBeenCalledWith(KEY);
    expect(a.endAll).not.toHaveBeenCalled();
  });

  it("C2 endAll 은 모두에 한 번씩, 아무도 등록하지 않았으면 그냥 끝난다", async () => {
    await expect(new ClaudeCodeSessionEnds().endAll()).resolves.toBeUndefined();
    const hub = new ClaudeCodeSessionEnds();
    const a = owner();
    const b = owner();
    hub.register(a);
    hub.register(b);
    await hub.endAll();
    expect(a.endAll).toHaveBeenCalledTimes(1);
    expect(b.endAll).toHaveBeenCalledTimes(1);
  });

  it("C3 한 실행기가 reject·throw 해도 다른 실행기는 불리고 허브는 resolve 하며 경고 한 줄을 남긴다", async () => {
    const logger = new InMemoryStructuredLogger();
    const hub = new ClaudeCodeSessionEnds({ logger });
    const rejecting = owner({ endSession: () => Promise.reject(new Error("boom")) });
    const throwing = owner({
      endAll: () => {
        throw new Error("sync");
      },
    });
    const fine = owner();
    hub.register(rejecting);
    hub.register(throwing);
    hub.register(fine);
    await expect(hub.endSession(KEY)).resolves.toBeUndefined();
    await expect(hub.endAll()).resolves.toBeUndefined();
    expect(fine.endSession).toHaveBeenCalledTimes(1);
    expect(fine.endAll).toHaveBeenCalledTimes(1);
    const warns = logger.snapshot().filter((e) => e.event === "claudecode.session.end_failed");
    expect(warns).toEqual([
      expect.objectContaining({ level: "warn", reason: "session-end", error: "boom" }),
      expect.objectContaining({ level: "warn", reason: "shutdown", error: "sync" }),
    ]);
  });
});
