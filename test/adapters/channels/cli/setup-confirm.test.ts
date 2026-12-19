import { describe, it, expect, vi } from "vitest";
import { createConfirm } from "../../../../src/adapters/channels/cli/setup-confirm.js";

function harness(options: { saveFails?: boolean; applyThrows?: boolean } = {}) {
  const events: string[] = [];
  const confirm = createConfirm<string>({
    save: async () => {
      events.push("save");
      if (options.saveFails) throw new Error("디스크 가득");
    },
    onSaved: () => events.push("saved"),
    onSaveError: (error) => (error instanceof Error ? error.message : ""),
    apply: async () => {
      events.push("apply");
      if (options.applyThrows) throw new Error("boom");
      return "ok";
    },
    onApplyError: (error) => `internal:${error instanceof Error ? error.message : ""}`,
  });
  return { events, confirm };
}

describe("setup 확정 — 저장 → 적용 (D6)", () => {
  it("S-70 W4 저장이 적용보다 먼저이고 각 한 번이다", async () => {
    const h = harness();
    expect(await h.confirm()).toEqual({ status: "applied", outcome: "ok" });
    expect(h.events).toEqual(["save", "saved", "apply"]);
  });

  it("S-72 저장이 실패하면 적용하지 않고, 다시 시도할 수 있다", async () => {
    const h = harness({ saveFails: true });
    expect(await h.confirm()).toEqual({ status: "save-failed", error: "디스크 가득" });
    expect(h.events).toEqual(["save"]);
    expect((await h.confirm()).status).toBe("save-failed");
  });

  it("T-1680 C1·C3 저장 실패 문구는 onSaveError 가 정하고, 재시도가 성공하면 다시 부르지 않는다", async () => {
    const failure = new Error("저장 거부");
    const onSaveError = vi.fn((_error: unknown) => "S");
    const apply = vi.fn(async () => "ok");
    const save = vi.fn(async () => {}).mockRejectedValueOnce(failure);
    const confirm = createConfirm<string>({ save, onSaveError, apply, onApplyError: () => "internal" });

    expect(await confirm()).toEqual({ status: "save-failed", error: "S" });
    expect(onSaveError).toHaveBeenCalledTimes(1);
    expect(onSaveError.mock.calls[0]![0]).toBe(failure);
    expect(apply).not.toHaveBeenCalled();

    expect(await confirm()).toEqual({ status: "applied", outcome: "ok" });
    expect(onSaveError).toHaveBeenCalledTimes(1);
  });

  it("T-1680 C2 저장이 성공하면 onSaveError 를 부르지 않는다", async () => {
    const onSaveError = vi.fn((_error: unknown) => "S");
    const confirm = createConfirm<string>({
      save: async () => {},
      onSaveError,
      apply: async () => "ok",
      onApplyError: () => "internal",
    });
    await confirm();
    expect(onSaveError).not.toHaveBeenCalled();
  });

  it("S-73 W1·W2 Enter 연타 — 저장·적용 각 한 번", async () => {
    const h = harness();
    const [first, second] = await Promise.all([h.confirm(), h.confirm()]);
    expect(first.status).toBe("applied");
    expect(second).toEqual({ status: "ignored" });
    expect((await h.confirm()).status).toBe("ignored");
    expect(h.events).toEqual(["save", "saved", "apply"]);
  });

  it("S-71·S-76 적용이 던져도 실패 결과로 끝나고 저장을 되돌리지 않는다", async () => {
    const h = harness({ applyThrows: true });
    expect(await h.confirm()).toEqual({ status: "applied", outcome: "internal:boom" });
    expect(h.events).toEqual(["save", "saved", "apply"]);
  });
});
