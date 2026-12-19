/**
 * T-1240 — 보관함 전달 절차 하나: 꺼내기 → 보내기 → 실패 시 되넣기 → 성공 시 전달 확인. Telegram 과 CLI 가 같이 쓴다.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMissedDelivery } from "../../../src/app/projects/missed-delivery.js";
import type { MissedNotification, MissedNotifications } from "../../../src/contracts/gateway/missed-notifications.js";
import type { MissedDeliveryOutcome } from "../../../src/contracts/projects/missed-delivery.js";
import { CommandLaneRegistry } from "../../../src/core/concurrency/command-lane.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { MissedInbox } from "../../../src/platform/projects/missed-inbox.js";

const KEPT: MissedNotifications = { items: [{ kind: "notice", sessionKey: "project:p:cli:main", text: "a", ts: 1 }], dropped: 0 };

function fakeInbox(options: { taken?: MissedNotifications | undefined; putBackThrows?: Error; confirmThrows?: Error } = {}) {
  const calls: string[] = [];
  const ids: string[] = [];
  const inbox = {
    take: (projectId: string) => {
      calls.push("take");
      ids.push(projectId);
      return "taken" in options ? options.taken : KEPT;
    },
    putBack: (projectId: string) => {
      calls.push("putBack");
      ids.push(projectId);
      if (options.putBackThrows) throw options.putBackThrows;
      return true;
    },
    confirmTaken: (projectId: string) => {
      calls.push("confirm");
      ids.push(projectId);
      if (options.confirmThrows) throw options.confirmThrows;
    },
  };
  return { calls, ids, deliver: createMissedDelivery(inbox, new CommandLaneRegistry()) };
}

describe("createMissedDelivery (T-1240)", () => {
  it("M1 꺼낼 것이 없으면 none, send 를 부르지 않는다", async () => {
    const f = fakeInbox({ taken: undefined });
    const outcome = await f.deliver("p", () => {
      f.calls.push("send");
      return true;
    });
    expect(outcome).toEqual({ kind: "none" });
    expect(f.calls).toEqual(["take"]);
  });

  it("M2 보내면 확인하고 꺼낸 것을 그대로 돌려준다", async () => {
    const f = fakeInbox();
    const outcome = await f.deliver("p", async () => {
      f.calls.push("send");
      return true;
    });
    expect(outcome).toEqual({ kind: "delivered", missed: KEPT });
    expect(f.calls).toEqual(["take", "send", "confirm"]);
  });

  it("M3 보일 것이 없으면 none — 되넣지도 확인하지도 않는다", async () => {
    const f = fakeInbox();
    const outcome = await f.deliver("p", () => {
      f.calls.push("send");
      return false;
    });
    expect(outcome).toEqual({ kind: "none" });
    expect(f.calls).toEqual(["take", "send"]);
  });

  it("M4 보내기가 던지면 되넣고 failed(restored)", async () => {
    const f = fakeInbox();
    const outcome = await f.deliver("p", () => {
      f.calls.push("send");
      throw new Error("E");
    });
    expect(outcome).toEqual({ kind: "failed", error: "E", restored: true });
    expect(f.calls).toEqual(["take", "send", "putBack"]);
  });

  it("M5 되넣기도 던지면 failed(restored false) + putBackError, reject 하지 않는다", async () => {
    const f = fakeInbox({ putBackThrows: new Error("P") });
    const outcome = await f.deliver("p", () => {
      f.calls.push("send");
      throw new Error("E");
    });
    expect(outcome).toEqual({ kind: "failed", error: "E", restored: false, putBackError: "P" });
    expect(f.calls).toEqual(["take", "send", "putBack"]);
  });

  it("T-2014 G1 G2 일부만 나갔으면 남은 것만 한 번 되넣고 failed, 되넣기가 던져도 reject 하지 않는다", async () => {
    const left = { items: [], dropped: 2 };
    const backs: unknown[] = [];
    const partly = (putBack: () => boolean) =>
      createMissedDelivery(
        {
          take: () => KEPT,
          putBack: (_projectId, missed) => (backs.push(missed), putBack()),
          confirmTaken: () => expect.unreachable(),
        },
        new CommandLaneRegistry(),
      )("p", () => ({ left, error: "E" }));
    await expect(partly(() => true)).resolves.toEqual({ kind: "failed", error: "E", restored: true });
    expect(backs).toEqual([left]);
    const throwing = partly(() => {
      throw new Error("P");
    });
    await expect(throwing).resolves.toEqual({ kind: "failed", error: "E", restored: false, putBackError: "P" });
  });

  it("M6 확인이 던지면 delivered + confirmError, reject 하지 않고 되넣지 않는다", async () => {
    const f = fakeInbox({ confirmThrows: new Error("C") });
    const outcome = await f.deliver("p", () => {
      f.calls.push("send");
      return true;
    });
    expect(outcome).toEqual({ kind: "delivered", missed: KEPT, confirmError: "C" });
    expect(f.calls).toEqual(["take", "send", "confirm"]);
  });

  it("M7 꺼내기·되넣기·확인이 모두 같은 projectId 로 불린다", async () => {
    const ok = fakeInbox();
    await ok.deliver("alpha", () => true);
    const failed = fakeInbox();
    await failed.deliver("alpha", () => {
      throw new Error("E");
    });
    expect([...ok.ids, ...failed.ids]).toEqual(["alpha", "alpha", "alpha", "alpha"]);
  });
});

describe("createMissedDelivery — 손상 표지만 있는 묶음 (T-1317)", () => {
  const DAMAGE_ONLY: MissedNotifications = {
    items: [],
    dropped: 0,
    damage: [{ kind: "corrupt", ts: 1, backupPath: "/s/p/missed.json.corrupt-1" }],
  };

  it("DM-D1 표지만 있어도 none 이 아니다 — send 1회, 확인, 결과에 표지 그대로", async () => {
    const calls: string[] = [];
    const deliver = createMissedDelivery(
      {
        take: () => DAMAGE_ONLY,
        putBack: () => true,
        confirmTaken: () => void calls.push("confirm"),
      },
      new CommandLaneRegistry(),
    );
    const outcome = await deliver("p", (missed) => {
      calls.push("send");
      expect(missed).toEqual(DAMAGE_ONLY);
      return true;
    });
    expect(calls).toEqual(["send", "confirm"]);
    expect(outcome).toEqual({ kind: "delivered", missed: DAMAGE_ONLY });
  });

  it("DM-D2 send 가 던지면 표지가 든 묶음 그대로 putBack, failed(restored)", async () => {
    const putBacks: MissedNotifications[] = [];
    const deliver = createMissedDelivery(
      {
        take: () => DAMAGE_ONLY,
        putBack: (_projectId, missed) => {
          putBacks.push(missed);
          return true;
        },
        confirmTaken: () => {},
      },
      new CommandLaneRegistry(),
    );
    const outcome = await deliver("p", () => {
      throw new Error("send failed");
    });
    expect(putBacks).toEqual([DAMAGE_ONLY]);
    expect(outcome).toMatchObject({ kind: "failed", restored: true });
  });
});

describe("createMissedDelivery — 같은 프로젝트의 전달은 한 번에 하나 (T-1823)", () => {
  let root: string;
  const inboxFile = (id: string): string => path.join(root, "state", id, "missed-notifications.json");
  /** 같은 폴더 위의 새 인스턴스 — 재시작이 보는 것. */
  const makeInbox = (): MissedInbox =>
    new MissedInbox({
      projectDir: (id) => path.join(root, id),
      inboxFile,
      takenFile: (id) => `${inboxFile(id)}.taken`,
      logger: new InMemoryStructuredLogger(),
      now: () => 1_700_000_000_000,
    });
  const note = (text: string): MissedNotification => ({ kind: "notice", sessionKey: "project:p1:cli:main", text, ts: 1 });
  const texts = (missed: MissedNotifications): string[] => missed.items.map((item) => item.text);
  type SendLog = { sent: string[][]; running: number; maxRunning: number };
  const newLog = (): SendLog => ({ sent: [], running: 0, maxRunning: 0 });

  /** 테스트가 손으로 풀거나(성공) 던지게 하는 send — 받은 묶음과 동시에 돈 send 수를 적는다. 타이머를 쓰지 않는다. */
  function heldSend(log: SendLog) {
    let release: (value: boolean) => void = () => {};
    let fail: (err: Error) => void = () => {};
    let entered: () => void = () => {};
    const started = new Promise<void>((resolve) => (entered = resolve));
    const send = (missed: MissedNotifications): Promise<boolean> => {
      log.running += 1;
      log.maxRunning = Math.max(log.maxRunning, log.running);
      entered();
      return new Promise<boolean>((resolve, reject) => {
        release = (value) => {
          if (value) log.sent.push(texts(missed));
          log.running -= 1;
          resolve(value);
        };
        fail = (err) => {
          log.running -= 1;
          reject(err);
        };
      });
    };
    return { send, started, release: (value = true) => release(value), fail: (err: Error) => fail(err) };
  }

  /** 줄 선 전달이 (막혀 있지 않다면) 앞으로 나아갈 만큼 마이크로태스크를 비운다. */
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  };

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "sponge-missed-overlap-"));
    for (const id of ["p1", "p2"]) {
      mkdirSync(path.join(root, id));
      mkdirSync(path.join(root, "state", id), { recursive: true });
    }
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("T-1823 MO-1 앞 전달이 보내는 중에 둘째 전달이 와도 같은 묶음은 한 번만 나간다", async () => {
    const inbox = makeInbox();
    const deliver = createMissedDelivery(inbox, new CommandLaneRegistry());
    const log = newLog();
    expect(inbox.append("p1", note("a"))).toBe(true);
    const first = heldSend(log);
    const firstDone = deliver("p1", first.send);
    await first.started;
    expect(inbox.append("p1", note("b"))).toBe(true);
    const second = heldSend(log);
    const secondDone = deliver("p1", second.send);
    await settle();
    first.release();
    await second.started;
    second.release();
    const [one, two] = await Promise.all([firstDone, secondDone]);
    expect(log.sent.flat()).toEqual(["a", "b"]);
    expect(log.maxRunning).toBe(1);
    expect(one.kind === "delivered" && texts(one.missed)).toEqual(["a"]);
    expect(two.kind === "delivered" && texts(two.missed)).toEqual(["b"]);
  });

  it("T-1823 MO-2 앞 전달의 확정이 둘째가 꺼낸 것을 지우지 않는다 — 그 사이 재시작해도 새 항목이 남는다", async () => {
    const inbox = makeInbox();
    const deliver = createMissedDelivery(inbox, new CommandLaneRegistry());
    const log = newLog();
    expect(inbox.append("p1", note("a"))).toBe(true);
    const first = heldSend(log);
    const firstDone = deliver("p1", first.send);
    await first.started;
    expect(inbox.append("p1", note("b"))).toBe(true);
    const second = heldSend(log);
    const secondDone = deliver("p1", second.send);
    await settle();
    first.release();
    await firstDone;
    await second.started;
    // 둘째 send 가 아직 도는 중 — 지금 재시작해도 디스크에 b 가 있어야 하고, 확정된 a 는 없어야 한다.
    const restarted = makeInbox();
    restarted.recoverTaken("p1");
    const left = restarted.take("p1");
    expect(left && texts(left)).toEqual(["b"]);
    second.release();
    expect((await secondDone).kind).toBe("delivered");
  });

  it("T-1823 MO-3 기다림은 같은 프로젝트에만 — 다른 프로젝트 전달은 앞 전달을 기다리지 않는다", async () => {
    const takes: string[] = [];
    const deliver = createMissedDelivery(
      {
        take: (projectId) => {
          takes.push(projectId);
          return KEPT;
        },
        putBack: () => true,
        confirmTaken: () => {},
      },
      new CommandLaneRegistry(),
    );
    const first = heldSend(newLog());
    const firstDone = deliver("p1", first.send);
    await first.started;
    const secondDone = deliver("p1", () => true);
    const other = await deliver("p2", () => true);
    await settle();
    expect(other.kind).toBe("delivered");
    expect(takes).toEqual(["p1", "p2"]);
    first.release();
    await Promise.all([firstDone, secondDone]);
    expect(takes).toEqual(["p1", "p2", "p1"]);
  });

  it("T-1823 MO-4 앞 전달의 보내기가 실패해도 뒤 전달이 돌고, 되돌린 항목을 받아 보낸다", async () => {
    const inbox = makeInbox();
    const deliver = createMissedDelivery(inbox, new CommandLaneRegistry());
    const log = newLog();
    expect(inbox.append("p1", note("a"))).toBe(true);
    const first = heldSend(log);
    const firstDone = deliver("p1", first.send);
    await first.started;
    const secondHanded: string[][] = [];
    const secondDone = deliver("p1", (missed) => {
      secondHanded.push(texts(missed));
      return true;
    });
    await settle();
    first.fail(new Error("E"));
    expect(await firstDone).toEqual({ kind: "failed", error: "E", restored: true });
    const second = await secondDone;
    expect(second.kind === "delivered" && texts(second.missed)).toEqual(["a"]);
    expect([...log.sent, ...secondHanded].flat()).toEqual(["a"]);
  });

  it("T-1823 MO-5 같은 프로젝트 전달 셋이 줄을 서도 항목 중복·누락이 없고 순서가 그대로다", async () => {
    const inbox = makeInbox();
    const deliver = createMissedDelivery(inbox, new CommandLaneRegistry());
    const log = newLog();
    expect(inbox.append("p1", note("a"))).toBe(true);
    const first = heldSend(log);
    const second = heldSend(log);
    const firstDone = deliver("p1", first.send);
    await first.started;
    expect(inbox.append("p1", note("b"))).toBe(true);
    const secondDone = deliver("p1", second.send);
    expect(inbox.append("p1", note("c"))).toBe(true);
    const thirdDone = deliver("p1", (missed) => {
      log.sent.push(texts(missed));
      return true;
    });
    await settle();
    first.release();
    await second.started;
    second.release();
    const outcomes = await Promise.all([firstDone, secondDone, thirdDone]);
    expect(log.sent.flat()).toEqual(["a", "b", "c"]);
    expect(log.maxRunning).toBe(1);
    expect(outcomes.every((o) => o.kind === "delivered" || o.kind === "none")).toBe(true);
  });

  it("T-1823 MO-6 보내기 안에서 다른 프로젝트 전달을 불러도 둘 다 끝난다", async () => {
    const inbox = makeInbox();
    const deliver = createMissedDelivery(inbox, new CommandLaneRegistry());
    expect(inbox.append("p1", note("a"))).toBe(true);
    expect(inbox.append("p2", note("x"))).toBe(true);
    let inner: MissedDeliveryOutcome | undefined;
    const outer = await deliver("p1", async () => {
      inner = await deliver("p2", () => true);
      return true;
    });
    expect(outer.kind).toBe("delivered");
    expect(inner?.kind).toBe("delivered");
  });
});
