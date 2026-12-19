/**
 * T-1318 — 사용자 데이터 저장소의 손상 보고를 소유자 알림으로 바꾸는 객체.
 * 손상은 옮길 때마다, 읽기 불가는 (저장소·프로젝트·파일)별 기동당 한 번. 연결 전 보고는 연결 때 순서대로 나간다.
 * T-1345 — 대화 목록 거부 항목(rejected)은 손상처럼 거르지 않는다(저장소가 사본을 만든 그 한 번만 보고한다).
 */
import { describe, expect, it } from "vitest";
import { UserStoreDamageNotice } from "../../../src/app/notifications/user-store-damage.js";
import type { UserStore, UserStoreProblem } from "../../../src/contracts/projects/user-store-problem.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { userStoreDamageLine } from "../../../src/entrypoints/gateway/gateway-text.js";

const STORES: UserStore[] = ["rollbackCandidates", "conversationList", "structureReview"];
const corrupt = (store: UserStore, projectId = "p", p = `/s/${store}.json.corrupt-1`): UserStoreProblem => ({
  store,
  kind: "corrupt",
  projectId,
  path: p,
});
const unreadable = (store: UserStore, projectId = "p", p = `/s/${store}.json`): UserStoreProblem => ({
  store,
  kind: "unreadable",
  projectId,
  path: p,
});

const quarantineFailed = (store: UserStore, projectId = "p", p = `/s/${store}.json`): UserStoreProblem => ({
  store,
  kind: "quarantine_failed",
  projectId,
  path: p,
});

function make(locale: "ko" | "en" = "ko") {
  const logger = new InMemoryStructuredLogger();
  const notice = new UserStoreDamageNotice({ format: (p) => userStoreDamageLine(locale, p), logger });
  const sent: { projectId: string; text: string }[] = [];
  return { notice, logger, sent, send: (projectId: string, text: string) => void sent.push({ projectId, text }) };
}

describe("UserStoreDamageNotice (T-1318)", () => {
  it("USD-N-1 연결 전 보고는 연결 때 순서대로 한 번씩 나가고, 다시 나가지 않는다", () => {
    const { notice, sent, send } = make();
    notice.report(corrupt("rollbackCandidates", "a"));
    notice.report(unreadable("conversationList", "b"));
    notice.report(corrupt("structureReview", "c"));
    expect(sent).toEqual([]);
    notice.connect(send);
    expect(sent.map((s) => s.projectId)).toEqual(["a", "b", "c"]);
    notice.connect(send);
    expect(sent).toHaveLength(3);
  });

  it("USD-N-2 연결 뒤 보고는 바로 나간다", () => {
    const { notice, sent, send } = make();
    notice.connect(send);
    notice.report(corrupt("rollbackCandidates"));
    expect(sent).toHaveLength(1);
  });

  it("USD-N-3 같은 읽기 불가는 한 번, 저장소·프로젝트·경로 중 하나라도 다르면 각각", () => {
    const { notice, sent, send } = make();
    notice.connect(send);
    for (let i = 0; i < 3; i++) notice.report(unreadable("conversationList"));
    expect(sent).toHaveLength(1);
    notice.report(unreadable("rollbackCandidates", "p", "/s/conversationList.json"));
    notice.report(unreadable("conversationList", "q"));
    notice.report(unreadable("conversationList", "p", "/s/other.json"));
    expect(sent).toHaveLength(4);
  });

  it("USD-N-4 손상은 거르지 않는다 — 옮길 때마다", () => {
    const { notice, sent, send } = make();
    notice.connect(send);
    notice.report(corrupt("structureReview", "p", "/x.corrupt-1"));
    notice.report(corrupt("structureReview", "p", "/x.corrupt-2"));
    expect(sent).toHaveLength(2);
  });

  it("USD-N-5 보내는 중에 같은 읽기 불가가 다시 보고돼도 한 번만 나간다(연결 전·후)", () => {
    for (const connectFirst of [true, false]) {
      const { notice, sent } = make();
      const send = (projectId: string, text: string) => {
        sent.push({ projectId, text });
        notice.report(unreadable("conversationList"));
      };
      if (connectFirst) notice.connect(send);
      notice.report(unreadable("conversationList"));
      if (!connectFirst) notice.connect(send);
      expect(sent).toHaveLength(1);
    }
  });

  it("USD-N-6 새 인스턴스(다음 기동)는 같은 읽기 불가를 다시 한 번 알린다", () => {
    for (let start = 0; start < 2; start++) {
      const { notice, sent, send } = make();
      notice.connect(send);
      notice.report(unreadable("rollbackCandidates"));
      notice.report(unreadable("rollbackCandidates"));
      expect(sent).toHaveLength(1);
    }
  });

  it.each(["ko", "en"] as const)("USD-N-7 %s 문구 — 프로젝트·이름표·경로가 채워지고 종류·저장소마다 다르다", (locale) => {
    const { notice, sent, send } = make(locale);
    notice.connect(send);
    for (const store of STORES) {
      notice.report(corrupt(store, "proj-x"));
      notice.report(unreadable(store, "proj-x"));
    }
    expect(sent).toHaveLength(6);
    for (const { text } of sent) {
      expect(text).toContain("proj-x");
      expect(text).not.toContain("{{");
    }
    STORES.forEach((store, i) => {
      expect(sent[i * 2]!.text).toContain(`/s/${store}.json.corrupt-1`);
      expect(sent[i * 2 + 1]!.text).toContain(`/s/${store}.json`);
    });
    expect(new Set(sent.map((s) => s.text)).size).toBe(6);
    // The store label is what differs between stores of the same kind, so the texts differ apart from the path.
    const withoutPath = sent.map((s, i) => s.text.replace(i % 2 === 0 ? /\S*corrupt-1/ : /\/s\/\S*\.json/, ""));
    expect(new Set([withoutPath[0], withoutPath[2], withoutPath[4]]).size).toBe(3);
    expect(withoutPath[0]).not.toBe(withoutPath[1]);
  });

  it("USD-N-8 send 가 던지거나 거부해도 report 는 던지지 않고 다음 보고는 나간다", async () => {
    const { notice, logger } = make();
    const sent: string[] = [];
    let call = 0;
    notice.connect(async (projectId) => {
      call++;
      if (call === 1) throw new Error("boom");
      sent.push(projectId);
    });
    expect(() => notice.report(corrupt("rollbackCandidates", "a"))).not.toThrow();
    const sync = make();
    sync.notice.connect(() => {
      throw new Error("sync boom");
    });
    expect(() => sync.notice.report(corrupt("rollbackCandidates", "a"))).not.toThrow();
    notice.report(corrupt("rollbackCandidates", "b"));
    await Promise.resolve();
    await Promise.resolve();
    expect(sent).toEqual(["b"]);
    expect(logger.snapshot().filter((e) => e.event === "user_store.damage_notice.notify_failed")).toHaveLength(1);
    expect(sync.logger.snapshot().filter((e) => e.event === "user_store.damage_notice.notify_failed")).toHaveLength(1);
  });

  it.each(["ko", "en"] as const)("USD-N-9 %s 옮기지 못한 손상(quarantine_failed) 문구는 같은 경로의 손상·읽기 불가 문구와 다르다 (T-1344)", (locale) => {
    const { notice, sent, send } = make(locale);
    notice.connect(send);
    notice.report(quarantineFailed("conversationList", "proj-x", "/s/c.json"));
    notice.report(unreadable("conversationList", "proj-x", "/s/c.json"));
    notice.report(corrupt("conversationList", "proj-x", "/s/c.json"));
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map((s) => s.text)).size).toBe(3);
  });

  it.each(["ko", "en"] as const)("USD-N-10 %s quarantine_failed 문구에 프로젝트·경로가 그대로 들어 있다 (T-1344)", (locale) => {
    const { notice, sent, send } = make(locale);
    notice.connect(send);
    notice.report(quarantineFailed("conversationList", "proj-x", "/state/p/conversations.json"));
    expect(sent[0]!.text).toContain("proj-x");
    expect(sent[0]!.text).toContain("/state/p/conversations.json");
    expect(sent[0]!.text).not.toContain("{{");
  });

  it("USD-N-11 같은 저장소·프로젝트·경로의 quarantine_failed 는 기동당 한 번 (T-1344)", () => {
    const { notice, sent, send } = make();
    notice.report(quarantineFailed("conversationList"));
    notice.connect(send);
    for (let i = 0; i < 3; i++) notice.report(quarantineFailed("conversationList"));
    expect(sent).toHaveLength(1);
  });

  it("USD-N-12 다른 경로면 다시, 새 인스턴스(다음 기동)도 다시 한 번 (T-1344)", () => {
    const first = make();
    first.notice.connect(first.send);
    first.notice.report(quarantineFailed("conversationList"));
    first.notice.report(quarantineFailed("conversationList", "p", "/s/other.json"));
    expect(first.sent).toHaveLength(2);
    const next = make();
    next.notice.connect(next.send);
    next.notice.report(quarantineFailed("conversationList"));
    next.notice.report(quarantineFailed("conversationList"));
    expect(next.sent).toHaveLength(1);
  });
});

const rejected = (projectId = "p", count = 2, p = "/s/conversations.json.corrupt-1"): UserStoreProblem => ({
  store: "conversationList",
  kind: "rejected",
  projectId,
  path: p,
  count,
});

describe("UserStoreDamageNotice 대화 목록 거부 항목 (T-1345)", () => {
  it("USD-N-13 연결 전 rejected 는 연결 때 한 번 나가고, 다시 나가지 않는다 — 대화 목록에만 있는 종류", () => {
    const { notice, sent, send } = make();
    notice.report(rejected("a"));
    expect(sent).toEqual([]);
    notice.connect(send);
    expect(sent.map((s) => s.projectId)).toEqual(["a"]);
    notice.connect(send);
    expect(sent).toHaveLength(1);
    // @ts-expect-error — rejected is the conversation list's alone (only it leaves single entries out).
    const other: UserStoreProblem = { store: "rollbackCandidates", kind: "rejected", projectId: "p", path: "/x", count: 1 };
    void other;
  });

  it("USD-N-14 rejected 는 거르지 않는다 — 같은 보고 두 번이면 두 번, 새 인스턴스도 한 번", () => {
    const first = make();
    first.notice.connect(first.send);
    first.notice.report(rejected());
    first.notice.report(rejected());
    expect(first.sent).toHaveLength(2);
    const next = make();
    next.notice.connect(next.send);
    next.notice.report(rejected());
    expect(next.sent).toHaveLength(1);
  });

  it.each([
    ["ko", "대화"],
    ["en", "conversation"],
  ] as const)("USD-N-15 %s rejected 문구에 프로젝트·빠진 수·사본 경로가 들어 있고 손상 문구와 다르다", (locale, word) => {
    const { notice, sent, send } = make(locale);
    notice.connect(send);
    const copy = "/state/alpha/conversations.json.corrupt-77";
    notice.report(rejected("alpha", 3, copy));
    notice.report(corrupt("conversationList", "alpha", copy));
    const [text, corruptText] = sent.map((s) => s.text);
    expect(text).toContain("alpha");
    expect(text).toContain("3");
    expect(text).toContain(copy);
    expect(text).toContain(word);
    expect(text).not.toContain("{{");
    expect(text).not.toBe(corruptText);
  });
});
