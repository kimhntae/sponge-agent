import { describe, it, expect } from "vitest";
import {
  parseSandboxConfig,
  DEFAULT_SANDBOX_CONFIG,
  SANDBOX_DENY_READ_KEPT_WARNING,
  type SandboxConfig,
} from "../../../src/contracts/config/sandbox-config.js";

const DENY_READ = ["/tmp/deny-a"];

describe("parseSandboxConfig", () => {
  it("설정 부재는 기본값이며 경고를 내지 않는다", () => {
    for (const absent of [undefined, null]) {
      const result = parseSandboxConfig(absent);
      expect(result.config).toEqual(DEFAULT_SANDBOX_CONFIG);
      expect(result.warnings).toEqual([]);
    }
  });

  it("C7 폐지 키가 없으면 경고 없이 denyRead만 반영한다", () => {
    const result = parseSandboxConfig({ denyRead: DENY_READ });
    expect(result.warnings).toEqual([]);
    expect(result.config).toEqual({ denyRead: DENY_READ });
  });

  // T-559 — 은퇴 키(enabled·onUnavailable·allowedPaths)는 스키마에서 빠졌다. 남아 있으면 모르는 키라 스키마 위반이지만,
  // T-540 경로로 맞는 denyRead 는 남고 격리는 기본값 그대로다. 키별 폐지 경고는 없다.
  it("T559-S1 은퇴 키 셋과 맞는 denyRead → denyRead 유지, 스키마 위반 경고 + 보존 경고", () => {
    const result = parseSandboxConfig({
      enabled: false,
      onUnavailable: "warn",
      allowedPaths: { write: ["/w"], read: ["/r"] },
      denyRead: DENY_READ,
    });
    expect(result.config).toEqual({ denyRead: DENY_READ });
    expect(result.warnings.length).toBeGreaterThan(1);
    expect(result.warnings.at(-1)).toBe(SANDBOX_DENY_READ_KEPT_WARNING);
    expect(result.warnings.join("\n")).not.toMatch(/is retired/);
  });

  it("T559-S2 은퇴 키만 있으면 기본값이고, 결과에 격리를 끄는 필드가 없다", () => {
    const result = parseSandboxConfig({ enabled: false });
    expect(result.config).toEqual(DEFAULT_SANDBOX_CONFIG);
    expect(result.warnings.length).toBeGreaterThan(0);
    const config: SandboxConfig = result.config;
    expect("enabled" in config).toBe(false);
    expect("onUnavailable" in config).toBe(false);
    expect("allowedPaths" in config).toBe(false);
  });

  it("알 수 없는 필드는 거부하고 경고한다", () => {
    const result = parseSandboxConfig({ enabledd: true });
    expect(result.config).toEqual(DEFAULT_SANDBOX_CONFIG);
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  // gateway 기동 경로에서 호출되므로 어떤 입력에도 죽으면 안 된다.
  it("어떤 입력에도 throw하지 않는다", () => {
    const inputs: unknown[] = [42, "string", [], { denyRead: "not-an-array" }, { allowedPaths: 1 }];
    for (const input of inputs) {
      expect(() => parseSandboxConfig(input)).not.toThrow();
      expect(parseSandboxConfig(input).config).toEqual(DEFAULT_SANDBOX_CONFIG);
    }
  });

  // T-540: a violation elsewhere in the section must not drop a valid denyRead (it only narrows access).
  describe("스키마 위반이어도 맞는 denyRead 는 남긴다", () => {
    it("모르는 키 + 맞는 denyRead → denyRead 채택, 스키마 경고 + 보존 경고 1줄", () => {
      const result = parseSandboxConfig({ denyRead: ["~/secret"], enabledd: true });
      expect(result.config.denyRead).toEqual(["~/secret"]);
      expect(result.warnings.filter((w) => w === SANDBOX_DENY_READ_KEPT_WARNING)).toHaveLength(1);
      expect(result.warnings.length).toBeGreaterThan(1);
    });

    it("다른 키가 틀린 타입이어도 denyRead 만 채택하고 나머지는 기본값", () => {
      const result = parseSandboxConfig({ denyRead: DENY_READ, allowedPaths: 1 });
      expect(result.config).toEqual({ ...DEFAULT_SANDBOX_CONFIG, denyRead: DENY_READ });
      expect(result.warnings.filter((w) => w === SANDBOX_DENY_READ_KEPT_WARNING)).toHaveLength(1);
    });

    it("스키마 오류가 많아도 denyRead 전부를 순서대로 채택하고, 스키마 경고 상한과 별개로 보존 경고가 붙는다", () => {
      const result = parseSandboxConfig({
        denyRead: ["/a", "/b", "/c"],
        k1: 1, k2: 2, k3: 3, k4: 4, k5: 5, k6: 6, k7: 7,
      });
      expect(result.config.denyRead).toEqual(["/a", "/b", "/c"]);
      expect(result.warnings.at(-1)).toBe(SANDBOX_DENY_READ_KEPT_WARNING);
      expect(result.warnings.length).toBeLessThanOrEqual(6);
    });

    it.each<[string, unknown]>([
      ["문자열", "~/secret"],
      ["빈 문자열 원소", ["~/a", ""]],
      ["비문자열 원소", ["~/a", 42]],
    ])("denyRead 가 틀린 모양(%s)이면 기본값이고 보존 경고가 없다", (_label, denyRead) => {
      const result = parseSandboxConfig({ denyRead, enabledd: true });
      expect(result.config).toEqual(DEFAULT_SANDBOX_CONFIG);
      expect(result.warnings).not.toContain(SANDBOX_DENY_READ_KEPT_WARNING);
      expect(result.warnings.length).toBeGreaterThan(0);
    });

    it("위반인데 denyRead 키가 없으면 기본값 통째, 보존 경고 없음", () => {
      const result = parseSandboxConfig({ enabledd: true });
      expect(result.config).toEqual(DEFAULT_SANDBOX_CONFIG);
      expect(result.warnings).not.toContain(SANDBOX_DENY_READ_KEPT_WARNING);
    });

    it("plain object 가 아닌 입력은 예외 없이 기본값, 보존 경고 없음", () => {
      for (const input of [null, [], ["~/a"], "denyRead", 7]) {
        const result = parseSandboxConfig(input);
        expect(result.config).toEqual(DEFAULT_SANDBOX_CONFIG);
        expect(result.warnings).not.toContain(SANDBOX_DENY_READ_KEPT_WARNING);
      }
    });

    it("정상 입력·빈 섹션은 경고 0줄", () => {
      expect(parseSandboxConfig({ denyRead: ["~/secret"] })).toEqual({ config: { denyRead: ["~/secret"] }, warnings: [] });
      expect(parseSandboxConfig({})).toEqual({ config: DEFAULT_SANDBOX_CONFIG, warnings: [] });
    });
  });
});
