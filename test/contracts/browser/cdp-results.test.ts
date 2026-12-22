/**
 * CDP 응답 파서 — 브라우저 도구가 손으로 읽던 두 자리(T-1547): `Page.getNavigationHistory`·`Page.frameNavigated`.
 */
import { describe, expect, it } from "vitest";
import {
  parseFrameTree,
  parseDescribedNode,
  parseDialogOpening,
  parseFrameNavigated,
  parseNavigationHistory,
  parseNodeForLocation,
  parseTargetInfo,
} from "../../../src/contracts/browser/cdp-results.js";

describe("parseNavigationHistory", () => {
  it("J1 현재 index 와 엔트리를 그대로 읽는다", () => {
    const history = { currentIndex: 1, entries: [{ url: "a", title: "A" }, { url: "b", title: "B" }] };
    expect(parseNavigationHistory(history)).toEqual({ ok: true, value: history });
  });

  it.each([[{ currentIndex: "1", entries: [] }], [{ currentIndex: 0, entries: "x" }], [null]])("J2 모양이 다르면 거부 — %j", (raw) => {
    expect(parseNavigationHistory(raw).ok).toBe(false);
  });

  it("J3 엔트리의 title 은 선택", () => {
    const parsed = parseNavigationHistory({ currentIndex: 0, entries: [{ url: "a" }] });
    expect(parsed.ok && parsed.value.entries[0]).toEqual({ url: "a" });
  });
});

describe("parseFrameNavigated", () => {
  it("J5 주 프레임은 parentId 가 없고, 하위 프레임은 있다", () => {
    const top = parseFrameNavigated({ frame: { id: "F", url: "u" } });
    expect(top.ok && top.value.frame.parentId).toBeUndefined();
    const sub = parseFrameNavigated({ frame: { id: "F", parentId: "P" } });
    expect(sub.ok && sub.value.frame.parentId).toBe("P");
  });

  it("T-1950 P1·P2 문서의 loaderId 를 읽고, 없어도 받는다", () => {
    const known = parseFrameNavigated({ frame: { id: "F", url: "u", loaderId: "L2" } });
    expect(known.ok && known.value.frame.loaderId).toBe("L2");
    const unknown = parseFrameNavigated({ frame: { id: "F", url: "u" } });
    expect(unknown.ok).toBe(true);
    expect(unknown.ok && unknown.value.frame.loaderId).toBeUndefined();
  });

  it.each([[{}], [{ frame: "x" }], [{ frame: { parentId: 3 } }]])("J5 frame 의 모양이 다르면 거부 — %j", (raw) => {
    expect(parseFrameNavigated(raw).ok).toBe(false);
  });
});

describe("누를 점의 노드 (T-1989)", () => {
  it("F4 노드 번호와 프레임 번호를 읽고, 하나라도 없거나 다르면 거절", () => {
    expect(parseNodeForLocation({ backendNodeId: 7, frameId: "F", nodeId: 0 }).ok).toBe(true);
    for (const raw of [{}, { backendNodeId: 7 }, { frameId: "F" }, { backendNodeId: "7", frameId: "F" }, { backendNodeId: 7, frameId: 1 }]) {
      expect(parseNodeForLocation(raw).ok, JSON.stringify(raw)).toBe(false);
    }
  });

  it("F5 노드 이름을 읽고, 없거나 다르면 거절", () => {
    expect(parseDescribedNode({ node: { nodeName: "IFRAME", nodeId: 0 } }).ok).toBe(true);
    for (const raw of [{}, { node: {} }, { node: { nodeName: 1 } }]) expect(parseDescribedNode(raw).ok, JSON.stringify(raw)).toBe(false);
  });
});

describe("페이지가 띄운 대화상자 (T-1990)", () => {
  it("P1 네 종류를 읽고 더 온 칸은 무시한다", () => {
    for (const type of ["alert", "confirm", "prompt", "beforeunload"]) {
      const parsed = parseDialogOpening({ url: "https://a.com/", message: type === "beforeunload" ? "" : "글", type, hasBrowserHandler: true });
      expect(parsed.ok && parsed.value, type).toMatchObject({ url: "https://a.com/", message: type === "beforeunload" ? "" : "글", type });
    }
  });

  it("P2 모르는 종류나 빠진 칸은 거절한다", () => {
    const good = { url: "u", message: "m", type: "alert" };
    for (const raw of [{ ...good, type: "new" }, { url: "u", type: "alert" }, { message: "m", type: "alert" }, { url: "u", message: "m" }, { ...good, message: 3 }, null]) {
      expect(parseDialogOpening(raw).ok, JSON.stringify(raw)).toBe(false);
    }
  });
});

describe("parseTargetInfo (T-1987)", () => {
  it("N4 대상의 종류를 읽고, 빠진 답은 거절한다", () => {
    for (const type of ["other", "page"]) expect(parseTargetInfo({ targetInfo: { type, url: "" } })).toMatchObject({ ok: true, value: { targetInfo: { type } } });
    for (const bad of [{}, { targetInfo: {} }, { targetInfo: { type: "" } }, null]) expect(parseTargetInfo(bad).ok, JSON.stringify(bad)).toBe(false);
  });
});

describe("프레임 나무 (T-1983)", () => {
  const node = (id: string, childFrames?: unknown) => ({ frame: { id, url: "https://a.com/" }, ...(childFrames === undefined ? {} : { childFrames }) });
  it("C-01 자식이 없거나 비었거나 겹쳐 있어도 통과하고 겹친 모양이 남는다", () => {
    for (const frameTree of [node("T"), node("T", []), node("T", [node("F", [node("G")])])]) expect(parseFrameTree({ frameTree })).toEqual({ ok: true, value: { frameTree } });
    for (const bad of [node("T", [{ frame: { id: 1, url: "x" } }]), node("T", "x"), node("T", [node("F", [{}])])]) expect(parseFrameTree({ frameTree: bad }).ok).toBe(false);
  });
});
