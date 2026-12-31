/**
 * T-2394 — `chat.send` 가 사진을 받는 순서와 답: 먼저 거절할 것을 거절하고, trust root 에서만 저장하고, 저장한 참조로 run 을 시작한다.
 * 신뢰와 저장소는 대역이다 — 신뢰 계산은 `session-executor.test.ts`, 실제 배선은 `chat-send-pictures.e2e.test.ts` 가 본다.
 */
import { describe, expect, it, vi } from "vitest";
import { buildChatHandlers, type ChatPictures } from "../../../src/adapters/gateway/handlers/chat-handlers.js";
import type { InputTrust, SessionTrust } from "../../../src/contracts/projects/context.js";
import type { ProfilesAccessor } from "../../../src/contracts/models/profiles-accessor.js";
import type { SubmittedRunParams } from "../../../src/contracts/runtime.js";
import { isRecord } from "../../../src/contracts/parse.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { makeAgentService } from "../../helpers/mock-agent-service.js";
import { jpeg, png } from "../../helpers/photo-bytes.js";

const KEY = "project:p:cli:main";
const one = { mimeType: "image/jpeg", data: jpeg("첫째 사진의 바이트").toString("base64") };
const two = { mimeType: "image/png", data: png("둘째 사진의 바이트").toString("base64") };
const ACCEPTED = { runId: "run-1", acceptedAt: "2026-12-28T00:00:00.000Z", sessionId: "s", sessionKey: KEY };
const trust = (of: InputTrust): SessionTrust => ({ reach: of === "third-party" ? "third-party" : "owner-only", trust: of });

type Extra = Partial<Omit<Parameters<typeof buildChatHandlers>[0], "agentService" | "logger" | "pictures">>;

function setup(options: { trust?: InputTrust; failSaveAt?: number; locale?: "ko" | "en"; noPictures?: true; connected?: boolean } & { extra?: Extra } = {}) {
  /** 저장과 run 시작이 일어난 순서. */
  const order: string[] = [];
  const runs: SubmittedRunParams[] = [];
  const start = (params: SubmittedRunParams): typeof ACCEPTED => {
    order.push("run");
    runs.push(params);
    return ACCEPTED;
  };
  let saves = 0;
  const save = vi.fn<ChatPictures["save"]>(async () => {
    const n = ++saves;
    // 앞 장일수록 늦게 끝난다 — 참조의 순서가 끝난 순서를 따르면 드러난다.
    for (let i = 0; i < 5 - n; i++) await Promise.resolve();
    if (n === options.failSaveAt) throw new Error("disk full");
    order.push("saved");
    return { id: `ref-${n}` };
  });
  const trustOf = vi.fn(() => trust(options.trust ?? "live-owner"));
  const handlers = buildChatHandlers({
    agentService: makeAgentService({
      runAgent: start,
      startAgentRequest: (params) => ({ accepted: start(params), finalSnapshotPromise: new Promise(() => undefined) }),
    }),
    logger: new InMemoryStructuredLogger(),
    ...(options.noPictures ? {} : { pictures: { trustOf, save, locale: options.locale ?? "ko" } }),
    ...options.extra,
  });
  const push = vi.fn();
  const registerRun = vi.fn();
  const context = options.connected ? { connection: { connId: "c", gateway: { registerRun }, push } as never, requestId: "r" } : {};
  /** 답을 돌려준다 — 연결이 있으면 밀어 보낸 첫 응답의 payload, 핸들러가 직접 답했으면 그 값. */
  const send = async (params: Record<string, unknown>): Promise<unknown> => {
    const answer = await handlers["chat.send"]!({ sessionKey: KEY, ...params }, context);
    if (isRecord(answer)) return answer;
    return (push.mock.calls[0]?.[0] as { payload: unknown }).payload;
  };
  return { send, save, trustOf, runs, order, push, registerRun };
}

describe.each([["연결 없음", false], ["연결 있음", true]])("chat.send 의 사진 — %s (T-2394)", (_label, connected) => {
  it.each([[undefined], [[]]])("H1 사진이 없으면(%j) 신뢰·저장을 보지 않고 지금과 같다", async (pictures) => {
    const t = setup({ connected });
    const answer = await t.send({ message: " hi ", ...(pictures ? { pictures } : {}) });
    expect(t.trustOf).not.toHaveBeenCalled();
    expect(t.save).not.toHaveBeenCalled();
    expect(t.runs).toHaveLength(1);
    expect(t.runs[0]).not.toHaveProperty("pictures");
    expect(t.runs[0]!.message).toBe(" hi ");
    expect(answer).toStrictEqual({ ...ACCEPTED, status: "accepted" });
  });

  it("H2 소유자의 사진은 보낸 순서로 모두 저장한 뒤 참조로 run 에 넘긴다", async () => {
    const t = setup({ connected });
    const answer = await t.send({ message: "비교해줘", pictures: [one, two] });
    expect(t.save.mock.calls).toEqual([[KEY, one], [KEY, two]]);
    expect(t.order).toEqual(["saved", "saved", "run"]);
    expect(t.runs[0]!.pictures).toEqual([{ id: "ref-1" }, { id: "ref-2" }]);
    expect(t.runs[0]!.message).toBe("[사진 2장] 비교해줘");
    expect(answer).toStrictEqual({ ...ACCEPTED, status: "accepted", pictures: 2 });
    for (const { data } of [one, two]) expect(JSON.stringify(t.runs)).not.toContain(data);
  });

  it.each(["", "  "])("H3 글이 %j 면 표시만 남긴다", async (message) => {
    const t = setup({ connected });
    await t.send({ message, pictures: [one] });
    expect(t.runs.map((run) => run.message)).toEqual(["[사진 1장]"]);
  });

  it.each(["third-party", "deferred-owner"] as const)("H4 trust root 가 아니면(%s) 사진을 빼고 글만 실행하고 0장이라고 답한다", async (of) => {
    const t = setup({ connected, trust: of });
    const answer = await t.send({ message: "글", pictures: [one] });
    expect(t.save).not.toHaveBeenCalled();
    expect(t.runs).toHaveLength(1);
    expect(t.runs[0]!.message).toBe("글");
    expect(t.runs[0]).not.toHaveProperty("pictures");
    expect(answer).toMatchObject({ status: "accepted", pictures: 0 });
  });

  it.each(["", "  "])("H5 trust root 가 아니고 글이 %j 면 run 없이 이유를 답한다", async (message) => {
    const texts: string[] = [];
    for (const locale of ["ko", "en"] as const) {
      const t = setup({ connected, trust: "third-party", locale });
      const answer = await t.send({ message, pictures: [one] });
      expect(answer).toStrictEqual({ ok: false, reason: "pictures-owner-only", text: expect.any(String) });
      texts.push((answer as { text: string }).text);
      expect(t.order).toEqual([]);
      expect(t.save).not.toHaveBeenCalled();
      expect(t.push).not.toHaveBeenCalled();
      expect(t.registerRun).not.toHaveBeenCalled();
    }
    expect(texts[0]).not.toBe(texts[1]);
    expect(texts[1]).not.toMatch(/[가-힣]/);
  });

  it("H6 삭제된 프로젝트면 저장하지 않는다", async () => {
    const t = setup({ connected, extra: { admission: { isProjectRegistered: () => false, locale: "ko" } } });
    expect(await t.send({ message: "글", pictures: [one] })).toMatchObject({ reason: "project-deleted" });
    expect(t.save).not.toHaveBeenCalled();
    expect(t.runs).toEqual([]);
  });

  it("H7 끈 스킬은 표시를 붙이기 전의 글로 알아보고 저장하지 않는다", async () => {
    const t = setup({ connected, extra: { turnedOffSkills: { admin: { isTurnedOff: async (_key, name) => name === "weather" }, locale: "ko" } } });
    expect(await t.send({ message: "/weather 서울", pictures: [one] })).toMatchObject({ reason: "skill-turned-off", name: "weather" });
    expect(t.save).not.toHaveBeenCalled();
    expect(t.runs).toEqual([]);
  });

  it.each([["소유자", "live-owner", "글"], ["trust root 아님·빈 글", "third-party", ""]] as const)(
    "H8 기본 모델 불일치가 먼저다 — %s",
    async (_who, of, message) => {
      const profilesAccessor = {
        getProfiles: async () => ({ profiles: [], defaultModelMismatch: { matched: false, savedProfileId: "a", fallbackProfileId: "b" } }),
        pickerProfiles: () => [],
      } as unknown as ProfilesAccessor;
      const t = setup({ connected, trust: of, extra: { profilesAccessor, configPath: "/없는/설정.json" } });
      expect(await t.send({ message, pictures: [one] })).toMatchObject({ reason: "default-model-mismatch" });
      expect(t.save).not.toHaveBeenCalled();
      expect(t.runs).toEqual([]);
    },
  );

  it("H9 한 장이라도 저장하지 못하면 run 없이 실패한다", async () => {
    const t = setup({ connected, failSaveAt: 2 });
    await expect(t.send({ message: "글", pictures: [one, two, one] })).rejects.toThrow("disk full");
    expect(t.runs).toEqual([]);
    expect(t.registerRun).not.toHaveBeenCalled();
    expect(t.push).not.toHaveBeenCalled();
  });
});

describe("chat.send 의 사진 — 배선과 검사 (T-2394)", () => {
  it("H10 사진을 보관할 배선이 없으면 글만 실행하고 0장이라고 답한다", async () => {
    const t = setup({ noPictures: true });
    expect(await t.send({ message: "글", pictures: [one] })).toMatchObject({ status: "accepted", pictures: 0 });
    expect(t.runs.map((run) => run.message)).toEqual(["글"]);
    await expect(t.send({ message: "", pictures: [one] })).rejects.toMatchObject({ gatewayError: { code: "INVALID_REQUEST" } });
  });

  it("H11 틀린 사진이 하나라도 있으면 신뢰·저장·run 에 닿지 않는다", async () => {
    const t = setup();
    await expect(t.send({ message: "글", pictures: [one, { ...two, mimeType: "image/jpeg" }] })).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
    });
    expect(t.trustOf).not.toHaveBeenCalled();
    expect(t.save).not.toHaveBeenCalled();
    expect(t.runs).toEqual([]);
  });
});
