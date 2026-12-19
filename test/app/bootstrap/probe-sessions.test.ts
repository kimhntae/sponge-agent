import { describe, expect, it, vi } from "vitest";
import { createProbeSessions } from "../../../src/app/bootstrap/probe-sessions.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";

const key = normalizeStoreSessionKey("project:a:main");

describe("createProbeSessions", () => {
  it("marks the key only while a probe run is in progress and clears it on failure", async () => {
    const probes = createProbeSessions();
    expect(probes.isProbing(key)).toBe(false);
    await expect(
      probes.run(key, undefined, async () => {
        expect(probes.isProbing(key)).toBe(true);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(probes.isProbing(key)).toBe(false);
  });

  it("keeps the mark until the last overlapping probe ends", async () => {
    const probes = createProbeSessions();
    let release!: () => void;
    const first = probes.run(key, undefined, () => new Promise<void>((resolve) => (release = resolve)));
    await probes.run(key, undefined, async () => undefined);
    expect(probes.isProbing(key)).toBe(true);
    release();
    await first;
    expect(probes.isProbing(key)).toBe(false);
  });

  it("withholds the approval function during a probe and forwards denials to running probes only", async () => {
    const probes = createProbeSessions();
    const approval = vi.fn();
    const sink = vi.fn();
    expect(probes.approvalUnlessProbe(key, approval)).toBe(approval);
    await probes.run(key, sink, async () => {
      expect(probes.approvalUnlessProbe(key, approval)).toBeUndefined();
      probes.denialForwarder(key)({ name: "x" } as never, { reason: "r" } as never);
    });
    expect(sink).toHaveBeenCalledTimes(1);
    probes.denialForwarder(key)({ name: "x" } as never, { reason: "r" } as never);
    expect(sink).toHaveBeenCalledTimes(1);
  });
});
