import { describe, it, expect, vi } from "vitest";
import { HookRegistry, type RegisteredHook } from "../../../src/app/hooks/hook-registry.js";
import type { HookHandler, HookContext } from "../../../src/contracts/hooks/hook-types.js";
import { makeLogger } from "../../helpers/logger.js";

const RUN_PAYLOAD = {
  runId: "run-1",
  sessionKey: "project:main:test",
  sessionId: "conv-1",
  message: "hello",
};

/** 이름이 결과에 안 걸리는 케이스용. */
const hook = (handler: HookHandler, name = "h"): RegisteredHook => ({ name, handler });

describe("HookRegistry", () => {
  it("C4 핸들러 없으면 emit() 이 예외 없이 즉시 반환 (logger 미호출)", async () => {
    const logger = makeLogger();
    const registry = new HookRegistry([], logger);
    await expect(registry.emit("before_run", RUN_PAYLOAD)).resolves.toBeUndefined();
    expect(logger.info).not.toHaveBeenCalled();
  });

  it("emit() 올바른 discriminated-union 컨텍스트로 핸들러 호출", async () => {
    const handler: HookHandler = vi.fn();
    const registry = new HookRegistry([hook(handler)]);
    await registry.emit("before_run", RUN_PAYLOAD);
    const expected: HookContext = { point: "before_run", payload: RUN_PAYLOAD };
    expect(handler).toHaveBeenCalledWith(expected);
  });

  it("emit() 등록 순서대로 핸들러 호출", async () => {
    const order: string[] = [];
    const handlerA: HookHandler = async () => { order.push("A"); };
    const handlerB: HookHandler = async () => { order.push("B"); };
    const registry = new HookRegistry([hook(handlerA), hook(handlerB)]);
    await registry.emit("before_run", RUN_PAYLOAD);
    expect(order).toEqual(["A", "B"]);
  });

  it("emit() 다음 핸들러 전에 각 핸들러 await", async () => {
    const order: string[] = [];
    const handlerA: HookHandler = async () => {
      await new Promise((r) => setTimeout(r, 10));
      order.push("A");
    };
    const handlerB: HookHandler = async () => { order.push("B"); };
    const registry = new HookRegistry([hook(handlerA), hook(handlerB)]);
    await registry.emit("before_run", RUN_PAYLOAD);
    expect(order).toEqual(["A", "B"]);
  });

  it("emit() 핸들러 throw 시 다음으로 계속 (에러 흡수)", async () => {
    const handlerB: HookHandler = vi.fn();
    const handlerA: HookHandler = async () => { throw new Error("oops"); };
    const registry = new HookRegistry([hook(handlerA), hook(handlerB)]);
    await expect(registry.emit("before_run", RUN_PAYLOAD)).resolves.toBeUndefined();
    expect(handlerB).toHaveBeenCalledOnce();
  });

  it("핸들러 throw해도 emit() reject하지 않음", async () => {
    const handler: HookHandler = async () => { throw new Error("boom"); };
    const registry = new HookRegistry([hook(handler)]);
    await expect(registry.emit("before_run", RUN_PAYLOAD)).resolves.toBeUndefined();
  });

  it("각 핸들러 전에 hook.invoked 로그", async () => {
    const logger = makeLogger();
    const handler: HookHandler = vi.fn();
    const registry = new HookRegistry([hook(handler)], logger);
    await registry.emit("before_run", RUN_PAYLOAD);
    expect(logger.info).toHaveBeenCalledWith("hook.invoked", { point: "before_run" });
  });

  it("핸들러 throw 시 hook.error 로그", async () => {
    const logger = makeLogger();
    const handler: HookHandler = async () => { throw new Error("fail"); };
    const registry = new HookRegistry([hook(handler)], logger);
    await registry.emit("before_run", RUN_PAYLOAD);
    expect(logger.warn).toHaveBeenCalledWith("hook.error", expect.objectContaining({
      point: "before_run",
      message: "fail",
    }));
  });

  it("on_tool_result 이벤트의 emit()은 payload에 toolResult 전달", async () => {
    const handler: HookHandler = vi.fn();
    const registry = new HookRegistry([hook(handler)]);
    const toolResultPayload = {
      runId: "run-1",
      sessionKey: "project:main:test",
      sessionId: "conv-1",
      toolName: "bash",
      toolInput: { cmd: "ls" },
      toolResult: "file1.ts",
      attempt: 1,
      model: "claude-sonnet-5",
    };
    await registry.emit("on_tool_result", toolResultPayload);
    expect(handler).toHaveBeenCalledWith({
      point: "on_tool_result",
      payload: toolResultPayload,
    });
  });

  it("T-1538 훅은 맨 함수로 불린다 — 생성자·register 어느 길이든 this 가 undefined 다", async () => {
    const seen: unknown[] = [];
    const first: HookHandler = async function (this: unknown) { seen.push(this); };
    const second: HookHandler = async function (this: unknown) { seen.push(this); };
    const registry = new HookRegistry([hook(first)]);
    registry.register(hook(second));
    await registry.emit("before_run", RUN_PAYLOAD);
    expect(seen).toEqual([undefined, undefined]);
  });

  it("T-1538 names() 는 실행 순서다 — 생성자 목록 다음에 register 순서", async () => {
    const order: string[] = [];
    const marked = (name: string, delayMs = 0): RegisteredHook =>
      hook(async () => {
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        order.push(name);
      }, name);
    expect(new HookRegistry([]).names()).toEqual([]);
    const registry = new HookRegistry([marked("c1", 10), marked("c2")]);
    registry.register(marked("r1", 10));
    registry.register(marked("r2"));
    await registry.emit("before_run", RUN_PAYLOAD);
    expect(registry.names()).toEqual(["c1", "c2", "r1", "r2"]);
    expect(order).toEqual(["c1", "c2", "r1", "r2"]);
  });

  it("T-1538·T-1613 던진 훅 뒤도 모두 불리고, hook.error 는 던진 훅의 이름을 싣는다", async () => {
    const logger = makeLogger();
    const called: string[] = [];
    const ok = (name: string): RegisteredHook => hook(async () => { called.push(name); }, name);
    const boom = hook(async () => { called.push("c2"); throw new Error("fail"); }, "user:boom.js");
    const registry = new HookRegistry([ok("c1"), boom], logger);
    registry.register(ok("r1"));
    registry.register(ok("r2"));
    await expect(registry.emit("before_run", RUN_PAYLOAD)).resolves.toBeUndefined();
    expect(called).toEqual(["c1", "c2", "r1", "r2"]);
    expect(logger.info.mock.calls).toEqual(Array.from({ length: 4 }, () => ["hook.invoked", { point: "before_run" }]));
    expect(logger.warn).toHaveBeenCalledOnce();
    const [event, fields] = logger.warn.mock.calls[0] as [string, Record<string, unknown>];
    expect(event).toBe("hook.error");
    expect(Object.keys(fields).sort()).toEqual(["hook", "message", "point", "stack"]);
    expect(fields).toMatchObject({ point: "before_run", hook: "user:boom.js", message: "fail" });
  });

  it("T-1613 여러 훅이 던지면 hook.error 마다 그 훅의 이름이 실행 순서대로 실린다", async () => {
    const logger = makeLogger();
    const throwing = (name: string): RegisteredHook => hook(async () => { throw new Error(`fail-${name}`); }, name);
    const registry = new HookRegistry([throwing("first"), hook(async () => {}, "quiet"), throwing("second")], logger);
    await registry.emit("after_run", RUN_PAYLOAD);
    const errors = logger.warn.mock.calls as Array<[string, Record<string, unknown>]>;
    expect(errors.map(([event, fields]) => [event, fields["hook"], fields["message"]])).toEqual([
      ["hook.error", "first", "fail-first"],
      ["hook.error", "second", "fail-second"],
    ]);
    for (const [, fields] of errors) expect(fields).not.toHaveProperty("name");
    expect(logger.info.mock.calls).toEqual(Array.from({ length: 3 }, () => ["hook.invoked", { point: "after_run" }]));
  });

  it("T-1538 이름 없는 항목은 타입 오류다", () => {
    const bare: HookHandler = async () => {};
    // 부르지 않는다 — `pnpm typecheck` 가 아래 두 줄이 타입 오류임을 확인한다.
    const rejected = (registry: HookRegistry): void => {
      // @ts-expect-error 생성자는 맨 함수를 받지 않는다
      new HookRegistry([bare]);
      // @ts-expect-error register 는 name 없는 항목을 받지 않는다
      registry.register({ handler: bare });
    };
    expect(typeof rejected).toBe("function");
  });
});
