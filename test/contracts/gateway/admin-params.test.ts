/**
 * 관리 RPC 파라미터 해석 — 메서드 묶음마다 다른 엄격함을 고정한다.
 *
 * 이 차이는 의도적으로 보존한 현재 동작이다. 한쪽으로 통일되면(예: `skill.*`이 거부하기 시작하거나
 * `grants.*`가 기본 키로 넘어가면) 여기서 실패한다.
 */
import { parseSkillSetEnabledParams } from "../../../src/contracts/gateway/admin-params.js";
import { describe, expect, it } from "vitest";
import { PROJECT_ID_RE } from "../../../src/contracts/projects/manifest.js";
import {
  CLI_DEFAULT_CHANNEL_KEY,
  CLI_WINDOW_KEY_PREFIX,
  parseBypassSetParams,
  parseContextInspectParams,
  parseContextSessionParams,
  parseGrantRevokeParams,
  parseProjectDeleteParams,
  parseProjectNameParams,
  parseProjectNewParams,
  parseRequiredSessionKeyParams,
  readChannelKeyParam,
  readSkillParams,
} from "../../../src/contracts/gateway/admin-params.js";

describe("CLI 바인딩 키 — 로컬 접두사에서 만들지만 저장된 문자열은 그대로다 (T-1533)", () => {
  it("K1 cli:default · cli:w- 가 바이트 단위로 같다 — registry 의 lastProject 를 계속 찾는다", () => {
    expect(CLI_DEFAULT_CHANNEL_KEY).toBe("cli:default");
    expect(CLI_WINDOW_KEY_PREFIX).toBe("cli:w-");
  });
});

describe("skill.* — 거부하지 않고 '없음'으로 읽는다", () => {
  it.each([undefined, null, "text", 7, [], {}])("파라미터가 %j여도 값이 나온다", (params) => {
    expect(readSkillParams(params)).toEqual({ sessionKey: undefined, name: "", toUser: false, entry: "" });
  });

  it("문자열은 공백을 걷어내고, toUser는 true일 때만 참이다", () => {
    expect(readSkillParams({ sessionKey: "  k  ", name: " n ", toUser: "yes", entry: " e " })).toEqual({
      sessionKey: "k",
      name: "n",
      toUser: false,
      entry: "e",
    });
    expect(readSkillParams({ sessionKey: "   ", name: 5, toUser: true })).toEqual({
      sessionKey: undefined,
      name: "",
      toUser: true,
      entry: "",
    });
  });
});

describe("project.* — 이름만 엄격하다", () => {
  it("이름이 규칙에 맞지 않으면 메서드별 문구로 거부한다", () => {
    expect(parseProjectNewParams({ name: "Bad Name!" })).toEqual({
      ok: false,
      reason: "project.new requires a valid name (lowercase letters and digits, single _ between them)",
    });
  });

  it("project.* 이름 판정은 원본 PROJECT_ID_RE 와 같다 (T-208 P 표)", () => {
    const names = ["a", "app2", "my_app", "a".repeat(64), "a".repeat(65), "", "_x", "x_", "a__b", "my-app", "My", "a b", "프로젝트"];
    for (const name of names) {
      expect(parseProjectNewParams({ name }).ok, name).toBe(PROJECT_ID_RE.test(name));
      expect(parseProjectNameParams("project.use", { name }).ok, name).toBe(PROJECT_ID_RE.test(name));
    }
    expect(parseProjectNewParams({ name: "my-app" }).ok).toBe(false);
    expect(parseProjectNewParams({ name: "my_app" }).ok).toBe(true);
  });

  it("나머지 필드는 문자열이 아니면 '없음'이다", () => {
    expect(parseProjectNewParams({ name: "alpha", tone: "warm", purpose: 1 })).toEqual({
      ok: true,
      value: { name: "alpha", tone: "warm", purpose: undefined, autonomy: undefined },
    });
    expect(readChannelKeyParam({ channelKey: 9 })).toBeUndefined();
    expect(readChannelKeyParam({ channelKey: "  tg:1  " })).toBe("tg:1");
  });
});

describe("project.delete — confirmed 는 정확히 true 일 때만 확인이다 (T-2058)", () => {
  it("T-2058 P-1 confirmed:true 는 확인으로 읽는다", () => {
    expect(parseProjectDeleteParams({ name: "a", confirmed: true })).toEqual({ ok: true, value: { name: "a", confirmed: true } });
  });

  it("T-2058 P-2 칸이 없거나 true 가 아닌 값은 확인 안 됨이다 — 옛 모양의 요청이 지우는 쪽으로 읽히지 않는다", () => {
    expect(parseProjectDeleteParams({ name: "a" })).toEqual({ ok: true, value: { name: "a", confirmed: false } });
    for (const confirmed of [false, "true", 1, null, {}]) {
      expect(parseProjectDeleteParams({ name: "a", confirmed }), JSON.stringify(confirmed)).toEqual({ ok: true, value: { name: "a", confirmed: false } });
    }
  });

  it("T-2058 P-3 이름 규칙은 확인 표시와 무관하게 그대로다", () => {
    for (const params of [{ confirmed: true }, { name: "한글이름", confirmed: true }]) {
      expect(parseProjectDeleteParams(params)).toEqual({ ok: false, reason: "project.delete requires a valid name" });
    }
  });
});

describe("context.* — 빈 sessionKey는 inspect만 거부한다", () => {
  it("context.inspect는 빈 문자열을 거부한다", () => {
    expect(parseContextInspectParams({ sessionKey: "" })).toEqual({
      ok: false,
      reason: "context.inspect: sessionKey (string) is required",
    });
  });

  it("context.list·clear는 빈 문자열을 통과시키고, 문자열이 아니면 거부한다", () => {
    expect(parseContextSessionParams("context.list", { sessionKey: "" })).toEqual({ ok: true, value: { sessionKey: "" } });
    expect(parseContextSessionParams("context.clear", {})).toEqual({
      ok: false,
      reason: "context.clear: sessionKey (string) is required",
    });
  });
});

describe("bypass.*·grants.* — sessionKey가 없으면 거부한다 (PM-13·PM-14의 CLI 경로)", () => {
  it.each([undefined, null, {}, { sessionKey: "" }, { sessionKey: "   " }, { sessionKey: 5 }])(
    "PM-13 PM-14 sessionKey가 %j면 기본 키로 넘어가지 않고 거부한다",
    (params) => {
      const rejected = { ok: false, reason: "sessionKey is required" };
      expect(parseRequiredSessionKeyParams(params)).toEqual(rejected);
      expect(parseBypassSetParams({ ...(params ?? {}), on: true })).toEqual(rejected);
      expect(parseGrantRevokeParams({ ...(params ?? {}), n: 1 })).toEqual(rejected);
    },
  );

  it("PM-14 bypass.set의 on은 boolean만 받는다 — 문자열 'true'로 켜지지 않는다", () => {
    expect(parseBypassSetParams({ sessionKey: " k ", on: "true" })).toEqual({ ok: false, reason: "on must be a boolean" });
    expect(parseBypassSetParams({ sessionKey: " k ", on: true })).toEqual({ ok: true, value: { sessionKey: "k", on: true } });
  });

  it("PM-13 grants.revoke의 n은 1 이상의 정수만 받는다", () => {
    for (const n of [0, 1.5, "1", undefined]) {
      expect(parseGrantRevokeParams({ sessionKey: "k", n })).toEqual({ ok: false, reason: "n must be a positive integer" });
    }
    expect(parseGrantRevokeParams({ sessionKey: "k", n: 2 })).toEqual({ ok: true, value: { sessionKey: "k", n: 2 } });
  });
});

describe("parseStructureApplyParams (명세 WM-04, run 20261014_project-structure-review §5 N4)", () => {
  it("N4 번호가 없으면 전부, 있으면 올바른 목록만 받는다 — 잘못 읽힌 목록이 '전부'로 넓어지지 않는다", async () => {
    const { parseStructureApplyParams } = await import("../../../src/contracts/gateway/admin-params.js");
    expect(parseStructureApplyParams({ sessionKey: " k " })).toEqual({ ok: true, value: { sessionKey: "k", numbers: undefined } });
    expect(parseStructureApplyParams({ sessionKey: "k", numbers: [2, 1] })).toEqual({ ok: true, value: { sessionKey: "k", numbers: [2, 1] } });
    for (const numbers of [[], [0], [31], [1, 1], [1.5], ["1"], "1", null, { 0: 1 }]) {
      expect(parseStructureApplyParams({ sessionKey: "k", numbers }).ok, JSON.stringify(numbers)).toBe(false);
    }
    expect(parseStructureApplyParams({ numbers: [1] }).ok).toBe(false);
  });
});

describe("parseSkillSetEnabledParams (T-2233)", () => {
  it("T-2233 A6 이름과 불리언이 있어야 받는다", () => {
    expect(parseSkillSetEnabledParams({ sessionKey: "s", name: " weather ", enabled: false })).toEqual({
      ok: true,
      value: { sessionKey: "s", name: "weather", enabled: false },
    });
    for (const enabled of ["false", 0, null, undefined]) expect(parseSkillSetEnabledParams({ name: "a", enabled }).ok).toBe(false);
    for (const name of [7, "", undefined]) expect(parseSkillSetEnabledParams({ name, enabled: true }).ok).toBe(false);
  });
});
