import { describe, expect, it } from "vitest";
import {
  NARROW_READ_MEASURED,
  shellHasNetwork,
  TRUST_CAPABILITIES,
  trustCapabilities,
  type TrustCapabilities,
} from "../../../src/core/security/trust-capabilities.js";
import type { InputTrust } from "../../../src/contracts/projects/context.js";
import type { SandboxBackend } from "../../../src/contracts/security/sandbox.js";

/**
 * 기대값을 `Record<InputTrust, boolean>` 으로 둔다 — 신뢰 축이 늘면 이 표가 컴파일 오류를 내 결정을 강제한다
 * (구현의 `Record` 키와 같은 성질을 테스트 쪽에서도 지킨다).
 */
const WRITES: Record<InputTrust, boolean> = {
  "live-owner": true,
  "deferred-owner": false,
  "third-party": false,
};

/** PM-25 셋째 진술(2026-11-09 개정 #1960) — 예약 실행 셸은 개인 데이터를 읽지 못하고 외부 네트워크에 닿는다. */
const SHELL_NETWORK: Record<InputTrust, boolean> = {
  "live-owner": true,
  "deferred-owner": true,
  "third-party": false,
};

const WRITE_COLUMNS: readonly [keyof TrustCapabilities, string][] = [
  ["personalWrite", "개인층 쓰기"],
  ["instructionWrite", "PM-25 IW-1 지시 파일(PROJECT.md·skills/) 쓰기"],
];

const TRUSTS = Object.keys(WRITES) as InputTrust[];
const BACKENDS: readonly (SandboxBackend | undefined)[] = ["macos-seatbelt", "linux-bwrap", undefined];

describe("TRUST_CAPABILITIES — 살아 있는 소유자만 쓴다", () => {
  for (const [column, label] of WRITE_COLUMNS) {
    it.each(Object.entries(WRITES) as [InputTrust, boolean][])(`${label} — %s → %s`, (trust, expected) => {
      expect(TRUST_CAPABILITIES[trust][column]).toBe(expected);
    });

    it(`${label} — true 인 축은 live-owner 하나뿐이다`, () => {
      expect(TRUSTS.filter((trust) => TRUST_CAPABILITIES[trust][column])).toEqual(["live-owner"]);
    });
  }
});

describe("셸 네트워크 — 좁힌 읽기는 잰 백엔드에서만 네트워크를 받는다 (T-1162)", () => {
  it.each(Object.entries(SHELL_NETWORK) as [InputTrust, boolean][])(
    "PM-25 N1 SN-1 셸 외부 네트워크 열 — %s → %s",
    (trust, expected) => {
      expect(TRUST_CAPABILITIES[trust].shellNetwork).toBe(expected);
    },
  );

  it("PM-25 N2 예약 실행 + macOS Seatbelt → 네트워크", () => {
    expect(shellHasNetwork("deferred-owner", "macos-seatbelt")).toBe(true);
  });

  it("PM-25 N3 예약 실행 + Linux bubblewrap → 네트워크 (T-1166 실측, T-1178)", () => {
    expect(shellHasNetwork("deferred-owner", "linux-bwrap")).toBe(true);
  });

  it("N4 예약 실행 + 백엔드 모름 → 닫힘", () => {
    expect(shellHasNetwork("deferred-owner", undefined)).toBe(false);
  });

  it("N5 제3자는 어느 백엔드에서도 닫힘", () => {
    for (const backend of BACKENDS) expect(shellHasNetwork("third-party", backend)).toBe(false);
  });

  it("N6 소유자는 어느 백엔드에서도 열림 (읽기 full)", () => {
    for (const backend of BACKENDS) expect(shellHasNetwork("live-owner", backend)).toBe(true);
  });

  it("N7 실측한 백엔드는 macOS Seatbelt 과 Linux bubblewrap 이다 — 새 백엔드는 실측 뒤 의도된 변경으로만 더한다 (T-1178)", () => {
    expect([...NARROW_READ_MEASURED]).toEqual(["macos-seatbelt", "linux-bwrap"]);
  });

  it("N8 모든 신뢰 × 백엔드에서 결과 = shellNetwork && (읽기 full || 백엔드가 실측 집합)", () => {
    for (const trust of TRUSTS) {
      const capabilities = TRUST_CAPABILITIES[trust];
      for (const backend of BACKENDS) {
        const expected =
          capabilities.shellNetwork &&
          (capabilities.userDataRead === "full" || (backend !== undefined && NARROW_READ_MEASURED.has(backend)));
        expect(shellHasNetwork(trust, backend), `${trust} × ${String(backend)}`).toBe(expected);
      }
    }
  });
});

/**
 * T-1826 — the trust literals outside the table became capability columns. Each one is held by the live owner
 * alone, exactly as the literal comparison it replaced; the expectation is a `Record<InputTrust, boolean>` so a new
 * trust axis cannot slip through.
 */
const OWNER_ONLY_COLUMNS: readonly (keyof TrustCapabilities)[] = [
  "personalRead",
  "persistentGrant",
  "writeGrantsApply",
  "bypass",
  "trustRoot",
  "rollbackReview",
  "projectSchedules",
];
const OWNER_ONLY: Record<InputTrust, boolean> = {
  "live-owner": true,
  "deferred-owner": false,
  "third-party": false,
};

describe("T-1826 능력 칸 — 리터럴 비교를 대신한 칸은 live-owner 만 가진다", () => {
  for (const column of OWNER_ONLY_COLUMNS) {
    it.each(Object.entries(OWNER_ONLY) as [InputTrust, boolean][])(`T-1826 TC-1 ${column} — %s → %s`, (trust, expected) => {
      expect(TRUST_CAPABILITIES[trust][column]).toBe(expected);
    });
  }

  it("T-1826 TC-2 칸 이름은 기존 넷과 T-1826 일곱, T-1838 셋, T-1863 하나, T-2040 하나 — 정확히 열여섯이다", () => {
    const expected = [
      "personalWrite",
      "instructionWrite",
      "shellNetwork",
      "userDataRead",
      ...OWNER_ONLY_COLUMNS,
      "unattended",
      "browser",
      "outsideAccess",
      "sendFiles",
      "webAddressesAsked",
    ].sort();
    for (const trust of TRUSTS) expect(Object.keys(TRUST_CAPABILITIES[trust]).sort(), trust).toEqual(expected);
  });
});

describe("T-1826 trustCapabilities — 표 밖 값은 좁게 읽는다", () => {
  it("T-1826 TC-3 InputTrust 밖 값(검사 없는 캐스트)은 third-party 행 — 예전 리터럴 비교처럼 거부된다", () => {
    for (const bogus of [undefined, "", "owner", "__proto__", "toString"]) {
      expect(trustCapabilities(bogus as unknown as InputTrust), String(bogus)).toBe(TRUST_CAPABILITIES["third-party"]);
    }
  });

  it("T-1826 TC-4 표 안 값은 그 행 그대로", () => {
    for (const trust of TRUSTS) expect(trustCapabilities(trust)).toBe(TRUST_CAPABILITIES[trust]);
  });
});

/** T-1838 — the columns that replace the deferred-owner and third-party literal comparisons. */
describe("T-1838 신뢰 능력 칸 — unattended·browser·outsideAccess", () => {
  const EXPECTED: Record<"unattended" | "browser" | "outsideAccess", Record<InputTrust, boolean>> = {
    unattended: { "live-owner": false, "deferred-owner": true, "third-party": false },
    browser: { "live-owner": true, "deferred-owner": true, "third-party": false },
    outsideAccess: { "live-owner": true, "deferred-owner": true, "third-party": false },
  };

  it("T-1838 TC-1 unattended 는 deferred-owner 만, browser·outsideAccess 는 third-party 만 거짓", () => {
    for (const [column, values] of Object.entries(EXPECTED) as [keyof typeof EXPECTED, Record<InputTrust, boolean>][]) {
      for (const trust of TRUSTS) expect(TRUST_CAPABILITIES[trust][column], `${column} ${trust}`).toBe(values[trust]);
    }
    expect(TRUSTS.filter((trust) => TRUST_CAPABILITIES[trust].unattended)).toEqual(["deferred-owner"]);
    expect(TRUSTS.filter((trust) => !TRUST_CAPABILITIES[trust].browser)).toEqual(["third-party"]);
    expect(TRUSTS.filter((trust) => !TRUST_CAPABILITIES[trust].outsideAccess)).toEqual(["third-party"]);
  });

  it("T-1838 TC-3 형식 밖 값은 새 칸 셋 모두 거짓 — third-party 행", () => {
    for (const bogus of [undefined, "", "owner", "__proto__", "toString"]) {
      const capabilities = trustCapabilities(bogus as unknown as InputTrust);
      expect([capabilities.unattended, capabilities.browser, capabilities.outsideAccess], String(bogus)).toEqual([false, false, false]);
    }
  });
});

describe("T-1863 신뢰 능력 칸 — sendFiles", () => {
  it("PM-16 T1863 TC-1 sendFiles 는 소유자 세션(live-owner·deferred-owner)만 참", () => {
    expect(TRUSTS.filter((trust) => TRUST_CAPABILITIES[trust].sendFiles)).toEqual(["live-owner", "deferred-owner"]);
  });

  it("T1863 TC-2 형식 밖 값은 sendFiles 거짓 — third-party 행", () => {
    for (const bogus of [undefined, "", "owner", "__proto__", "toString"]) {
      expect(trustCapabilities(bogus as unknown as InputTrust).sendFiles, String(bogus)).toBe(false);
    }
  });
});
