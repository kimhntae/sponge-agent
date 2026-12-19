/**
 * `session.init` 이 자리를 대화에 붙인다(T-942 D6·D7) — 창 열기·`/project use`(`wantsRecent`)만 본인 최근
 * 대화를 따라가고 재연결은 보던 대화를 지킨다. 원격(비루프백) 창은 본인 대화에 붙지 않는다(§5 위험 8).
 * 붙기 판정은 실제 스토어(`FileBackedSessionStore` + 메모리 파일)로 본다.
 */
import { describe, expect, it } from "vitest";
import { buildSessionInitHandler, type SessionInitHandlerDeps } from "../../../../src/adapters/gateway/handlers/session-init-handler.js";
import type { MethodContext } from "../../../../src/adapters/gateway/handler-types.js";
import type { SeatEnterOptions } from "../../../../src/contracts/sessions/store.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { resolveSessionTrust } from "../../../../src/core/routing/session-trust.js";
import { InMemorySessionStore } from "../../../helpers/in-memory-session-store.js";

const CLI_KEY = "project:daily:cli:main";
const TG_KEY = "project:daily:tg:777";

function setup(options: { remoteTrusted?: boolean; enterSeat?: SessionInitHandlerDeps["enterSeat"] } = {}) {
  let clock = 1_800_000_000_000;
  const now = () => (clock += 1000);
  const store = new InMemorySessionStore(undefined, { now });
  const entered: Array<{ key: string; options: SeatEnterOptions }> = [];
  const deps: SessionInitHandlerDeps = {
    logger: new InMemoryStructuredLogger(),
    locale: "ko",
    resolveCliProject: () => ({ ok: true, projectId: "daily" }),
    // The real computation the executor uses: the owner only through loopback, and a WS window is 1:1.
    attachSession: (key, attach) => ({
      ok: true,
      trust: resolveSessionTrust({ ownerVerified: attach.ownerVerified, isDirect: true, sessionKey: key, isRegisteredCron: false }),
    }),
    enterSeat:
      options.enterSeat ??
      ((key, opts) => {
        entered.push({ key, options: opts });
        store.enterSeat(key, opts);
      }),
    deliverMissed: async () => ({ kind: "none" }),
    recordInbox: () => {},
    bypassOn: () => false,
    loadRegistry: () => ({ ok: true, value: { projects: {}, lastProject: {} }, invalidEntries: [] }),
    workspaceDir: (key) => `/home/${key}`,
    systemJobs: () => [],
  };
  const handlers = buildSessionInitHandler(deps);
  const context: MethodContext = {
    remoteTrusted: options.remoteTrusted ?? true,
    connection: { attachSession: () => {}, attachWindow: () => {}, gateway: {} } as unknown as MethodContext["connection"],
  };
  const init = (params: Record<string, unknown>) =>
    handlers["session.init"]!({ cwd: "/tmp", sessionKey: CLI_KEY, ...params }, context) as Promise<Record<string, unknown>>;

  /** 본인 1:1(Telegram) 자리에 턴 하나 있는 대화를 만든다 — CLI 창이 붙을 후보. */
  const ownerTurn = async (fresh = false): Promise<string> => {
    if (fresh) await store.resetSession(TG_KEY);
    const { session } = store.enterSeat(TG_KEY, { kind: "owner-direct", channel: "telegram", pinned: false, follow: false });
    store.markRunAccepted({ sessionKey: TG_KEY, sessionId: session.sessionId, runId: `r-${now()}`, acceptedAt: new Date(now()).toISOString() });
    return session.sessionId;
  };
  const shown = () => store.getSession(CLI_KEY)?.sessionId;
  return { store, entered, init, ownerTurn, shown };
}

describe("session.init — 자리를 대화에 붙인다 (T-942)", () => {
  it("D7 enterSeat 를 CLI 채널·토픽 아님으로, follow = wantsRecent 로 부른다", async () => {
    const t = setup();
    await t.init({ wantsRecent: true });
    await t.init({});
    await t.init({ wantsRecent: false });
    expect(t.entered.map((e) => e.options)).toEqual([
      { kind: "owner-direct", channel: "cli", pinned: false, follow: true },
      { kind: "owner-direct", channel: "cli", pinned: false, follow: false },
      { kind: "owner-direct", channel: "cli", pinned: false, follow: false },
    ]);
    expect(t.entered.every((e) => e.key === CLI_KEY)).toBe(true);
  });

  it("D6 새 CLI 창은 본인의 가장 최근 대화(Telegram 에서 하던 것)에 붙는다", async () => {
    const t = setup();
    const owner = await t.ownerTurn();
    await t.init({ wantsRecent: true });
    expect(t.shown()).toBe(owner);
  });

  it("D7 재연결은 보던 대화를 지키고, 창 열기(wantsRecent)만 새 최근 대화로 옮긴다", async () => {
    const t = setup();
    const first = await t.ownerTurn();
    await t.init({ wantsRecent: true });
    expect(t.shown()).toBe(first);

    const second = await t.ownerTurn(true);
    expect(second).not.toBe(first);

    await t.init({});
    expect(t.shown()).toBe(first);
    await t.init({ wantsRecent: true });
    expect(t.shown()).toBe(second);
  });

  it("원격(비루프백) 창 session.init 은 owner-direct 대화에 붙지 않는다", async () => {
    const t = setup({ remoteTrusted: false });
    const owner = await t.ownerTurn();
    const result = await t.init({ wantsRecent: true });
    expect(result["ok"]).toBe(true);
    expect(t.entered[0]?.options.kind).toBe("third-party");
    expect(t.shown()).toBeDefined();
    expect(t.shown()).not.toBe(owner);
  });

  it("다른 채널 키 거부는 그대로 — 자리를 붙이지 않는다", async () => {
    const entered: string[] = [];
    const t = setup({ enterSeat: (key) => entered.push(key) });
    const handlers = buildSessionInitHandler({
      logger: new InMemoryStructuredLogger(),
      locale: "ko",
      resolveCliProject: () => ({ ok: true, projectId: "daily" }),
      attachSession: () => ({ ok: false, reason: "channel_owned_key" }),
      enterSeat: (key) => entered.push(key),
      deliverMissed: async () => ({ kind: "none" }),
      recordInbox: () => {},
      loadRegistry: () => ({ ok: true, value: { projects: {}, lastProject: {} }, invalidEntries: [] }),
      workspaceDir: (key) => `/home/${key}`,
      systemJobs: () => [],
      bypassOn: () => false,
    });
    const result = (await handlers["session.init"]!({ cwd: "/tmp", sessionKey: TG_KEY }, { remoteTrusted: true })) as Record<string, unknown>;
    expect(result["ok"]).toBe(false);
    expect(entered).toEqual([]);
    expect(t.shown()).toBeUndefined();
  });
});
