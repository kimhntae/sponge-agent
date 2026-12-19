/**
 * Origin 판정 — 서버를 띄우지 않고 신뢰 경계를 고정한다 (T-2091).
 * Gateway 는 페이지를 내주지 않으므로 브라우저(Origin 을 보낸다)는 전부 거부, Origin 없는 CLI(`ws`)만 받는다.
 */
import { describe, expect, it } from "vitest";
import { isAllowedOrigin } from "../../../src/adapters/gateway/browser-origin.js";

describe("isAllowedOrigin", () => {
  it("B-1 Origin 이 없으면(CLI 의 ws) 받는다", () => {
    expect(isAllowedOrigin(undefined)).toBe(true);
  });

  it("B-2 자기 포트의 loopback Origin(옛 대시보드 허용값)도 거부한다", () => {
    expect(isAllowedOrigin("http://127.0.0.1:3000")).toBe(false);
    expect(isAllowedOrigin("http://localhost:3000")).toBe(false);
  });

  it("B-3 교차 사이트·\"null\"·빈 문자열 Origin 을 거부한다", () => {
    for (const origin of ["https://evil.example", "null", ""]) {
      expect(isAllowedOrigin(origin), origin).toBe(false);
    }
  });

  it("B-4 인자는 origin 하나다 — 포트를 받지 않는다", () => {
    // @ts-expect-error the port is no longer part of the judgment
    expect(isAllowedOrigin(undefined, 3000)).toBe(true);
  });
});
