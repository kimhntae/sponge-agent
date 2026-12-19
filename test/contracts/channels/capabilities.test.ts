/**
 * 채널 능력 가드 (T-554 D3 · §5 T6) — 조립이 사본 타입과 `as` 대신 기대는 판정.
 *
 * 능력 메서드가 있으면 true, 없으면 false(CLI 어댑터 모양). 실제 Telegram 어댑터는 모든 가드가 true —
 * 어댑터가 능력을 `implements` 로 선언하므로 시그니처가 바뀌면 컴파일에서 걸린다.
 */
import { describe, it, expect, vi } from "vitest";
import type { ChannelAdapter } from "../../../src/contracts/channels/adapter.js";
import {
  hasChannelMessageOps,
  hasDeletedProjectNotice,
  hasOriginRoomDelivery,
  hasProjectTopicOpener,
  hasSessionApprovalSurface,
} from "../../../src/contracts/channels/capabilities.js";
import { makeAdapter } from "../../helpers/telegram-adapter-harness.js";

vi.mock("grammy", async () => (await import("../../helpers/telegram-grammy-mock.js")).grammyModule);

/** The base contract only — the shape of the CLI/WS adapters, which have none of the capabilities. */
const plain = (): ChannelAdapter => ({
  start: async () => {},
  stop: async () => {},
  sendText: async () => {},
  sendTyping: async () => {},
});

const GUARDS = [
  { name: "hasSessionApprovalSurface", guard: hasSessionApprovalSurface, method: "requestApprovalForSession" },
  { name: "hasOriginRoomDelivery", guard: hasOriginRoomDelivery, method: "routeToOriginRoom" },
  { name: "hasDeletedProjectNotice", guard: hasDeletedProjectNotice, method: "notifyProjectDeleted" },
  { name: "hasProjectTopicOpener", guard: hasProjectTopicOpener, method: "openProjectTopic" },
] as const;

describe("채널 능력 가드 (T-554 T6)", () => {
  for (const { name, guard, method } of GUARDS) {
    it(`${name}: 메서드가 있으면 true`, () => {
      expect(guard({ ...plain(), [method]: () => undefined })).toBe(true);
    });

    it(`${name}: 기본 계약만 있는 어댑터(CLI 모양)·어댑터 없음·같은 이름의 함수 아닌 값은 false`, () => {
      expect(guard(plain())).toBe(false);
      expect(guard(undefined)).toBe(false);
      expect(guard({ ...plain(), [method]: "not a function" })).toBe(false);
    });

    it(`${name}: 다른 능력만 가진 어댑터는 false — 가드는 자기 메서드만 본다`, () => {
      const others = Object.fromEntries(GUARDS.filter((g) => g.method !== method).map((g) => [g.method, () => undefined]));
      expect(guard({ ...plain(), ...others })).toBe(false);
    });
  }

  it("Telegram 어댑터 인스턴스는 모든 가드가 true", () => {
    const { adapter } = makeAdapter();
    for (const { guard } of GUARDS) expect(guard(adapter)).toBe(true);
  });
});

describe("hasChannelMessageOps — 세 메시지 작업이 모두 있어야 true (T-586 D2)", () => {
  const OPS = ["reactToIncoming", "replaceOwnMessage", "deleteOwnMessage"] as const;
  const withOps = (ops: readonly string[]) => ({ ...plain(), ...Object.fromEntries(ops.map((m) => [m, () => undefined])) });

  it("G9 세 메서드가 모두 함수면 true", () => {
    expect(hasChannelMessageOps(withOps(OPS))).toBe(true);
  });

  it.each(OPS)("G10 %s 하나가 빠지면 false", (missing) => {
    expect(hasChannelMessageOps(withOps(OPS.filter((m) => m !== missing)))).toBe(false);
  });

  it("G10 replaceOwnMessage 만 있는 모양(예전 조립이 통과시키던 것)은 false", () => {
    expect(hasChannelMessageOps(withOps(["replaceOwnMessage"]))).toBe(false);
  });

  it.each([["x"], [{}], [null]])("G11 같은 이름의 함수 아닌 값 %j 는 false", (value) => {
    for (const m of OPS) expect(hasChannelMessageOps({ ...withOps(OPS), [m]: value })).toBe(false);
  });

  it("G12 기본 계약만·어댑터 없음·다른 능력만 가진 어댑터는 false", () => {
    expect(hasChannelMessageOps(plain())).toBe(false);
    expect(hasChannelMessageOps(undefined)).toBe(false);
    expect(hasChannelMessageOps(withOps(GUARDS.map((g) => g.method)))).toBe(false);
  });

  it("G13 Telegram 어댑터 인스턴스는 true", () => {
    const { adapter } = makeAdapter();
    expect(hasChannelMessageOps(adapter)).toBe(true);
  });
});
