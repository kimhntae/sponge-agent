import { describe, expect, it } from "vitest";
import { createClaimGatewayHold } from "../../../../src/adapters/channels/cli/claim-gateway-hold.js";
import type { OwnerClaimPause } from "../../../../src/core/setup/run-mode.js";

/** 손으로 푸는 promise. */
function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

/** 포트 호출을 순서대로 적는 가짜. pause 결과는 차례로 쓰고, 붙잡을 수도 있다. */
function fakePort(results: OwnerClaimPause[] = [{ status: "stopped", pid: 7 }]) {
  const calls: string[] = [];
  let index = 0;
  let gate: Promise<void> | undefined;
  return {
    calls,
    holdPause: () => {
      const d = deferred<void>();
      gate = d.promise;
      return d.resolve;
    },
    port: {
      pauseForOwnerClaim: async (): Promise<OwnerClaimPause> => {
        calls.push("pause");
        if (gate !== undefined) await gate;
        const result = results[Math.min(index, results.length - 1)] ?? { status: "not-running" };
        index += 1;
        calls.push("pause-done");
        return result;
      },
      resumeAfterOwnerClaim: async () => {
        calls.push("resume");
      },
    },
  };
}

describe("createClaimGatewayHold (T-1847)", () => {
  it("H1 T-1847 같은 보유 동안 pause 를 두 번 불러도 포트는 한 번이고 결과가 같다", async () => {
    const f = fakePort();
    const hold = createClaimGatewayHold(f.port);
    const first = hold.pause();
    const second = hold.pause();
    const third = await first.then(() => hold.pause());
    expect(await first).toEqual({ status: "stopped", pid: 7 });
    expect(await second).toEqual(await first);
    expect(third).toEqual(await first);
    expect(f.calls.filter((c) => c === "pause")).toHaveLength(1);
  });

  it("H2 T-1847 stuck 이면 보유하지 않아 다시 부른 pause 가 포트에 다시 묻는다", async () => {
    const f = fakePort([{ status: "stuck", pid: 7, detail: "x" }, { status: "stopped", pid: 7 }]);
    const hold = createClaimGatewayHold(f.port);
    expect((await hold.pause()).status).toBe("stuck");
    expect(await hold.pause()).toEqual({ status: "stopped", pid: 7 });
    expect(f.calls.filter((c) => c === "pause")).toHaveLength(2);
  });

  it("H3 T-1847 not-running 뒤의 resume 은 포트를 부르지 않는다", async () => {
    const f = fakePort([{ status: "not-running" }]);
    const hold = createClaimGatewayHold(f.port);
    await hold.pause();
    await hold.resume();
    expect(f.calls).not.toContain("resume");
  });

  it("H4 T-1847 claim 시도가 끝나기 전에는 Gateway 를 다시 켜지 않는다", async () => {
    const f = fakePort();
    const hold = createClaimGatewayHold(f.port);
    await hold.pause();
    const claimEnd = deferred<void>();
    const resumed = hold.resume(() => claimEnd.promise);
    await flush();
    expect(f.calls).not.toContain("resume");
    claimEnd.resolve();
    await resumed;
    expect(f.calls.filter((c) => c === "resume")).toHaveLength(1);
  });

  it("H5 T-1847 pause 가 끝나기 전에 부른 resume 은 pause 뒤에 돈다", async () => {
    const f = fakePort();
    const release = f.holdPause();
    const hold = createClaimGatewayHold(f.port);
    const paused = hold.pause();
    await flush();
    const resumed = hold.resume();
    await flush();
    expect(f.calls).not.toContain("resume");
    release();
    await paused;
    await resumed;
    expect(f.calls).toEqual(["pause", "pause-done", "resume"]);
  });

  it("H6 T-1847 resume 을 두 번 불러도 포트는 한 번이고 같은 promise 다", async () => {
    const f = fakePort();
    const hold = createClaimGatewayHold(f.port);
    await hold.pause();
    const first = hold.resume();
    const second = hold.resume();
    expect(second).toBe(first);
    await first;
    expect(f.calls.filter((c) => c === "resume")).toHaveLength(1);
  });

  it("H7 T-1847 pause 없이 부른 resume 은 포트를 부르지 않고 바로 끝난다", async () => {
    const f = fakePort();
    const hold = createClaimGatewayHold(f.port);
    await hold.resume();
    expect(f.calls).toEqual([]);
  });

  it("H8 T-1847 settled 는 스텝이 들어와 있는 동안 그 resume 이 끝날 때까지 기다린다", async () => {
    const f = fakePort();
    const hold = createClaimGatewayHold(f.port);
    hold.enter();
    await hold.pause();
    let settled = false;
    const waiting = hold.settled().then(() => {
      settled = true;
    });
    await flush();
    expect(settled).toBe(false);
    await hold.resume();
    await waiting;
    expect(f.calls).toEqual(["pause", "pause-done", "resume"]);
    expect(settled).toBe(true);
  });

  it("H9 T-1847 다시 들어온 스텝의 pause 는 앞 resume 이 끝난 뒤 포트에 묻는다", async () => {
    const f = fakePort();
    const hold = createClaimGatewayHold(f.port);
    await hold.pause();
    const claimEnd = deferred<void>();
    void hold.resume(() => claimEnd.promise);
    const again = hold.pause();
    await flush();
    expect(f.calls.filter((c) => c === "pause")).toHaveLength(1);
    claimEnd.resolve();
    await again;
    expect(f.calls).toEqual(["pause", "pause-done", "resume", "pause", "pause-done"]);
  });
});
