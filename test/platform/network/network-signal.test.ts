// T-1974 — "그 시각 뒤에 네트워크가 돌아왔다"는 근거. 주소 목록·시계·깨어남을 모두 주입하고, 바깥으로 아무것도 보내지 않는다.
import dns from "node:dns";
import net from "node:net";
import type os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNetworkSignal } from "../../../src/platform/network/network-signal.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const SEC = 1_000;
const T0 = 1_800_000_000_000;

type Interfaces = NodeJS.Dict<os.NetworkInterfaceInfo[]>;
const address = (ip: string, internal = false): os.NetworkInterfaceInfo =>
  ({ address: ip, netmask: "", family: ip.includes(":") ? "IPv6" : "IPv4", mac: "", internal, cidr: null, scopeid: 0 }) as os.NetworkInterfaceInfo;
const LOOPBACK: Interfaces = { lo0: [address("127.0.0.1", true), address("::1", true)] };
const ONLINE: Interfaces = { ...LOOPBACK, en0: [address("192.168.0.10")] };

function setup(initial: Interfaces = ONLINE) {
  let at = T0;
  let interfaces = initial;
  let readError: Error | undefined;
  let wokeAt: number | undefined;
  const logger = new InMemoryStructuredLogger();
  const signal = createNetworkSignal({
    nowMs: () => at,
    readInterfaces: () => {
      if (readError) throw readError;
      return interfaces;
    },
    wake: { awakeSinceWakeMs: () => (wokeAt === undefined ? Infinity : at - wokeAt) },
    logger,
  });
  return {
    signal,
    logger,
    pass: (ms: number) => void (at += ms),
    see: (next: Interfaces) => void (interfaces = next),
    breakListing: () => void (readError = new Error("EPERM")),
    wake: () => void (wokeAt = at),
  };
}

let outgoing: Array<ReturnType<typeof vi.spyOn>>;
beforeEach(() => {
  outgoing = [vi.spyOn(globalThis, "fetch"), vi.spyOn(dns, "lookup"), vi.spyOn(net, "connect")] as never;
});
afterEach(() => {
  for (const spy of outgoing) {
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  }
});

describe("네트워크 복귀 신호 (T-1974)", () => {
  it("N1 바깥에 닿은 일은 실패 뒤의 것만 근거다", () => {
    const t = setup();
    t.signal.noteReached();
    t.pass(SEC);
    expect(t.signal.backSince(T0 + SEC)).toBe(false);
    t.pass(SEC);
    t.signal.noteReached();
    expect(t.signal.backSince(T0 + SEC)).toBe(true);
  });

  it("N2 주소가 내내 있었을 뿐이면 근거가 아니다", () => {
    const t = setup();
    expect(t.signal.backSince(T0)).toBe(false);
    t.pass(60 * SEC);
    expect(t.signal.backSince(T0)).toBe(false);
  });

  it("N3 없던 주소가 생기면 돌아온 것이다", () => {
    const t = setup();
    t.pass(10 * SEC);
    t.see(LOOPBACK);
    expect(t.signal.backSince(T0)).toBe(false);
    t.pass(10 * SEC);
    t.see(ONLINE);
    expect(t.signal.backSince(T0)).toBe(true);
  });

  it("N4 있던 주소가 사라지면 근거가 아니다", () => {
    const t = setup();
    expect(t.signal.backSince(T0)).toBe(false);
    t.pass(10 * SEC);
    t.see(LOOPBACK);
    expect(t.signal.backSince(T0)).toBe(false);
  });

  it.each<[string, string, boolean?]>([
    ["lo", "127.0.0.1", true],
    ["en0", "169.254.10.2"],
    ["en0", "fe80::1"],
    ["utun3", "10.8.0.2"],
    ["docker0", "172.17.0.1"],
    ["veth12ab", "172.17.0.2"],
    ["bridge0", "192.168.64.1"],
    ["tailscale0", "100.64.0.1"],
    ["wg0", "10.0.0.2"],
  ])("N5 %s 에 %s 만 생긴 것은 주소로 치지 않는다", (name, ip, internal) => {
    const t = setup(LOOPBACK);
    expect(t.signal.backSince(T0)).toBe(false);
    t.pass(10 * SEC);
    t.see({ ...LOOPBACK, [name]: [address(ip, internal)] });
    expect(t.signal.backSince(T0)).toBe(false);
  });

  it("N6 실패 뒤에 깨어나 90초가 지났을 때 주소가 있으면 근거, 없으면 아니다", () => {
    for (const [interfaces, back] of [[ONLINE, true], [LOOPBACK, false]] as const) {
      const t = setup();
      t.pass(3_600 * SEC);
      t.wake();
      t.see(interfaces);
      t.pass(90 * SEC - 1);
      expect(t.signal.backSince(T0)).toBe(false);
      t.pass(1);
      expect(t.signal.backSince(T0)).toBe(back);
    }
  });

  it("N7 주소 목록을 못 읽으면 던지지 않고 근거로 쓰지 않으며, 바깥에 닿은 일은 여전히 근거다", () => {
    const t = setup();
    t.breakListing();
    t.wake();
    t.pass(90 * SEC);
    expect(t.signal.backSince(T0)).toBe(false);
    expect(t.signal.backSince(T0)).toBe(false);
    expect(t.logger.snapshot().filter((e) => e.event === "network.addresses.unreadable")).toHaveLength(1);
    t.signal.noteReached();
    expect(t.signal.backSince(T0)).toBe(true);
  });

  it("N8 실패한 순간에 한 번 물었으면, 그다음 물음 전에 돌아온 주소도 안다", () => {
    const t = setup(LOOPBACK);
    expect(t.signal.backSince(T0)).toBe(false);
    t.see(ONLINE);
    t.pass(10 * SEC);
    expect(t.signal.backSince(T0)).toBe(true);
  });

  it("N9 잠이 끊은 호출의 실패가 깬 직후에 도착해도, 깬 지 90초 뒤에는 돌아온 것이다", () => {
    const t = setup();
    t.wake();
    t.pass(2 * SEC);
    const failedAt = T0 + 2 * SEC;
    expect(t.signal.backSince(failedAt)).toBe(false);
    t.pass(88 * SEC);
    expect(t.signal.backSince(failedAt)).toBe(true);
    // 깬 지 한참 뒤의 실패는 그 깨어남으로 설명되지 않는다.
    t.pass(60 * SEC);
    expect(t.signal.backSince(T0 + 150 * SEC)).toBe(false);
  });
});
