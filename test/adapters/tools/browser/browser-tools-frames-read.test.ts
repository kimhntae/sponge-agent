/** 프레임까지 읽기 (T-1983 design §5 R·V·D·H 일부, spec PM-26). Chrome 의 실제 답은 TC-PM-29-2. */
import { describe, expect, it, vi } from "vitest";
import { CdpError } from "../../../../src/platform/browser/cdp.js";
import { framePageTools, type FakeDoc, type FakeElement } from "../../../helpers/fake-frame-page.js";

const button = (label: string): FakeElement => ({ kind: "button", label });
const top = (over: Partial<FakeDoc>): FakeDoc => ({ id: "T", url: "https://a.com/p", text: "맨 위 글", ...over });
const other = (over: Partial<FakeDoc> = {}): FakeDoc => ({ id: "F", url: "https://b.com/in?token=SECRET", text: "비밀 안쪽", title: "프레임제목", elements: [button("안쪽단추")], ...over });
const HIDDEN = ["비밀 안쪽", "안쪽단추", "SECRET", "프레임제목"];
const unseen = (out: string) => {
  for (const word of HIDDEN) expect(out, word).not.toContain(word);
};

describe("프레임 읽기", () => {
  it("R-01 번호가 맨 위·프레임·그 안 프레임 순으로 끊김 없이 이어지고 글이 모두 나온다", async () => {
    const inner: FakeDoc = { id: "G", url: "https://a.com/g", text: "셋째 글", elements: [button("g1")] };
    const out = await framePageTools(top({ elements: [button("t1"), button("t2")], children: [{ id: "F", url: "https://a.com/f", text: "둘째 글", elements: [button("f1"), button("f2"), button("f3")], children: [inner] }] })).open();
    for (const text of ["맨 위 글", "둘째 글", "셋째 글", "[In a frame of a.com]"]) expect(out).toContain(text);
    expect([...out.matchAll(/^\[(\d+)\] button "(\w+)"/gm)].map((m) => `${m[1]!}${m[2]!}`)).toEqual(["1t1", "2t2", "3f1", "4f2", "5f3", "6g1"]);
    expect(out).not.toContain("were not read");
  });

  it("PM-26 R-02 호스트가 달라도 승인됐으면 읽는다", async () => {
    const out = await framePageTools(top({ children: [other()] }), { persistent: [{ site: "a.com", window: "anonymous" }, { site: "b.com", window: "anonymous" }] }).open();
    expect(out).toContain("비밀 안쪽");
    expect(out).toContain("In a frame of b.com:");
  });

  it("PM-26 R-03 승인 없는 호스트의 프레임은 묻지도 읽지도 않고 호스트만 한 줄로 알린다", async () => {
    const t = framePageTools(top({ children: [other()] }));
    const out = await t.open();
    unseen(out);
    expect(out.match(/were not read/g)).toHaveLength(1);
    expect(out).toContain("were not read (1): b.com.");
    expect(t.page.log.filter((one) => one.doc === "F")).toEqual([]);
    unseen(JSON.stringify(t.logs));
    expect(t.asked).toEqual([]);
  });

  it("PM-26 R-04 승인 없는 프레임 안의 승인된 프레임도 읽지 않는다", async () => {
    const t = framePageTools(top({ children: [other({ children: [{ id: "G", url: "https://a.com/g", text: "비밀 안쪽" }] })] }));
    unseen(await t.open());
    expect(t.page.count("read", "G")).toBe(0);
  });

  it("PM-26 R-05 읽은 답의 주소가 승인 없는 곳이면 글을 버리고 못 읽은 것으로 센다", async () => {
    const t = framePageTools(top({ children: [{ id: "F", url: "https://a.com/f", text: "비밀 안쪽", elements: [button("안쪽단추")] }] }));
    t.page.answers.set("read", (doc) => (doc.id === "F" ? { title: "프레임제목", url: "https://b.com/in?token=SECRET", origin: "https://b.com", text: "비밀 안쪽", elements: [{ n: 1, kind: "button", label: "안쪽단추" }], more: 0 } : undefined));
    const out = await t.open();
    unseen(out);
    expect(out).toContain("were not read (1): b.com.");
  });

  it("PM-26 R-06 익명 창의 승인은 로그인한 창의 프레임을 열지 않는다", async () => {
    const persistent = [{ site: "a.com", window: "logged-in" as const }, { site: "b.com", window: "anonymous" as const }];
    const out = await framePageTools(top({ children: [other()] }), { persistent }).open("logged-in");
    unseen(out);
    expect(out).toContain("b.com");
  });

  it("PM-26 R-07 승인을 철회하면 다음 읽기부터 읽지 않는다", async () => {
    const t = framePageTools(top({ children: [other()] }), { persistent: [{ site: "a.com", window: "anonymous" }, { site: "b.com", window: "anonymous" }] });
    expect(await t.open()).toContain("비밀 안쪽");
    t.persistent.pop();
    unseen(await t.read());
  });

  it("PM-26 R-08 예약 실행은 영구 승인된 호스트의 프레임만 읽는다", async () => {
    const getTrust = () => ({ reach: "owner-only" as const, trust: "deferred-owner" as const });
    const a = { site: "a.com", window: "anonymous" as const };
    const b = { site: "b.com", window: "anonymous" as const };
    unseen(await framePageTools(top({ children: [other()] }), { getTrust, persistent: [a], session: [b] }).open());
    expect(await framePageTools(top({ children: [other()] }), { getTrust, persistent: [a, b] }).open()).toContain("비밀 안쪽");
  });

  it("R-09 보이지 않는 프레임은 읽지도 알리지도 않는다", async () => {
    const t = framePageTools(top({ children: [other({ shown: false }), { id: "S", url: "https://a.com/s", text: "보이는 것" }] }));
    const out = await t.open();
    unseen(out);
    expect(out).toContain("보이는 것");
    expect(out).not.toContain("were not read");
  });

  it("PM-26 R-10 나무에 없는 프레임(다른 프로세스)은 src 의 호스트로 알린다", async () => {
    expect(await framePageTools(top({ others: ["ads.example", "ads.example", ""] })).open()).toContain("were not read (3): ads.example (2), 1 more.");
  });

  it("R-11 맨 위 글이 비어도 프레임에 글이 있으면 비었다고 하지 않는다", async () => {
    expect(await framePageTools(top({ text: "", children: [{ id: "F", url: "https://a.com/f", text: "안쪽 글" }] })).open()).not.toContain("shows no text yet");
    expect(await framePageTools(top({ text: "", children: [{ id: "F", url: "https://a.com/f" }] })).open()).toContain("shows no text yet");
  });

  it("R-12 프레임 하나가 읽는 중 사라져도 나머지는 그대로이고, 그 프레임은 센다", async () => {
    for (const script of ["place", "read"] as const) {
      const t = framePageTools(top({ children: [{ id: "F", url: "https://a.com/f", text: "사라짐" }, { id: "G", url: "https://a.com/g", text: "남은 글", elements: [button("g")] }] }));
      t.page.answers.set(script, (doc) => (doc.id === "F" ? new CdpError("protocol", "Runtime.evaluate", "gone") : undefined));
      const out = await t.open();
      expect(out, script).toContain("남은 글");
      expect(out, script).toContain('[1] button "g"');
      expect(out, script).toContain("were not read (1): a.com.");
    }
  });
});

describe("막힘 판정과 기록은 맨 위 문서만 본다", () => {
  const recorder = () => {
    const record = vi.fn((_project: string, _visit: { outcome: { kind: string } }) => ({ ok: true as const }));
    return { record, kinds: () => record.mock.calls.map(([, visit]) => visit.outcome.kind), port: { record } as never };
  };

  it("V-01 프레임 안의 CAPTCHA·Access Denied 는 사이트를 막힌 것으로 만들지 않는다", async () => {
    const kept = recorder();
    const out = await framePageTools(top({ text: "본문 ".repeat(300), children: [{ id: "F", url: "https://a.com/f", title: "Access Denied", text: "Access Denied. Please verify you are a human. CAPTCHA" }] }), { experience: kept.port }).open();
    expect(out).toContain("verify you are a human");
    expect(out).not.toContain("bot check");
    expect(kept.kinds()).toEqual(["worked"]);
  });

  it("V-02·V-04 맨 위가 막힌 화면이면 프레임에 긴 글이 있어도 전과 같이 막힘이다", async () => {
    for (const status of [403, 429]) {
      const without = recorder();
      const withFrame = recorder();
      const blocked = { text: "Access Denied", status };
      const plain = await framePageTools(top(blocked), { experience: without.port }).open();
      const framed = await framePageTools(top({ ...blocked, children: [{ id: "F", url: "https://a.com/f", text: "긴 글 ".repeat(500) }] }), { experience: withFrame.port }).open();
      expect(plain).toContain(`HTTP ${String(status)}`);
      expect(framed).toContain(plain.split("\n").at(-1)!);
      expect(withFrame.kinds()).toEqual(without.kinds());
    }
  });

  it("V-03 화면 찍기는 프레임이 있어도 같은 명령을 보내고 번호를 그대로 둔다", async () => {
    const sent = async (children: FakeDoc[]) => {
      const t = framePageTools(top({ elements: [button("t")], children }));
      await t.open();
      const from = t.cdp().sent.length;
      await t.run("browser_screenshot", {});
      const methods = t.cdp().sent.slice(from).map((c) => c.method);
      if (children.length > 0) {
        t.page.hit = { frameId: "F" };
        expect(await t.click(2)).toContain("Clicked element 2");
      }
      return methods;
    };
    expect(await sent([{ id: "F", url: "https://a.com/f", elements: [button("f")] }])).toEqual(await sent([]));
  });
});

describe("누른 뒤 기다림과 바뀐 것", () => {
  const page = () => top({ elements: [button("t")], children: [{ id: "F", url: "https://a.com/f", text: "전 글", elements: [button("f")] }] });

  it("D-01 프레임 안만 바뀌어도 잠잠해진 뒤의 글을 알린다", async () => {
    const t = framePageTools(page());
    await t.open();
    t.page.hit = { frameId: "F" };
    let polls = 0;
    t.page.answers.set("settle", (doc, arg) => {
      if (doc.id !== "F" || arg["stop"] === true) return undefined;
      polls += 1;
      if (polls === 3) t.page.find("F")!.text = "새 글";
      return polls <= 5 ? { sinceStartMs: polls * 100, sinceLastMs: 10, changes: polls } : undefined;
    });
    const out = await t.click(2);
    expect(polls).toBeGreaterThan(5);
    expect(out).toContain("새 글");
    expect(out).not.toContain("Nothing visible changed");
  });

  it("D-02 프레임이 새 문서로 바뀌면 그 문서까지 기다려 읽는다", async () => {
    const t = framePageTools(page());
    await t.open();
    t.page.hit = { frameId: "F" };
    let moved = false;
    let after = 0;
    t.page.answers.set("settle", (doc, arg) => {
      if (doc.id === "T" && !moved) {
        moved = true;
        t.page.navigate("F", { url: "https://a.com/f2", text: "불러오는 중" });
      } else if (doc.id === "F" && arg["stop"] !== true) {
        after += 1;
        if (after === 3) t.page.find("F")!.text = "다음 문서";
        return after < 4 ? { sinceStartMs: 100, sinceLastMs: 10, changes: 1 } : undefined;
      }
      return undefined;
    });
    const out = await t.click(2);
    expect(after).toBeGreaterThanOrEqual(4);
    expect(out).toContain("다음 문서");
    expect(out).not.toContain("불러오는 중");
  });

  it("D-03 계속 바뀌는 프레임은 5초에 끝나고, 승인 없는 프레임은 기다리지 않는다", async () => {
    const t = framePageTools(page());
    await t.open();
    t.page.hit = { frameId: "F" };
    const start = t.page.count("settle", "T");
    t.page.answers.set("settle", (doc) => {
      const ms = (t.page.count("settle", "T") - start) * 100;
      return doc.id === "F" ? { sinceStartMs: ms, sinceLastMs: 0, changes: 9 } : { sinceStartMs: ms, sinceLastMs: ms, changes: 0, frames: true };
    });
    expect(await t.click(2)).toContain("still changing 5.");
    const ads = framePageTools(top({ elements: [button("t")], children: [other()] }));
    await ads.open();
    expect(await ads.click(1)).toContain("in the 0.5 s");
    expect(ads.page.count("settle", "F")).toBe(0);
  });

  it("PM-26 P-12 프레임이 승인 없는 곳으로 가면 새 문서의 글 없이 못 읽은 프레임만 알린다 (G-03 달라졌을 때만)", async () => {
    const t = framePageTools(page());
    await t.open();
    t.page.hit = { frameId: "F" };
    let moved = false;
    t.page.answers.set("settle", () => {
      if (!moved) t.page.navigate("F", other());
      moved = true;
      return undefined;
    });
    const out = await t.click(2);
    unseen(out);
    expect(out.match(/were not read/g)).toHaveLength(1);
    expect(out).toContain("b.com");
    t.page.hit = {};
    expect(await t.click(1)).not.toContain("were not read");
  });
});
