import { describe, it, expect, vi } from "vitest";
import { createTelegramMessageTools } from "../../../../src/adapters/tools/telegram/message-tools.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import type { ChannelMessageOps } from "../../../../src/contracts/channels/message-ops.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";

function makeOps(overrides: Partial<ChannelMessageOps> = {}) {
  return {
    reactToIncoming: vi.fn(async () => ({ ok: true as const })),
    replaceOwnMessage: vi.fn(async () => ({ ok: true as const })),
    deleteOwnMessage: vi.fn(async () => ({ ok: true as const })),
    ...overrides,
  };
}

function makeRegistry(opts: { ops?: ReturnType<typeof makeOps>; runId?: string | undefined } = {}) {
  const ops = opts.ops ?? makeOps();
  const logger = new InMemoryStructuredLogger();
  const ctx: ChannelContext = {
    channelId: "1",
    channelType: "telegram",
    sessionKey: "project:daily:tg:1",
    isOwner: true,
    ...("runId" in opts ? { runId: opts.runId } : { runId: "run-1" }),
  };
  const registry = new CompositeToolRegistry(createTelegramMessageTools({
    ops,
    getChannelContext: () => ctx,
    logger,
  }));
  return { registry, ops, logger };
}

const signal = new AbortController().signal;

// T-1255: a failed tool throws the JSON of its { ok: false } object; parse it back so the old assertions stay.
async function failedPayload(run: Promise<unknown>): Promise<unknown> {
  try {
    await run;
  } catch (error) {
    if (error instanceof Error) return JSON.parse(error.message) as unknown;
    throw error;
  }
  throw new Error("expected the tool to reject");
}

describe("TelegramMessageToolRegistry", () => {
  it("U-06: 도구 3종을 노출한다", async () => {
    const { registry } = makeRegistry();
    const names = (await registry.listTools()).map((t) => t.name);
    expect(names).toEqual([
      "telegram_react",
      "telegram_edit_message",
      "telegram_delete_message",
    ]);
  });

  it("U-07: telegram_react가 포트를 호출한다", async () => {
    const { registry, ops } = makeRegistry();
    const result = await registry.executeTool("telegram_react", { emoji: "👍" }, signal);
    expect(ops.reactToIncoming).toHaveBeenCalledWith("run-1", "👍");
    expect(result).toEqual({ ok: true });
  });

  it("U-08: 허용 밖 이모지는 스키마가 거부하고 포트를 부르지 않는다", async () => {
    const { registry, ops } = makeRegistry();
    // T-1548: the shared invalid-input sentence, not the tool's own JSON reason.
    await expect(registry.executeTool("telegram_react", { emoji: "🦄" }, signal)).rejects.toThrow(/^telegram_react: invalid input — \/emoji/);
    expect(ops.reactToIncoming).not.toHaveBeenCalled();
  });

  it("U-09: 빈 text 편집은 거부된다", async () => {
    const { registry, ops } = makeRegistry();
    await expect(registry.executeTool("telegram_edit_message", { text: "" }, signal)).rejects.toThrow(
      /^telegram_edit_message: invalid input — \/text/,
    );
    expect(ops.replaceOwnMessage).not.toHaveBeenCalled();
  });

  it("U-10: 포트 실패는 같은 문장으로 던진다", async () => {
    const ops = makeOps({
      deleteOwnMessage: vi.fn(async () => ({ ok: false as const, reason: "nothing sent yet" })),
    });
    const { registry } = makeRegistry({ ops });

    const result = await failedPayload(registry.executeTool("telegram_delete_message", {}, signal));
    expect(result).toEqual({ ok: false, reason: "nothing sent yet" });
  });

  it("U-11: message_id를 인자로 넣어도 스키마가 거부한다 (id 지목 불가)", async () => {
    // 모델은 message_id를 본 적이 없다 — 인자로 받으면 지어낸다.
    const { registry, ops } = makeRegistry();
    await expect(registry.executeTool("telegram_edit_message", { text: "hi", message_id: 42 }, signal)).rejects.toThrow(
      /^telegram_edit_message: invalid input — \/message_id/,
    );
    expect(ops.replaceOwnMessage).not.toHaveBeenCalled();
  });

  it("T1548 M1 react 의 지원하지 않는 emoji·edit 의 빈 text 는 run 이 없어도 공통 문장으로 거절되고 전송 함수를 부르지 않는다", async () => {
    for (const runId of ["run-1", undefined]) {
      const { registry, ops } = makeRegistry({ runId });
      await expect(registry.executeTool("telegram_react", { emoji: "🦄" }, signal)).rejects.toThrow(
        /^telegram_react: invalid input — /,
      );
      await expect(registry.executeTool("telegram_edit_message", { text: "" }, signal)).rejects.toThrow(
        /^telegram_edit_message: invalid input — /,
      );
      expect(ops.reactToIncoming).not.toHaveBeenCalled();
      expect(ops.replaceOwnMessage).not.toHaveBeenCalled();
    }
  });

  it("U-12: run이 없으면 포트를 부르지 않고 실패를 돌려준다", async () => {
    const { registry, ops } = makeRegistry({ runId: undefined });
    const result = await failedPayload(registry.executeTool("telegram_react", { emoji: "👍" }, signal));
    expect(ops.reactToIncoming).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false });
  });

  it("U-13: 로그에 이모지·본문을 싣지 않는다", async () => {
    const { registry, logger } = makeRegistry();
    await registry.executeTool("telegram_react", { emoji: "🔥" }, signal);
    await registry.executeTool("telegram_edit_message", { text: "SECRET_BODY" }, signal);

    const dumped = JSON.stringify(logger.snapshot());
    expect(dumped).not.toContain("SECRET_BODY");
    expect(dumped).not.toContain("🔥");
  });

  it("U-14: 알 수 없는 도구 이름은 같은 문장으로 던진다", async () => {
    const { registry } = makeRegistry();
    await expect(registry.executeTool("telegram_nope", {}, signal)).rejects.toThrow(/unknown tool "telegram_nope"/);
  });
});
