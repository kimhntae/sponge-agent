/**
 * 차단 주소 정책 — 대표값·경계값 표. 빠진 범위는 SSRF 구멍(I1), 넘친 범위는 과잉 차단(I2)이다.
 */
import { describe, expect, it } from "vitest";
import { isBlockedAddress } from "../../../src/core/security/ip-policy.js";

describe("isBlockedAddress", () => {
  it.each([
    "0.0.0.0",
    "10.0.0.1",
    "100.64.0.1",
    "100.127.255.255",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.19.255.255",
    "224.0.0.1",
    "239.255.255.255",
    "240.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "fc00::1",
    "fd12::1",
    "fe80::1",
    "ff02::1",
    "64:ff9b::a00:1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:a9fe:a9fe",
    "0:0:0:0:0:ffff:7f00:0001",
    "64:ff9b:1::",
    "64:ff9b:1:ffff:ffff:ffff:ffff:ffff",
    "64:ff9b:1::808:808", // local-use NAT64: blocked even around a public IPv4
    "0064:ff9b:0001:0000:0000:0000:0a00:0001",
    "2002::",
    "2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    "2002:c0a8:101::1",
    "2002:808:808::1", // 6to4: blocked even around a public IPv4
    "fec0::1",
    "FEC0::1",
    "feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
  ])("I1 차단 범위 %s → true", (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each([
    "100.63.255.255",
    "100.128.0.0",
    "172.15.255.255",
    "172.32.0.0",
    "198.17.255.255",
    "198.20.0.0",
    "223.255.255.255",
    "8.8.8.8",
    "93.184.216.34",
    "192.0.2.1",
    "2606:4700::1111",
    "::ffff:8.8.8.8",
    "fbff::1",
    "64:ff9b:0:ffff:ffff:ffff:ffff:ffff",
    "64:ff9b:2::",
    "2001:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    "2003::",
  ])("I2 차단 범위 밖 %s → false", (address) => {
    expect(isBlockedAddress(address)).toBe(false);
  });

  it.each(["example.com", "", "999.1.1.1", "[::1]"])("I3 주소가 아닌 문자열 %j → true (fail-closed)", (value) => {
    expect(isBlockedAddress(value)).toBe(true);
  });
});
