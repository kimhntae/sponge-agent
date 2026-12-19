import { describe, it, expect } from "vitest";
import { InputHistoryStore, pushHistory, MAX_HISTORY } from "../../../../../src/adapters/channels/cli/input/useInputHistory.js";

describe("pushHistory", () => {
  it("appends a new entry", () => {
    expect(pushHistory([], "a")).toEqual(["a"]);
    expect(pushHistory(["a"], "b")).toEqual(["a", "b"]);
  });

  it("ignores blank / whitespace-only input", () => {
    expect(pushHistory(["a"], "")).toEqual(["a"]);
    expect(pushHistory(["a"], "   ")).toEqual(["a"]);
  });

  it("drops consecutive duplicates", () => {
    expect(pushHistory(["a"], "a")).toEqual(["a"]);
    expect(pushHistory(["a", "b"], "b")).toEqual(["a", "b"]);
  });

  it("caps at MAX_HISTORY (drops oldest)", () => {
    let list: string[] = [];
    for (let i = 0; i < MAX_HISTORY + 5; i++) list = pushHistory(list, `cmd${i}`);
    expect(list).toHaveLength(MAX_HISTORY);
    expect(list[0]).toBe("cmd5"); // first 5 dropped
    expect(list[list.length - 1]).toBe(`cmd${MAX_HISTORY + 4}`);
  });
});

describe("InputHistoryStore — navigation", () => {
  it("prev walks from newest to oldest, then clamps", () => {
    const h = new InputHistoryStore();
    h.push("first");
    h.push("second");
    expect(h.prev()).toBe("second");
    expect(h.prev()).toBe("first");
    expect(h.prev()).toBe("first"); // underflow clamp
  });

  it("next walks back toward the current draft (null at the end)", () => {
    const h = new InputHistoryStore();
    h.push("first");
    h.push("second");
    h.prev(); // second
    h.prev(); // first
    expect(h.next()).toBe("second");
    expect(h.next()).toBeNull(); // back to current draft
  });

  it("prev on empty history returns null", () => {
    expect(new InputHistoryStore().prev()).toBeNull();
  });

  it("push resets navigation to the current draft", () => {
    const h = new InputHistoryStore();
    h.push("a");
    h.push("b");
    h.prev(); // navigating
    h.push("c");
    expect(h.prev()).toBe("c"); // newest after reset
  });
});
