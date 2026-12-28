/** T-2229 — 대화별 줄과 앨범 모으기. 시각은 손으로 움직이는 시계다. */
import { describe, expect, it } from "vitest";
import { TelegramPhotoIntake, type Conversation, type PhotoFrame } from "../../../../src/adapters/channels/telegram/photo-intake.js";

const A: Conversation = { convKey: "1", place: { chatId: 1 } };
const B: Conversation = { convKey: "1:7", place: { chatId: 1, topicId: 7 } };
const frame = (messageId: number, caption = ""): PhotoFrame => ({ messageId, caption, sizes: [], forwarded: false });
const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

function setup() {
  let now = 0;
  let timers: { at: number; fn: () => void }[] = [];
  const failures: unknown[] = [];
  const done: string[] = [];
  const intake = new TelegramPhotoIntake({
    timers: {
      set: (fn, ms) => {
        timers.push({ at: now + ms, fn });
        return {};
      },
    },
    onFailure: async (place, error) => {
      failures.push([place, error]);
    },
  });
  const advance = async (ms: number): Promise<void> => {
    now += ms;
    const due = timers.filter((t) => t.at <= now);
    timers = timers.filter((t) => t.at > now);
    for (const t of due) t.fn();
    await flush();
  };
  /** 끝나면 메시지 번호를 적는 사진 작업. 취소됐으면 적지 않는다. */
  const record = async (frames: readonly PhotoFrame[], signal: AbortSignal): Promise<void> => {
    if (!signal.aborted) done.push(frames.map((f) => f.messageId).join("+"));
  };
  /** 풀어 줄 때까지 끝나지 않는 사진 작업. */
  const held = () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { release, job: async (frames: readonly PhotoFrame[], signal: AbortSignal) => gate.then(() => record(frames, signal)) };
  };
  const text = (name: string) => async (): Promise<void> => {
    done.push(name);
  };
  return { intake, advance, done, failures, record, held, text };
}

describe("앨범 (T-2229)", () => {
  it("A1 마지막 장 뒤 500ms 조용하면 한 턴이 된다", async () => {
    const t = setup();
    for (const id of [1, 2, 3]) {
      t.intake.addPhoto(A, "g", frame(id), t.record);
      if (id < 3) await t.advance(300);
    }
    await t.advance(499);
    expect(t.done).toEqual([]);
    await t.advance(1);
    expect(t.done).toEqual(["1+2+3"]);
    expect(t.intake.isBusy(A.convKey)).toBe(false);
  });

  it("A4·A5 묶음이나 대화가 다르면 섞이지 않는다", async () => {
    const t = setup();
    t.intake.addPhoto(A, "g", frame(1), t.record);
    t.intake.addPhoto(A, "h", frame(2), t.record);
    t.intake.addPhoto(B, "g", frame(3), t.record);
    t.intake.addPhoto(A, "g", frame(4), t.record);
    await t.advance(500);
    expect([...t.done].sort()).toEqual(["1+4", "2", "3"]);
    expect(t.done.indexOf("1+4")).toBeLessThan(t.done.indexOf("2"));
  });

  it("A8 묶음 번호가 없으면 기다리지 않는다", async () => {
    const t = setup();
    t.intake.addPhoto(A, undefined, frame(1), t.record);
    await flush();
    expect(t.done).toEqual(["1"]);
  });

  it("L10·L10b·L10c 취소한 앨범의 늦은 장은 버리고, 사이에 온 글과 다른 앨범은 돈다", async () => {
    const t = setup();
    t.intake.addPhoto(A, "g", frame(1), t.record);
    expect(t.intake.cancelFirst(A.convKey)).toBe(true);
    expect(t.intake.isBusy(A.convKey)).toBe(false);
    await t.advance(300);
    t.intake.addPhoto(A, "g", frame(2), t.record);
    t.intake.enqueueText(A, t.text("글"));
    t.intake.addPhoto(A, "h", frame(9), t.record);
    await t.advance(300);
    t.intake.addPhoto(A, "g", frame(3), t.record);
    await t.advance(500);
    expect(t.done).toEqual(["글", "9"]);
    // 조용해진 뒤에는 표식이 남지 않는다.
    t.intake.addPhoto(A, "g", frame(4), t.record);
    await t.advance(500);
    expect(t.done).toEqual(["글", "9", "4"]);
  });

  it("G8f dropAlbum 은 모인 장과 뒤에 올 장을 모두 버린다", async () => {
    const t = setup();
    t.intake.addPhoto(A, "g", frame(1), t.record);
    t.intake.dropAlbum(A.convKey, "g");
    t.intake.addPhoto(A, "g", frame(3), t.record);
    t.intake.dropAlbum(A.convKey, "h");
    t.intake.addPhoto(A, "h", frame(5), t.record);
    await t.advance(500);
    expect(t.done).toEqual([]);
    expect(t.intake.isBusy(A.convKey)).toBe(false);
  });
});

describe("대화별 줄 (T-2229)", () => {
  it("L1·L4 같은 대화만 기다리고 순서를 지킨다", async () => {
    const t = setup();
    const { release, job } = t.held();
    t.intake.addPhoto(A, undefined, frame(1), job);
    t.intake.enqueueText(A, t.text("글1"));
    t.intake.enqueueText(A, t.text("글2"));
    expect(t.intake.isBusy(B.convKey)).toBe(false);
    t.intake.addPhoto(B, undefined, frame(2), t.record);
    await flush();
    expect(t.done).toEqual(["2"]);
    release();
    await flush();
    expect(t.done).toEqual(["2", "1", "글1", "글2"]);
  });

  it("L9 취소는 맨 앞 사진 글 하나다", async () => {
    const t = setup();
    const a = t.held();
    t.intake.addPhoto(A, undefined, frame(1), a.job);
    t.intake.addPhoto(A, undefined, frame(2), t.record);
    t.intake.enqueueText(A, t.text("글"));
    expect(t.intake.cancelFirst(A.convKey)).toBe(true);
    a.release();
    await flush();
    expect(t.done).toEqual(["2", "글"]);
    expect(t.intake.cancelFirst(A.convKey)).toBe(false);
  });

  it("취소는 글을 건드리지 않고, 이미 취소한 것 다음의 사진을 고른다", async () => {
    const t = setup();
    const a = t.held();
    t.intake.addPhoto(A, undefined, frame(1), a.job);
    t.intake.enqueueText(A, t.text("글"));
    t.intake.addPhoto(A, undefined, frame(2), t.record);
    expect([1, 2, 3].map(() => t.intake.cancelFirst(A.convKey))).toEqual([true, true, false]);
    a.release();
    await flush();
    expect(t.done).toEqual(["글"]);
  });

  it("H6·H7 풀린 사진은 도는 것 바로 다음, 기다리던 글보다 앞에 선다", async () => {
    const t = setup();
    const b = t.held();
    t.intake.addPhoto(A, undefined, frame(2), b.job);
    t.intake.enqueueText(A, t.text("글"));
    t.intake.enqueueReleased(A, async () => void t.done.push("풀린 사진"));
    b.release();
    await flush();
    expect(t.done).toEqual(["2", "풀린 사진", "글"]);
  });

  it("L12 던진 작업은 한 번 알리고 뒤의 글이 돈다", async () => {
    const t = setup();
    const boom = new Error("boom");
    t.intake.addPhoto(A, undefined, frame(1), async () => {
      throw boom;
    });
    t.intake.enqueueText(A, t.text("글"));
    await flush();
    expect(t.failures).toEqual([[A.place, boom]]);
    expect(t.done).toEqual(["글"]);
  });

  it("L14 멈추면 남은 것이 돌지 않는다", async () => {
    const t = setup();
    const a = t.held();
    t.intake.addPhoto(A, undefined, frame(1), a.job);
    t.intake.enqueueText(A, t.text("글"));
    t.intake.addPhoto(B, "g", frame(2), t.record);
    t.intake.stop();
    a.release();
    await t.advance(500);
    t.intake.addPhoto(A, undefined, frame(3), t.record);
    await flush();
    expect(t.done).toEqual([]);
  });
});
