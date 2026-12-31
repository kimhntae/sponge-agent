/**
 * CLI 의 /grants·/bypass·/project — 파싱은 공용 문법, 출력은 응답 text, 거부는 오류 메시지 (명령 통합 D4·D5, INFO-01).
 * 상태줄·세션 전환은 구조화 필드에서 읽고 text 를 파싱하지 않는다.
 */
import { describe, expect, it, vi } from "vitest";
import { createOwnerCommandHandlers, type OwnerCommandRequest } from "../../../src/entrypoints/cli/owner-commands.js";
import { ownerCommandText } from "../../../src/core/commands/owner-command-text.js";
import type { ProjectPrompt } from "../../../src/adapters/channels/cli/components/repl-reducer.js";
import { buildQuestionOptions, questionInitialIndex } from "../../../src/adapters/channels/cli/components/ConfirmDialog.js";
import stringWidth from "string-width";

const T = ownerCommandText("ko");

function setup(
  reply: (method: string, params: Record<string, unknown>) => Record<string, unknown> | Error,
  /** `moved`: 창이 새 대화로 옮겼나 · `sent`: 메시지가 나갔나 (T-2424). 둘 다 기본은 성공이다. */
  options: { switchDone?: () => Promise<boolean>; moved?: boolean; sent?: boolean } = {},
) {
  const shown: string[] = [];
  const switched: string[] = [];
  /** The notice each switch carried (T-884): the gateway's message, for `use` and (T-890) `new`. */
  const notices: Array<string | undefined> = [];
  const bypass: boolean[] = [];
  /** 순서를 보려고 전환과 보낸 메시지를 한 줄에 함께 적는다. */
  const events: string[] = [];
  const sent: Array<[string, string]> = [];
  const request = vi.fn<OwnerCommandRequest>(async (method, params = {}) => {
    const result = reply(method, params);
    if (result instanceof Error) throw result;
    return result;
  });
  const handlers = createOwnerCommandHandlers({
    locale: "ko",
    request,
    show: (text) => shown.push(text),
    sessionKey: () => "project:alpha:cli:main",
    switchSession: (key, notice) => {
      switched.push(key);
      notices.push(notice);
      events.push(`switch:${key}`);
      return options.switchDone ? options.switchDone() : Promise.resolve(options.moved ?? true);
    },
    sendMessage: (message, key) => {
      sent.push([message, key]);
      events.push(`send:${key}`);
      return options.sent ?? true;
    },
    setBypass: (on) => bypass.push(on),
    bypassUnreadable: "UNREADABLE",
  });
  return { handlers, request, shown, switched, notices, bypass, sent, events };
}

describe("파싱 실패는 로컬 사용법 — RPC 를 부르지 않는다", () => {
  it.each<["grants" | "bypass" | "project", string, string]>([
    ["grants", "revoke", T.grants.usage],
    ["bypass", "maybe", T.bypass.usage],
    ["project", "frob", T.project.usage],
    ["project", "delete", T.project.usage],
  ])("/%s %s", async (name, args, usage) => {
    const { handlers, request, shown } = setup(() => ({}));
    await handlers[name](args);
    expect(request).not.toHaveBeenCalled();
    expect(shown).toEqual([usage]);
  });
});

describe("/grants", () => {
  it("목록과 철회는 응답 text 를 그대로 보여 준다", async () => {
    const { handlers, request, shown } = setup((method) => ({ text: `${method}-text` }));
    await handlers.grants("");
    await handlers.grants("revoke 2");
    expect(request.mock.calls).toEqual([
      ["grants.list", { sessionKey: "project:alpha:cli:main" }],
      ["grants.revoke", { sessionKey: "project:alpha:cli:main", n: 2 }],
    ]);
    expect(shown).toEqual(["grants.list-text", "grants.revoke-text"]);
  });

  it("PM-13 TG·CLI /grants revoke 가 같은 서비스 경로로 철회한다", async () => {
    const { handlers, request, shown } = setup(() => ({ revoked: { n: 1 }, text: T.grants.revoked("session", "/o") }));
    await handlers.grants("revoke 1");
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("grants.revoke", { sessionKey: "project:alpha:cli:main", n: 1 });
    expect(shown).toEqual([T.grants.revoked("session", "/o")]);
  });

  it("거부는 오류 메시지를 그대로", async () => {
    const { handlers, shown } = setup(() => new Error(T.grants.notFound(9)));
    await handlers.grants("revoke 9");
    expect(shown).toEqual([T.grants.notFound(9)]);
  });
});

describe("/bypass", () => {
  it("상태줄은 on 필드에서 읽는다 — text 가 엉뚱해도 같다", async () => {
    const { handlers, shown, bypass } = setup((_m, params) => ({ on: params["on"], text: "엉뚱한 문장 off" }));
    await handlers.bypass("on");
    await handlers.bypass("off");
    expect(bypass).toEqual([true, false]);
    expect(shown).toEqual(["엉뚱한 문장 off", "엉뚱한 문장 off"]);
  });

  it("거부는 오류 메시지를 그대로, 상태줄은 바꾸지 않는다", async () => {
    const { handlers, shown, bypass } = setup(() => new Error(T.bypass.cliOnly));
    await handlers.bypass("on");
    expect(shown).toEqual([T.bypass.cliOnly]);
    expect(bypass).toEqual([]);
  });

  it("인자 없음은 bypass.get", async () => {
    const { handlers, request, shown } = setup(() => ({ on: false, text: "bypass: off" }));
    await handlers.bypass("");
    expect(request).toHaveBeenCalledWith("bypass.get", { sessionKey: "project:alpha:cli:main" });
    expect(shown).toEqual(["bypass: off"]);
  });

  it("O1 /bypass on 의 답 {on:true} 면 상태줄 on", async () => {
    const { handlers, bypass } = setup(() => ({ on: true, text: "켰습니다" }));
    await handlers.bypass("on");
    expect(bypass).toEqual([true]);
  });

  it("O2 인자 없음(get)의 답도 상태줄에 반영한다 (T-1213)", async () => {
    const on = setup(() => ({ on: true, text: "bypass: on" }));
    await on.handlers.bypass("");
    expect(on.bypass).toEqual([true]);
    const off = setup(() => ({ on: false, text: "bypass: off" }));
    await off.handlers.bypass("");
    expect(off.bypass).toEqual([false]);
  });

  it.each<[string, string, Record<string, unknown>]>([
    ["set 답에 on 없음", "on", { text: "켰습니다" }],
    ["set 답의 on 이 문자열", "off", { on: "true", text: "껐습니다" }],
    ["get 답에 on 없음", "", { text: "bypass: ?" }],
    ["get 답의 on 이 문자열", "", { on: "true", text: "bypass: ?" }],
  ])("O3 %s — 상태줄은 바꾸지 않고 오류 문구를 보인다", async (_label, args, answer) => {
    const { handlers, shown, bypass } = setup(() => answer);
    await handlers.bypass(args);
    expect(bypass).toEqual([]);
    expect(shown).toEqual([answer["text"], "UNREADABLE"]);
  });
});

describe("/project", () => {
  it("use·new 뒤 세션 키는 sessionKey 필드에서 — text 는 파싱하지 않는다", async () => {
    const { handlers, shown, switched, notices } = setup((method, params) => ({
      sessionKey: `project:${String(params["name"])}:cli:main`,
      text: method === "project.new" ? "project:wrong:cli:main" : "x",
    }));
    await handlers.project("use beta");
    await handlers.project("new gamma");
    expect(switched).toEqual(["project:beta:cli:main", "project:gamma:cli:main"]);
    // T-884·T-890: both hand their message to the switch (shown below the redrawn screen), not at once.
    expect(shown).toEqual([]);
    expect(notices).toEqual(["x", "project:wrong:cli:main"]);
  });

  it("T884-C6 /project use 는 안내 텍스트를 전환에 넘기고 바로 띄우지 않는다", async () => {
    const { handlers, shown, notices } = setup(() => ({ sessionKey: "project:beta:cli:main", text: "USED" }));
    await handlers.project("use beta");
    expect(notices).toEqual(["USED"]);
    expect(shown).toEqual([]);
  });

  it("T884-C7 /project use 가 거부되면 전환 0회 — 거부 안내만 띄운다", async () => {
    const { handlers, shown, switched } = setup(() => new Error("REFUSED"));
    await handlers.project("use beta");
    expect(switched).toEqual([]);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain("REFUSED");
  });

  it("C1 /project new 의 설명은 project.new 의 purpose 로 간다 (T-162)", async () => {
    const { handlers, request } = setup((_m, params) => ({ sessionKey: `project:${String(params["name"])}:cli:main`, text: "x" }));
    await handlers.project("new crawl 웹 크롤링");
    await handlers.project("new bare");
    expect(request.mock.calls).toEqual([
      ["project.new", { name: "crawl", purpose: "웹 크롤링" }],
      ["project.new", { name: "bare" }],
    ]);
  });

  it("C2·C3 응답의 kickoff 는 새 세션으로 전환한 뒤 그 세션에 보낸다 — 입력 줄 대신 '작성 중' 안내 한 줄 (T-162)", async () => {
    const { handlers, shown, sent, events } = setup(() => ({ sessionKey: "project:crawl:cli:main", text: "CREATED", kickoff: "KICKOFF" }));
    await handlers.project("new crawl");
    expect(events).toEqual(["switch:project:crawl:cli:main", "send:project:crawl:cli:main"]);
    expect(sent).toEqual([["KICKOFF", "project:crawl:cli:main"]]);
    // T-890: the creation message goes to the switch as its notice (below the redrawn screen).
    expect(shown).toEqual([T.project.drafting]);
  });

  it("T890-N1 /project new 는 생성 알림을 전환 안내로 넘기고 바로 띄우지 않는다", async () => {
    const { handlers, shown, notices } = setup(() => ({ sessionKey: "project:crawl:cli:main", text: "CREATED" }));
    await handlers.project("new crawl");
    expect(notices).toEqual(["CREATED"]);
    expect(shown).toEqual([]);
  });

  it("T890-N2 응답에 sessionKey 가 없으면 전환·킥오프 없이 생성 알림을 그대로 띄운다", async () => {
    const { handlers, shown, switched, sent } = setup(() => ({ text: "CREATED", kickoff: "KICKOFF" }));
    await handlers.project("new crawl");
    expect(switched).toEqual([]);
    expect(sent).toEqual([]);
    expect(shown).toEqual(["CREATED"]);
  });

  it("T890-N3 전환이 끝나기 전에는 '작성 중'·킥오프를 보내지 않는다 — 끝난 뒤 그 순서로 한 번씩", async () => {
    let finish: ((moved: boolean) => void) | undefined;
    const done = new Promise<boolean>((resolve) => (finish = resolve));
    const { handlers, shown, sent } = setup(() => ({ sessionKey: "project:crawl:cli:main", text: "CREATED", kickoff: "KICKOFF" }), {
      switchDone: () => done,
    });
    const running = handlers.project("new crawl");
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toEqual([]);
    expect(shown).toEqual([]);
    finish?.(true);
    await running;
    expect(shown).toEqual([T.project.drafting]);
    expect(sent).toEqual([["KICKOFF", "project:crawl:cli:main"]]);
  });

  const CREATED = { sessionKey: "project:crawl:cli:main", text: "CREATED", kickoff: "KICKOFF" };

  it("T2424-K1 보낸 바로 뒤에 '작성 중' 을 보인다 — 답이 그 앞에 끼지 못한다", async () => {
    const events: string[] = [];
    const handlers = createOwnerCommandHandlers({
      locale: "ko",
      request: async () => CREATED,
      show: (text) => events.push(`show:${text}`),
      sessionKey: () => "project:alpha:cli:main",
      switchSession: () => Promise.resolve(true),
      sendMessage: () => {
        events.push("send");
        queueMicrotask(() => events.push("answer"));
        return true;
      },
      setBypass: () => undefined,
      bypassUnreadable: "UNREADABLE",
    });
    await handlers.project("new crawl");
    await Promise.resolve();
    expect(events).toEqual(["send", `show:${T.project.drafting}`, "answer"]);
  });

  it("T2424-K2 옮겼지만 보내지 못했으면 '작성 중' 대신 새 프로젝트에서 부탁하라는 한 줄 — 다시 보내지 않는다", async () => {
    const { handlers, shown, sent } = setup(() => CREATED, { sent: false });
    await handlers.project("new crawl");
    expect(sent).toHaveLength(1);
    expect(shown).toEqual([T.project.draftNotRequested]);
  });

  it("T2424-K3 창이 옮기지 못했으면 초안 요청을 보내지 않고 같은 한 줄을 보인다", async () => {
    const { handlers, shown, sent } = setup(() => CREATED, { moved: false });
    await handlers.project("new crawl");
    expect(sent).toEqual([]);
    expect(shown).toEqual([T.project.draftNotRequested]);
  });

  it.each([[undefined], [""]])("T2424-K4 옮기지 못했고 kickoff 가 %j 이면 부탁할 초안이 없으니 아무 줄도 더하지 않는다", async (kickoff) => {
    const { handlers, shown, sent } = setup(() => ({ ...CREATED, kickoff }), { moved: false });
    await handlers.project("new crawl");
    expect(sent).toEqual([]);
    expect(shown).toEqual([]);
  });

  it("T2424-K5 /project use 는 옮기지 못해도 초안 이야기를 하지 않는다", async () => {
    const { handlers, shown, sent, switched } = setup(() => CREATED, { moved: false });
    await handlers.project("use crawl");
    await Promise.resolve();
    expect(switched).toEqual(["project:crawl:cli:main"]);
    expect(sent).toEqual([]);
    expect(shown).toEqual([]);
  });

  it("T890-N5 project.new 가 거부되면 전환·킥오프 없이 거부 안내만", async () => {
    const { handlers, shown, switched, sent } = setup(() => new Error("NOPE"));
    await handlers.project("new crawl");
    expect(switched).toEqual([]);
    expect(sent).toEqual([]);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain("NOPE");
  });

  it("C4 실패했거나 kickoff 가 없으면 아무것도 보내지 않는다 — use 는 kickoff 가 있어도 보내지 않는다", async () => {
    const failed = setup(() => new Error("NOPE"));
    await failed.handlers.project("new crawl");
    expect(failed.sent).toEqual([]);
    const bare = setup(() => ({ sessionKey: "project:crawl:cli:main", text: "CREATED" }));
    await bare.handlers.project("new crawl");
    expect(bare.sent).toEqual([]);
    const used = setup(() => ({ sessionKey: "project:crawl:cli:main", text: "USED", kickoff: "KICKOFF" }));
    await used.handlers.project("use crawl");
    expect(used.sent).toEqual([]);
  });

  it("list·delete 는 text 를 보여 주고 전환하지 않는다", async () => {
    const { handlers, request, switched, shown } = setup((method) => ({ text: `${method}-text`, sessionKey: "nope" }));
    await handlers.project("");
    await handlers.project("delete beta");
    expect(request.mock.calls).toEqual([
      ["project.list", {}],
      ["project.delete", { name: "beta", confirmed: true }],
    ]);
    expect(switched).toEqual([]);
    expect(shown).toEqual(["project.list-text", "project.delete-text"]);
  });

  it("거부(쓰는 중인 프로젝트 삭제)는 오류 메시지를 그대로 — TG 와 같은 문장", async () => {
    const sentence = T.project.failed(T.project.reasons.inUse("alpha"), T.project.switchFirstHint);
    const { handlers, shown, switched } = setup(() => new Error(sentence));
    await handlers.project("delete alpha");
    expect(shown).toEqual([sentence]);
    expect(switched).toEqual([]);
  });
});

describe("/project 고르기·표·삭제 확인 (T-334 §5 K1~K9)", () => {
  const NOW = Date.parse("2026-11-04T12:00:00.000Z");
  const IN_USE = T.project.failed(T.project.reasons.inUse("alpha"), T.project.switchFirstHint);
  const ENTRIES = [
    { name: "alpha", current: true, description: "웹 크롤링 결과를 매일 아침 정리해서 보내는 프로젝트", lastActiveAt: "2026-11-04T11:55:00.000Z", scheduledJobs: 2, deletable: false },
    { name: "beta", current: false, scheduledJobs: 0, deletable: true },
    { name: "gamma", current: false, description: "메모", scheduledJobs: 1, deletable: true },
  ];

  /** 피커가 있는(TTY) 화면. `entries` 를 undefined 로 주면 응답에 entries 가 없다. */
  function tty(options: { entries?: unknown; columns?: number; picker?: boolean; archiveDir?: unknown } = {}) {
    const shown: string[] = [];
    const switched: string[] = [];
    const prompts: ProjectPrompt[] = [];
    const entries = "entries" in options ? options.entries : ENTRIES;
    const archived = "archiveDir" in options ? { archiveDir: options.archiveDir } : {};
    const request = vi.fn<OwnerCommandRequest>(async (method, params = {}) => {
      if (method === "project.list")
        return { projects: ["alpha", "beta", "gamma"], current: "alpha", text: "LIST-TEXT", ...(entries !== undefined ? { entries } : {}), ...archived };
      if (method === "project.use") return { sessionKey: `project:${String(params["name"])}:cli:main`, text: "USED" };
      if (method === "project.delete") {
        if (params["name"] === "alpha") throw new Error(IN_USE);
        return { text: `DELETED:${String(params["name"])}` };
      }
      return { text: `${method}-text` };
    });
    const handlers = createOwnerCommandHandlers({
      locale: "ko",
      request,
      show: (text) => shown.push(text),
      sessionKey: () => "project:alpha:cli:main",
      switchSession: async (key) => {
        switched.push(key);
        return true;
      },
      sendMessage: () => true,
      setBypass: () => undefined,
      bypassUnreadable: "UNREADABLE",
      ...(options.picker === false ? {} : { showProjectPrompt: (prompt: ProjectPrompt) => prompts.push(prompt) }),
      columns: () => options.columns ?? 80,
      nowMs: () => NOW,
    });
    const deletes = () => request.mock.calls.filter(([method]) => method === "project.delete");
    return { handlers, request, shown, switched, prompts, deletes };
  }

  it("K1 /project — 제목을 단 picker, 고르면 project.use 1회 후 전환", async () => {
    const t = tty();
    await t.handlers.project("");
    expect(t.prompts).toHaveLength(1);
    const prompt = t.prompts[0]!;
    expect(prompt).toMatchObject({ kind: "pick", mode: "use", title: T.project.pickTitle });
    expect(prompt.kind === "pick" && prompt.entries.map((e) => e.name)).toEqual(["alpha", "beta", "gamma"]);
    await t.handlers.projectPick("use", "beta");
    expect(t.request.mock.calls.filter(([m]) => m === "project.use")).toEqual([["project.use", { name: "beta" }]]);
    expect(t.switched).toEqual(["project:beta:cli:main"]);
    expect(t.deletes()).toEqual([]);
  });

  it("T559-D1 /project delete <이름> — entries 가 없거나 모양이 틀려도 확인창이 뜨고, 아니오면 project.delete 0회", async () => {
    for (const entries of [undefined, "rows", [1, 2]]) {
      const t = tty({ entries });
      await t.handlers.project("delete beta");
      expect(t.prompts.at(-1)).toMatchObject({ kind: "confirm", name: "beta" });
      expect(t.deletes()).toEqual([]);
      await t.handlers.projectDeleteAnswer("beta", false);
      expect(t.deletes()).toEqual([]);
    }
  });

  it("T559-D2 /project delete(무인자) — entries 를 못 읽으면 응답 text 만 보이고 picker·삭제 없음", async () => {
    for (const entries of [undefined, "rows"]) {
      const t = tty({ entries });
      await t.handlers.project("delete");
      expect(t.shown).toEqual(["LIST-TEXT"]);
      expect(t.prompts).toEqual([]);
      expect(t.deletes()).toEqual([]);
    }
  });

  it("K2 /project list — 터미널 폭 기준 표, 모든 줄 ≤ columns", async () => {
    for (const columns of [40, 60, 100]) {
      const t = tty({ columns });
      await t.handlers.project("list");
      expect(t.prompts).toEqual([]);
      expect(t.shown).toHaveLength(1);
      const lines = t.shown[0]!.split("\n");
      expect(lines[0]).toContain(T.project.table.name);
      expect(lines.at(-1)).toBe(T.project.tableFooter);
      // The table's lines (header + one per project); the footer under the blank line is a sentence the terminal wraps.
      const table = lines.slice(0, ENTRIES.length + 1);
      for (const line of table) expect(stringWidth(line), `${columns}: ${line}`).toBeLessThanOrEqual(columns);
      expect(t.shown[0]).toContain(T.project.table.age.minutes(5));
    }
  });

  it("K3 entries 가 없거나 모양이 틀린 /project list 는 응답 text 로 폴백", async () => {
    const t = tty({ entries: undefined });
    await t.handlers.project("list");
    expect(t.shown).toEqual(["LIST-TEXT"]);
    const bad = tty({ entries: [{ name: "alpha", scheduledJobs: "2" }] });
    await bad.handlers.project("list");
    expect(bad.shown).toEqual(["LIST-TEXT"]);
  });

  it("O1·O2 생성·삭제 안내는 전환 목록에만 실린다 (T-2104)", async () => {
    const t = tty();
    await t.handlers.project("");
    await t.handlers.project("delete");
    expect(t.prompts[0]).toMatchObject({ kind: "pick", mode: "use", hint: T.project.pickHint });
    expect(t.prompts[1]).toMatchObject({ kind: "pick", mode: "delete" });
    expect("hint" in t.prompts[1]!).toBe(false);
  });

  it("K4 /project delete — 지울 수 있는 것만 picker, 현재 제외 안내 한 줄", async () => {
    const t = tty();
    await t.handlers.project("delete");
    expect(t.shown).toEqual([T.project.deleteCurrentExcluded("alpha")]);
    expect(t.prompts).toHaveLength(1);
    const prompt = t.prompts[0]!;
    expect(prompt).toMatchObject({ kind: "pick", mode: "delete", title: T.project.deletePick });
    expect(prompt.kind === "pick" && prompt.entries.map((e) => e.name)).toEqual(["beta", "gamma"]);
    expect(t.deletes()).toEqual([]);
  });

  it("K4 지울 것이 없으면 안내만, picker 없음", async () => {
    const t = tty({ entries: [ENTRIES[0]] });
    await t.handlers.project("delete");
    expect(t.prompts).toEqual([]);
    expect(t.shown).toEqual([T.project.deleteCurrentExcluded("alpha"), T.project.deleteNone]);
  });

  it("T-429 K1 다른 창이 연 프로젝트는 고르기에서 빠지고 이름과 함께 한 줄로 알린다", async () => {
    const t = tty({
      entries: [
        { name: "beta", current: false, scheduledJobs: 0, deletable: false, deleteRefusal: "open-elsewhere" },
        { name: "gamma", current: false, scheduledJobs: 0, deletable: true },
      ],
    });
    await t.handlers.project("delete");
    expect(t.shown).toEqual([T.project.deleteOpenElsewhereExcluded("'beta'")]);
    expect(t.prompts).toHaveLength(1);
    expect(t.prompts[0]!.kind === "pick" && t.prompts[0]!.entries.map((e) => e.name)).toEqual(["gamma"]);
  });

  it("T-429 K2 내 것 + 다른 창 둘, 지울 것 없음 → 내 것 줄 → 다른 창 한 줄(이름 둘) → 없음", async () => {
    const t = tty({
      entries: [
        { name: "alpha", current: true, scheduledJobs: 0, deletable: false, deleteRefusal: "in-use" },
        { name: "beta", current: false, scheduledJobs: 0, deletable: false, deleteRefusal: "open-elsewhere" },
        { name: "gamma", current: false, scheduledJobs: 0, deletable: false, deleteRefusal: "open-elsewhere" },
      ],
    });
    await t.handlers.project("delete");
    expect(t.prompts).toEqual([]);
    expect(t.shown).toEqual([
      T.project.deleteCurrentExcluded("alpha"),
      T.project.deleteOpenElsewhereExcluded("'beta', 'gamma'"),
      T.project.deleteNone,
    ]);
  });

  it("K5 picker 에서 고름 → 확인창(질문·보관 안내·예/아니오) → 예 → project.delete 1회", async () => {
    const t = tty();
    await t.handlers.project("delete");
    await t.handlers.projectPick("delete", "beta");
    expect(t.deletes()).toEqual([]);
    const confirm = t.prompts.at(-1)!;
    expect(confirm.kind).toBe("confirm");
    if (confirm.kind !== "confirm") throw new Error("confirm expected");
    expect(confirm.name).toBe("beta");
    expect([confirm.question.title, ...confirm.question.lines].join("\n")).toBe(T.project.deleteConfirm("beta", undefined));
    expect(confirm.question.yes).toBe(T.project.deleteYes);
    expect(confirm.question.no).toBe(T.project.deleteNo);
    await t.handlers.projectDeleteAnswer("beta", true);
    expect(t.deletes()).toEqual([["project.delete", { name: "beta", confirmed: true }]]);
    expect(t.shown.at(-1)).toBe("DELETED:beta");
  });

  it("T426-C8 삭제 확인창은 아니오에서 시작한다 — picker 경로·이름 경로 모두 defaultAnswer:false", async () => {
    const picked = tty();
    await picked.handlers.project("delete");
    await picked.handlers.projectPick("delete", "beta");
    const named = tty();
    await named.handlers.project("delete beta");
    for (const prompt of [picked.prompts.at(-1)!, named.prompts.at(-1)!]) {
      expect(prompt.kind).toBe("confirm");
      if (prompt.kind !== "confirm") throw new Error("confirm expected");
      expect(prompt.question.defaultAnswer).toBe(false);
    }
  });

  it("T426-C9 확인창을 시작 행 그대로 Enter 하면 project.delete 0회", async () => {
    const t = tty();
    await t.handlers.project("delete");
    await t.handlers.projectPick("delete", "beta");
    const confirm = t.prompts.at(-1)!;
    if (confirm.kind !== "confirm") throw new Error("confirm expected");
    const answer = buildQuestionOptions(confirm.question)[questionInitialIndex(confirm.question)]!.answer;
    await t.handlers.projectDeleteAnswer("beta", answer);
    expect(t.deletes()).toEqual([]);
    expect(t.shown.at(-1)).toBe(T.project.deleteCancelled);
  });

  it("K6 확인창의 아니오(Esc 도 아니오로 온다) — project.delete 0회, 취소 안내", async () => {
    const t = tty();
    await t.handlers.project("delete");
    await t.handlers.projectPick("delete", "beta");
    await t.handlers.projectDeleteAnswer("beta", false);
    expect(t.deletes()).toEqual([]);
    expect(t.shown.at(-1)).toBe(T.project.deleteCancelled);
  });

  it("K7 picker 를 Esc 로 닫으면(콜백 없음) project.delete 0회", async () => {
    const t = tty();
    await t.handlers.project("delete");
    // Esc closes the picker in the reducer (`PROJECT_PROMPT_CLOSE`) and calls nothing here.
    expect(t.request.mock.calls.map(([m]) => m)).toEqual(["project.list"]);
    expect(t.deletes()).toEqual([]);
  });

  it("K8 /project delete alpha(현재) — 확인창 없이 RPC 거부 문구", async () => {
    const t = tty();
    await t.handlers.project("delete alpha");
    expect(t.prompts).toEqual([]);
    expect(t.deletes()).toEqual([["project.delete", { name: "alpha" }]]);
    expect(t.shown).toEqual([IN_USE]);
  });

  it("T-2058 L-3 목록에 없는 이름도 확인 표시 없이 보낸다 — Gateway 는 거절만 할 수 있다", async () => {
    const t = tty();
    await t.handlers.project("delete ghost");
    expect(t.prompts).toEqual([]);
    expect(t.deletes()).toEqual([["project.delete", { name: "ghost" }]]);
  });

  it("K8 /project delete beta(지울 수 있음) — 확인창부터, 삭제는 아직 0회", async () => {
    const t = tty();
    await t.handlers.project("delete beta");
    expect(t.prompts).toHaveLength(1);
    expect(t.prompts[0]).toMatchObject({ kind: "confirm", name: "beta" });
    expect(t.deletes()).toEqual([]);
  });

  it("K9 TTY 가 아니면(picker 없음) /project 는 표, delete 는 사용법, delete <이름> 은 즉시", async () => {
    const t = tty({ picker: false, columns: 60 });
    await t.handlers.project("");
    expect(t.shown[0]!.split("\n")[0]).toContain(T.project.table.name);
    await t.handlers.project("delete");
    expect(t.shown.at(-1)).toBe(T.project.usage);
    expect(t.deletes()).toEqual([]);
    await t.handlers.project("delete beta");
    expect(t.deletes()).toEqual([["project.delete", { name: "beta", confirmed: true }]]);
    expect(t.shown.at(-1)).toBe("DELETED:beta");
    expect(t.prompts).toEqual([]);
  });
});

describe("/project delete 확인창의 보관 경로 (T-349 §5 C9·C10)", () => {
  const ARCHIVE = "/data/state/archive";
  const textOf = (prompt: ProjectPrompt | undefined): string => {
    if (prompt?.kind !== "confirm") throw new Error("confirm expected");
    return [prompt.question.title, ...prompt.question.lines].join("\n");
  };
  function cli(listPayload: Record<string, unknown>) {
    const prompts: ProjectPrompt[] = [];
    const request = vi.fn<OwnerCommandRequest>(async (method, params = {}) => {
      if (method === "project.list") return { projects: ["alpha", "beta"], current: "alpha", text: "LIST", ...listPayload };
      if (method === "project.delete") return { text: `DELETED:${String(params["name"])}` };
      return { text: "" };
    });
    const handlers = createOwnerCommandHandlers({
      locale: "ko",
      request,
      show: () => undefined,
      sessionKey: () => "project:alpha:cli:main",
      switchSession: () => Promise.resolve(true),
      sendMessage: () => true,
      setBypass: () => undefined,
      bypassUnreadable: "UNREADABLE",
      showProjectPrompt: (prompt: ProjectPrompt) => prompts.push(prompt),
      columns: () => 80,
    });
    const deletes = () => request.mock.calls.filter(([method]) => method === "project.delete");
    return { handlers, prompts, deletes };
  }
  const ROWS = [
    { name: "alpha", current: true, scheduledJobs: 0, deletable: false },
    { name: "beta", current: false, scheduledJobs: 0, deletable: true },
  ];

  it("C9 Gateway 가 준 archiveDir 이 확인창에 그대로 — 이름 지정·고르기 두 경로", async () => {
    const t = cli({ entries: ROWS, archiveDir: ARCHIVE });
    await t.handlers.project("delete beta");
    expect(textOf(t.prompts.at(-1))).toBe(T.project.deleteConfirm("beta", ARCHIVE));
    expect(textOf(t.prompts.at(-1))).toContain(ARCHIVE);
    await t.handlers.project("delete");
    await t.handlers.projectPick("delete", "beta");
    expect(textOf(t.prompts.at(-1))).toBe(T.project.deleteConfirm("beta", ARCHIVE));
  });

  it("C10 archiveDir 없음 — 경로 없는 확인창이 뜨고, 예 → project.delete 1회", async () => {
    const t = cli({ entries: ROWS });
    await t.handlers.project("delete beta");
    const shown = textOf(t.prompts.at(-1));
    expect(shown).toBe(T.project.deleteConfirm("beta", undefined));
    expect(shown).not.toContain("~/.sponge");
    expect(t.deletes()).toEqual([]);
    await t.handlers.projectDeleteAnswer("beta", true);
    expect(t.deletes()).toEqual([["project.delete", { name: "beta", confirmed: true }]]);
  });

  it("C10 비정상 archiveDir(빈 문자열·숫자)은 없는 것으로 — 경로 없는 확인창", async () => {
    for (const archiveDir of ["", 1, null]) {
      const t = cli({ entries: ROWS, archiveDir });
      await t.handlers.project("delete beta");
      expect(textOf(t.prompts.at(-1))).toBe(T.project.deleteConfirm("beta", undefined));
    }
  });
});

describe("/browser (T-1471, R-14)", () => {
  it("login <주소> 는 browser.login {sessionKey, url} 을 보내고 응답 text 를 보여 준다", async () => {
    const { handlers, request, shown } = setup(() => ({ host: "nid.naver.com", text: "OPENED" }));
    await handlers.browser("login https://nid.naver.com/");
    expect(request.mock.calls).toEqual([["browser.login", { sessionKey: "project:alpha:cli:main", url: "https://nid.naver.com/" }]]);
    expect(shown).toEqual(["OPENED"]);
  });

  it("clear 는 browser.clear {sessionKey} 를 보낸다", async () => {
    const { handlers, request, shown } = setup(() => ({ text: "CLEARED" }));
    await handlers.browser("clear");
    expect(request.mock.calls).toEqual([["browser.clear", { sessionKey: "project:alpha:cli:main" }]]);
    expect(shown).toEqual(["CLEARED"]);
  });

  it("거부는 오류 메시지를 그대로 보여 준다", async () => {
    const { handlers, shown } = setup(() => new Error("REFUSED"));
    await handlers.browser("login https://a.com");
    expect(shown).toEqual(["REFUSED"]);
  });

  it.each([[""], ["login"], ["login a b"], ["clear x"], ["open https://a.com"]])("잘못된 인자 %j 는 사용법만 보이고 RPC 를 보내지 않는다", async (args) => {
    const { handlers, request, shown } = setup(() => ({}));
    await handlers.browser(args);
    expect(request).not.toHaveBeenCalled();
    expect(shown).toEqual([T.browser.usage]);
  });
});
