/**
 * CLI 의 /usage·/structure·/context·/skills — 진입점에서 팩토리로 옮겼다(T-035 b D9).
 * 보내는 RPC 메서드·파라미터는 옮기기 전 index.ts 그대로이고, 세션 키는 요청마다 다시 읽는다.
 */
import { describe, expect, it, vi } from "vitest";
import { createSessionCommandHandlers, type SessionCommandRequest } from "../../../src/entrypoints/cli/session-commands.js";
import { parseProjectCommand } from "../../../src/core/commands/owner-command-parse.js";
import { commandText } from "../../../src/entrypoints/cli/command-text.js";
import { renderUsageScreen, displayWidth, type UsageScreenModel } from "../../../src/adapters/channels/cli/usage-screen.js";
import type { SkillPickerEntry } from "../../../src/adapters/channels/cli/components/SkillPicker.js";

const T = commandText("ko");

function setup(options: { reply?: (method: string) => Record<string, unknown> | Error; picker?: boolean; overlay?: boolean; locale?: "ko" | "en"; skillNewSent?: boolean } = {}) {
  let key = "project:alpha:cli:main";
  const shown: string[] = [];
  const sent: [name: string, sessionKey: string, purpose?: string][] = [];
  const picked: SkillPickerEntry[][] = [];
  const switched: SkillPickerEntry[] = [];
  const overlays: string[] = [];
  const models: UsageScreenModel[] = [];
  const refresh = vi.fn();
  const request = vi.fn<SessionCommandRequest>(async (method) => {
    const result = options.reply?.(method) ?? {};
    if (result instanceof Error) throw result;
    return result;
  });
  const handlers = createSessionCommandHandlers({
    locale: options.locale ?? "ko",
    request,
    show: (text) => shown.push(text),
    sessionKey: () => key,
    // Every argument is recorded, so a value added to the request shows up (L-07, T-1189).
    requestSkillNew: (...args) => {
      sent.push(args);
      return options.skillNewSent ?? true;
    },
    ...(options.picker ? {
      showSkillPicker: (entries: SkillPickerEntry[]) => picked.push(entries),
      updateSkillPicker: (entry: SkillPickerEntry) => switched.push(entry),
    } : {}),
    ...(options.overlay ? { showUsageOverlay: (model: UsageScreenModel) => {
      models.push(model);
      overlays.push(renderUsageScreen(model, { columns: 120, rows: 100, color: false }));
    } } : {}),
    refreshSkillCatalog: refresh,
    // `/resume` has its own file (`session-commands-resume.test.ts`); these commands never call it.
    resumeSession: async () => ({ ok: false, reason: "not_found" }),
  });
  return { handlers, request, shown, sent, picked, switched, overlays, models, refresh, setKey: (next: string) => (key = next) };
}

describe("세션 키는 요청마다 다시 읽는다", () => {
  it("키가 바뀐 뒤 다섯 명령이 보내는 RPC 는 전부 새 키를 싣는다", async () => {
    const t = setup();
    t.setKey("project:beta:cli:main");
    await t.handlers.usage();
    await t.handlers.structure("");
    await t.handlers.context("");
    await t.handlers.skills("list");
    await t.handlers.skills("new my-skill");
    // `systemJobs.usage` is the one key-less call: it sums every project (T-174 D8).
    const keyed = t.request.mock.calls.filter(([method]) => method !== "systemJobs.usage");
    expect(keyed.map(([, params]) => params["sessionKey"])).toEqual(Array(keyed.length).fill("project:beta:cli:main"));
    expect(t.request.mock.calls.filter(([method]) => method === "systemJobs.usage").map(([, params]) => params)).toEqual([{}]);
    expect(t.sent.map(([, sessionKey]) => sessionKey)).toEqual(["project:beta:cli:main"]);
  });
});

describe("보내는 RPC 는 옮기기 전과 같다", () => {
  it.each<[string, (h: ReturnType<typeof setup>["handlers"]) => Promise<void>, string, Record<string, unknown>]>([
    ["/usage (usage)", (h) => h.usage(), "usage.get", {}],
    ["/usage (context)", (h) => h.usage(), "context.inspect", {}],
    ["/structure", (h) => h.structure(""), "structure.show", {}],
    ["/context", (h) => h.context(""), "context.list", {}],
    ["/context clear", (h) => h.context("clear"), "context.clear", {}],
    ["/context k v", (h) => h.context("k v w"), "context.set", { key: "k", value: "v w" }],
    ["/skills", (h) => h.skills(""), "skill.list", {}],
    ["/skills trash", (h) => h.skills("trash"), "skill.trash", {}],
    ["/skills show x", (h) => h.skills("show x"), "skill.show", { name: "x" }],
    ["/skills approve x --user", (h) => h.skills("approve x --user"), "skill.approve", { name: "x", toUser: true }],
    ["/skills delete x", (h) => h.skills("delete x"), "skill.delete", { name: "x" }],
    ["/skills restore x", (h) => h.skills("restore x"), "skill.restore", { entry: "x" }],
  ])("%s", async (_name, run, method, extra) => {
    const t = setup();
    await run(t.handlers);
    expect(t.request).toHaveBeenCalledWith(method, { sessionKey: "project:alpha:cli:main", ...extra });
  });

  it("/skills new 는 이름만 skill.new 로 요청한다 — 지시문은 Gateway 가 만든다 (T-1189)", async () => {
    const t = setup();
    await t.handlers.skills("new my-skill");
    expect(t.request).not.toHaveBeenCalled();
    expect(t.sent).toEqual([["my-skill", "project:alpha:cli:main"]]);
    expect(t.shown).toEqual([T.skills.draftRequested("my-skill")]);
  });

  it.each(["ko", "en"] as const)("/skills new 이름 뒤의 글은 적은 그대로 목적으로 간다 (%s, T-2321)", async (locale) => {
    const t = setup({ locale });
    const text = commandText(locale).skills;
    await t.handlers.skills("new my-skill 배포 전에  헬스체크를 하는 스킬");
    expect(t.request).not.toHaveBeenCalled();
    expect(t.sent).toEqual([["my-skill", "project:alpha:cli:main", "배포 전에  헬스체크를 하는 스킬"]]);
    expect(t.shown).toEqual([text.draftRequested("my-skill")]);
  });

  it.each(["--user", "배포 --user 점검", "첫 줄\n둘째  줄"])("/skills new 의 글 %j 은 /project new 의 설명과 똑같이 읽는다 (T-2321)", async (words) => {
    const t = setup();
    await t.handlers.skills(`new my-skill ${words}`);
    expect(t.sent).toEqual([["my-skill", "project:alpha:cli:main", words]]);
    expect(t.shown).toEqual([T.skills.draftRequested("my-skill")]);
    expect(parseProjectCommand(`new my-skill ${words}`)).toEqual({ ok: true, value: { kind: "new", name: "my-skill", description: words } });
  });

  it.each(["ko", "en"] as const)("T-2390 K4 보낸 /skills new 는 요청했다고 말하고 입력 줄에 남기지 않는다 (%s)", async (locale) => {
    const t = setup({ locale });
    const onNotSent = vi.fn();
    await t.handlers.skills("new my-skill", onNotSent);
    expect(t.shown).toEqual([commandText(locale).skills.draftRequested("my-skill")]);
    expect(onNotSent).not.toHaveBeenCalled();
  });

  it("T-2390 K5 보내지 못한 /skills new 는 요청했다고 말하지 않고, 부른 자리에서 바로 못 보냈다고 알린다", async () => {
    const t = setup({ skillNewSent: false });
    const onNotSent = vi.fn();
    const done = t.handlers.skills("new my-skill 목적 글", onNotSent);
    expect(onNotSent).toHaveBeenCalledTimes(1);
    expect(t.shown).toEqual([]);
    await done;
    expect(onNotSent).toHaveBeenCalledTimes(1);
    expect(t.shown).toEqual([]);
  });

  it.each(["list", "show x", "new", "new --user"])("T-2390 K6 /skills %s 는 입력 줄에 남길 것이 없다", async (args) => {
    const t = setup({ skillNewSent: false });
    const onNotSent = vi.fn();
    await t.handlers.skills(args, onNotSent);
    expect(onNotSent).not.toHaveBeenCalled();
  });

  it("/skills new 이름 뒤에 공백만 있으면 이름만 보낸다 (T-2272)", async () => {
    const t = setup();
    await t.handlers.skills("  new   my-skill \t ");
    expect(t.sent).toEqual([["my-skill", "project:alpha:cli:main"]]);
    expect(t.shown).toEqual([T.skills.draftRequested("my-skill")]);
  });

  it.each(["new", "new --user", "new --user my-skill"])("/skills %s 는 이름 자리에 이름이 없어 사용법만 보이고 요청하지 않는다 (T-2272)", async (args) => {
    const t = setup();
    await t.handlers.skills(args);
    expect(t.sent).toEqual([]);
    expect(t.shown).toEqual([T.skills.usageNew]);
  });

  it("/structure 가 파싱되지 않으면 아무것도 보내지 않고 사용법을 보인다", async () => {
    const t = setup();
    await t.handlers.structure("frob");
    expect(t.request).not.toHaveBeenCalled();
    expect(t.shown).toEqual([T.structure.usage]);
  });
});

describe("실패는 표시되고 밖으로 새지 않는다", () => {
  it.each<[string, (h: ReturnType<typeof setup>["handlers"]) => Promise<void>, string]>([
    ["/structure", (h) => h.structure(""), T.structure.failed("boom")],
    ["/context", (h) => h.context(""), T.context.failed("boom")],
    ["/skills", (h) => h.skills("list"), T.skills.failed("boom")],
  ])("%s", async (_name, run, message) => {
    const t = setup({ reply: () => new Error("boom") });
    await expect(run(t.handlers)).resolves.toBeUndefined();
    expect(t.shown).toEqual([message]);
  });
});

describe("/usage 전체 화면", () => {
  const sessionKey = "project:alpha:cli:main";
  const inspected = {
    sections: [{ label: "런타임 프롬프트", tokens: 120, percentOfTotal: 80, group: "system" }],
    totalTokens: 150, windowTokens: 1000, percentOfWindow: 15, toolCount: 3, messageCount: 4,
  };
  const used = {
    aggregates: [{
      sessionKey, model: "cc-sonnet",
      totalInputTokens: 10, totalOutputTokens: 5, totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
    }],
  };
  const jobsUsed = {
    periods: [
      { days: 7, runs: 3, llmCalls: 2, tokens: 1_234 },
      { days: 30, runs: 9, llmCalls: 6, tokens: 5_678 },
    ],
  };
  const replyWith = (
    usage: () => Record<string, unknown> | Error,
    inspect: () => Record<string, unknown> | Error,
    jobs: () => Record<string, unknown> | Error = () => jobsUsed,
  ) =>
    (method: string) => (method === "usage.get" ? usage() : method === "systemJobs.usage" ? jobs() : inspect());

  it("오버레이가 있으면 모델 하나가 한 번 열리고 네 챕터가 세션 실측·프로젝트 실측·추정·시스템 작업 순서로 들어 있다", async () => {
    const t = setup({ overlay: true, reply: replyWith(() => used, () => inspected) });
    await t.handlers.usage();
    expect(t.shown).toEqual([]);
    expect(t.overlays).toHaveLength(1);
    expect(t.models[0]!.hint).toEqual({ keys: ["esc", "q"], text: T.usage.closeHint });
    expect(t.models[0]!.chapters.map((c) => c.body.kind)).toEqual(["models", "models", "context", "models"]);
    const lines = t.overlays[0]!.split("\n");
    expect(lines[lines.length - 1]).toContain(T.usage.closeHint);
    expect(t.overlays[0]).toContain("(실측)");
    expect(t.overlays[0]).toContain("(추정)");
    expect(t.overlays[0]).toContain("cc-sonnet");
    expect(t.overlays[0]).toContain("런타임 프롬프트");
    expect(t.overlays[0]!.indexOf("(실측)")).toBeLessThan(t.overlays[0]!.indexOf("(추정)"));
  });

  it("오버레이 모델에는 화면이 넘칠 때 쓰는 스크롤 안내(↑↓·esc·q, 위치)가 따로 실린다", async () => {
    const t = setup({ overlay: true, reply: replyWith(() => used, () => inspected) });
    await t.handlers.usage();
    const scrollHint = t.models[0]!.scrollHint;
    expect(scrollHint?.keys).toEqual(["↑↓", "esc", "q"]);
    expect(scrollHint?.text(3, 9)).toContain("(3/9)");
  });

  it("비TTY 출력에는 스크롤 안내·위치가 없고 네 장이 다 나온다", async () => {
    const t = setup({ reply: replyWith(() => used, () => inspected) });
    await t.handlers.usage();
    expect(t.shown[0]).not.toMatch(/\(\d+\/\d+\)/);
    expect(t.shown[0]).not.toContain("↑↓");
    expect(t.shown[0]).toContain(T.usage.systemJobs.title);
  });

  it("오버레이가 없으면(비TTY) 같은 모델을 색 없이 폭 80 으로 닫는 키 안내 없이 시스템 메시지 한 번으로 보인다", async () => {
    const t = setup({ reply: replyWith(() => used, () => inspected) });
    await t.handlers.usage();
    expect(t.shown).toHaveLength(1);
    expect(t.shown[0]).toContain("(실측)");
    expect(t.shown[0]).toContain("(추정)");
    expect(t.shown[0]).not.toContain(T.usage.closeHint);
    expect(t.shown[0]).not.toContain("\x1B");
    expect(t.shown[0]!.split("\n").every((l) => displayWidth(l) <= 80)).toBe(true);
    expect(t.shown[0]).toContain("cc-sonnet");
    expect(t.shown[0]).toContain("15");
  });

  it.each([
    ["usage 실패", () => new Error("boom"), () => inspected, T.usage.failed("boom"), "런타임 프롬프트"],
    ["inspect 실패", () => used, () => new Error("boom"), T.contextBreakdown.failed("boom"), "cc-sonnet"],
    ["inspect error 응답", () => used, () => ({ error: { message: "nope" } }), T.contextBreakdown.failed("nope"), "cc-sonnet"],
  ])("%s — 실패한 챕터에 실패 문구가, 다른 챕터에는 데이터가 그대로 나온다", async (_n, usage, inspect, failed, kept) => {
    const t = setup({ overlay: true, reply: replyWith(usage, inspect) });
    await expect(t.handlers.usage()).resolves.toBeUndefined();
    expect(t.overlays).toHaveLength(1);
    expect(t.overlays[0]).toContain(failed);
    expect(t.overlays[0]).toContain(kept);
    expect(t.overlays[0]).toContain("(실측)");
    expect(t.overlays[0]).toContain("(추정)");
  });

  it("둘 다 실패해도 두 실패 챕터로 열린다", async () => {
    const t = setup({ overlay: true, reply: () => new Error("boom") });
    await t.handlers.usage();
    expect(t.overlays).toHaveLength(1);
    expect(t.overlays[0]).toContain(T.usage.failed("boom"));
    expect(t.overlays[0]).toContain(T.contextBreakdown.failed("boom"));
  });

  it("이 세션 기록이 없으면 실측 챕터에 제목과 기록 없음 문구가 나오고 추정 챕터는 영향이 없다", async () => {
    const t = setup({ overlay: true, reply: replyWith(() => ({ aggregates: [] }), () => inspected) });
    await t.handlers.usage();
    expect(t.overlays[0]).toContain("(실측)");
    expect(t.overlays[0]).toContain("아직 기록된 사용량이 없습니다.");
    expect(t.overlays[0]).toContain(T.usage.emptyHint);
    expect(t.models[0]!.chapters[0]!.body.kind).toBe("notice");
    expect(t.overlays[0]).not.toContain(T.usage.headers.detail);
    expect(t.overlays[0]).toContain("런타임 프롬프트");
  });
});

describe("/usage 둘째 장 — 이 프로젝트 전체 (T-230)", () => {
  const row = (sessionKey: string, model: string, input: number, output: number) => ({
    sessionKey, model, totalInputTokens: input, totalOutputTokens: output, totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
  });
  const mixed = {
    aggregates: [
      row("project:alpha:cli:main", "cc-sonnet", 10, 5),
      row("project:alpha:telegram:42", "cc-sonnet", 100, 50),
      row("project:alpha:distill", "cc-haiku", 1_000, 0),
      row("project:alpha2:cli:main", "cc-sonnet", 9_000_001, 0),
      row("project:beta:cli:main", "cc-opus", 8_000_002, 0),
    ],
  };
  const sessionOnly = { aggregates: [row("project:alpha:cli:main", "cc-sonnet", 10, 5)] };
  const inspected = {
    sections: [{ label: "런타임 프롬프트", tokens: 120, percentOfTotal: 80, group: "system" }],
    totalTokens: 150, windowTokens: 1000, percentOfWindow: 15, toolCount: 3, messageCount: 4,
  };
  const jobsUsed = { periods: [{ days: 7, runs: 3, llmCalls: 2, tokens: 1_234 }, { days: 30, runs: 9, llmCalls: 6, tokens: 5_678 }] };
  const reply = (usage: () => Record<string, unknown> | Error) => (method: string) =>
    method === "usage.get" ? usage() : method === "systemJobs.usage" ? jobsUsed : inspected;
  const PROJECT_TITLE = "프로젝트 alpha 토큰 사용량 (실측)";

  it("T230-C1 장은 넷이고 순서는 세션 실측 → 프로젝트 실측 → 추정 → 시스템 작업", async () => {
    const t = setup({ overlay: true, reply: reply(() => mixed) });
    await t.handlers.usage();
    const chapters = t.models[0]!.chapters;
    expect(chapters).toHaveLength(4);
    expect(chapters[1]!.title).toBe(PROJECT_TITLE);
    const screen = t.overlays[0]!;
    const at = (needle: string): number => screen.indexOf(needle);
    expect(at("이 세션 토큰 사용량 (실측)")).toBeGreaterThanOrEqual(0);
    expect(at("이 세션 토큰 사용량 (실측)")).toBeLessThan(at(PROJECT_TITLE));
    expect(at(PROJECT_TITLE)).toBeLessThan(at("(추정)"));
    expect(at("(추정)")).toBeLessThan(at("시스템 작업"));
  });

  it("T230-C2 프로젝트 표는 같은 프로젝트 키 전부를 모델별로 합하고, 다른 프로젝트(alpha2·beta) 행은 없다", async () => {
    const t = setup({ overlay: true, reply: reply(() => mixed) });
    await t.handlers.usage();
    const body = t.models[0]!.chapters[1]!.body;
    expect(body.kind).toBe("models");
    if (body.kind !== "models") return;
    expect(body.rows.map((r) => r.label)).toEqual(["cc-sonnet", "cc-haiku"]);
    expect(body.rows[0]!.total).toBe("165");
    expect(body.rows[0]!.detail).toContain("입력 110");
    expect(body.rows[0]!.detail).toContain("출력 55");
    expect(body.rows[1]!.total).toBe("1,000");
    expect(body.sum?.total).toBe("1,165");
    const text = JSON.stringify(body);
    for (const foreign of ["9,000,001", "8,000,002", "cc-opus"]) expect(text).not.toContain(foreign);
    for (const foreign of ["9,000,001", "8,000,002", "cc-opus"]) expect(t.overlays[0]).not.toContain(foreign);
  });

  it("T230-C3 세션 장은 그대로 — 같은 키 행만 있을 때와 같다", async () => {
    const withProject = setup({ overlay: true, reply: reply(() => mixed) });
    await withProject.handlers.usage();
    const alone = setup({ overlay: true, reply: reply(() => sessionOnly) });
    await alone.handlers.usage();
    expect(withProject.models[0]!.chapters[0]).toEqual(alone.models[0]!.chapters[0]);
  });

  it("T230-C4 usage.get 이 실패하면 세션·프로젝트 두 장 모두 실패 문구이고, 호출은 한 번뿐이다", async () => {
    const t = setup({ overlay: true, reply: reply(() => new Error("boom")) });
    await expect(t.handlers.usage()).resolves.toBeUndefined();
    const [session, project, estimated, jobs] = t.models[0]!.chapters;
    for (const chapter of [session!, project!]) {
      expect(chapter.body.kind).toBe("notice");
      expect(JSON.stringify(chapter.body)).toContain(T.usage.failed("boom"));
    }
    expect(project!.title).toBe(PROJECT_TITLE);
    expect(estimated!.body.kind).toBe("context");
    expect(jobs!.body.kind).toBe("models");
    expect(t.request.mock.calls.filter(([method]) => method === "usage.get")).toHaveLength(1);
  });

  it("T230-C6 기록이 없으면 두 장 모두 빈 문구, 프로젝트 장 제목은 그대로", async () => {
    const t = setup({ overlay: true, reply: reply(() => ({ aggregates: [] })) });
    await t.handlers.usage();
    const [session, project] = t.models[0]!.chapters;
    expect(session!.body.kind).toBe("notice");
    expect(project!.body).toEqual({ kind: "notice", lines: ["아직 기록된 사용량이 없습니다."] });
    expect(project!.title).toBe(PROJECT_TITLE);
  });

  it("T230-C7 이 세션은 비고 같은 프로젝트의 다른 대화만 있으면 프로젝트 장에만 표가 나온다", async () => {
    const t = setup({ overlay: true, reply: reply(() => ({ aggregates: [row("project:alpha:telegram:42", "cc-sonnet", 100, 50)] })) });
    await t.handlers.usage();
    const [session, project] = t.models[0]!.chapters;
    expect(session!.body.kind).toBe("notice");
    expect(project!.body.kind).toBe("models");
    expect(JSON.stringify(project!.body)).toContain('"total":"150"');
  });

  it("T230-C8 비TTY 출력에도 프로젝트 장이 폭 80 안에 색 없이 나온다", async () => {
    const t = setup({ reply: reply(() => mixed) });
    await t.handlers.usage();
    expect(t.shown).toHaveLength(1);
    expect(t.shown[0]).toContain(PROJECT_TITLE);
    expect(t.shown[0]).not.toContain("\x1B");
    expect(t.shown[0]!.split("\n").every((l) => displayWidth(l) <= 80)).toBe(true);
  });

  it("T230-C9 접두 경계 — alpha2 세션이면 alpha2 행만, alpha 행은 없다", async () => {
    const t = setup({ overlay: true, reply: reply(() => mixed) });
    t.setKey("project:alpha2:cli:main");
    await t.handlers.usage();
    const project = t.models[0]!.chapters[1]!;
    expect(project.title).toContain("alpha2");
    expect(project.body.kind).toBe("models");
    if (project.body.kind !== "models") return;
    expect(project.body.rows).toHaveLength(1);
    expect(project.body.rows[0]!.total).toBe("9,000,001");
    expect(JSON.stringify(project.body)).not.toContain("1,165");
  });

  it("T230-C10 붙기 전 빈 키면 프로젝트 장은 행 없이 빈 문구 — 기본 프로젝트 행을 끌어오지 않는다", async () => {
    const t = setup({ overlay: true, reply: reply(() => mixed) });
    t.setKey("");
    await expect(t.handlers.usage()).resolves.toBeUndefined();
    const chapters = t.models[0]!.chapters;
    expect(chapters).toHaveLength(4);
    expect(chapters[1]!.body).toEqual({ kind: "notice", lines: ["아직 기록된 사용량이 없습니다."] });
    const text = JSON.stringify(chapters[1]);
    for (const n of ["165", "9,000,001", "8,000,002"]) expect(text).not.toContain(n);
  });
});

describe("/usage 넷째 장 — 시스템 작업 (T-174 D8)", () => {
  const sessionKey = "project:alpha:cli:main";
  const used = {
    aggregates: [{ sessionKey, model: "cc-sonnet", totalInputTokens: 10, totalOutputTokens: 5, totalCacheReadTokens: 0, totalCacheWriteTokens: 0 }],
  };
  const inspected = {
    sections: [{ label: "런타임 프롬프트", tokens: 120, percentOfTotal: 80, group: "system" }],
    totalTokens: 150, windowTokens: 1000, percentOfWindow: 15, toolCount: 3, messageCount: 4,
  };
  const jobsUsed = {
    periods: [
      { days: 7, runs: 3, llmCalls: 2, tokens: 1_234 },
      { days: 30, runs: 9, llmCalls: 6, tokens: 5_678 },
    ],
  };
  const reply = (jobs: () => Record<string, unknown> | Error) => (method: string) =>
    method === "usage.get" ? used : method === "systemJobs.usage" ? jobs() : inspected;

  it("C-36 넷째 장: 머리글 '시스템 작업', 행 2개(7일·30일) × 토큰·실행·LLM 호출, 본문 종류는 기존 models", async () => {
    const t = setup({ overlay: true, reply: reply(() => jobsUsed) });
    await t.handlers.usage();
    const chapter = t.models[0]!.chapters[3]!;
    expect(chapter.title).toBe("시스템 작업");
    expect(chapter.body).toEqual({
      kind: "models",
      headers: T.usage.systemJobs.headers,
      rows: [
        { label: "최근 7일", total: "1,234", detail: "실행 3회 · LLM 호출 2회" },
        { label: "최근 30일", total: "5,678", detail: "실행 9회 · LLM 호출 6회" },
      ],
    });
    expect(t.overlays[0]).toContain("시스템 작업");
    expect(t.overlays[0]).toContain("최근 30일");
  });

  it("C-36 영문도 대응 문구", () => {
    const en = commandText("en").usage.systemJobs;
    expect(en.title).toBe("System jobs");
    expect(en.period(7)).toBe("Last 7 days");
    expect(en.detail("3", "2")).toBe("3 runs · 2 LLM calls");
  });

  it.each([
    ["오류 응답", () => new Error("history broken")],
    ["메서드 없음(옛 Gateway)", () => new Error("unknown method: systemJobs.usage")],
    ["모양이 다른 응답", () => ({ periods: "nope" })],
  ])("C-37 %s — 넷째 장에만 실패 문구, 앞 세 장은 정상 케이스와 같다", async (_name, jobs) => {
    const ok = setup({ overlay: true, reply: reply(() => jobsUsed) });
    await ok.handlers.usage();
    const failed = setup({ overlay: true, reply: reply(jobs) });
    await expect(failed.handlers.usage()).resolves.toBeUndefined();
    const chapters = failed.models[0]!.chapters;
    expect(chapters.slice(0, 3)).toEqual(ok.models[0]!.chapters.slice(0, 3));
    expect(chapters[3]!.title).toBe("시스템 작업");
    expect(chapters[3]!.body.kind).toBe("notice");
    expect(JSON.stringify(chapters[3]!.body)).toContain("시스템 작업 사용량 조회 실패");
  });

  it("C-40 기록 0건이면 0 합계 두 줄, 오류 아님", async () => {
    const t = setup({ overlay: true, reply: reply(() => ({ periods: [{ days: 7, runs: 0, llmCalls: 0, tokens: 0 }, { days: 30, runs: 0, llmCalls: 0, tokens: 0 }] })) });
    await t.handlers.usage();
    const body = t.models[0]!.chapters[3]!.body;
    expect(body.kind).toBe("models");
    expect(JSON.stringify(body)).toContain("실행 0회 · LLM 호출 0회");
  });
});

describe("/skills 피커", () => {
  const listed = () => ({ entries: [{ name: "a", tier: "active" }], active: ["a"], pending: [] });

  it("피커가 없으면 목록을 글로 보인다", async () => {
    const t = setup({ reply: listed });
    await t.handlers.skills("");
    expect(t.picked).toEqual([]);
    expect(t.shown).toHaveLength(1);
  });

  it("피커가 있고 인자가 없으면 피커를 연다", async () => {
    const t = setup({ reply: listed, picker: true });
    await t.handlers.skills("");
    expect(t.picked).toHaveLength(1);
    expect(t.shown).toEqual([]);
  });

  it("SD-47 무인자 /skills — 응답의 needsReapproval 이 피커 항목 플래그로 넘어간다 (T-269)", async () => {
    const t = setup({ reply: () => ({ ...listed(), needsReapproval: ["a"] }), picker: true });
    await t.handlers.skills("");
    expect(t.picked[0]).toEqual([{ name: "a", tier: "active", needsApproval: true }]);
    expect(t.shown).toEqual([]);
  });

  it("SD-42 /skills list — 응답의 needsReapproval 이 있으면 ⚠, 없으면 그대로 ✓ (T-267)", async () => {
    const withField = setup({ reply: () => ({ ...listed(), needsReapproval: ["a"] }) });
    await withField.handlers.skills("list");
    expect(JSON.stringify(withField.shown)).toContain("⚠ a");
    const without = setup({ reply: listed });
    await without.handlers.skills("list");
    expect(JSON.stringify(without.shown)).toContain("✓ a");
    expect(JSON.stringify(without.shown)).not.toContain("⚠");
  });

  it("SL-14 프로젝트 스킬 없이 번들만 있으면 /skills list·비-TTY /skills·빈 목록 /skills 모두 번들 줄 (T-287)", async () => {
    const onlyBundled = () => ({
      entries: [],
      active: [],
      pending: [],
      catalog: [{ name: "web-access", description: "웹", source: "bundled" }],
    });
    for (const [arg, picker] of [["list", false], ["", false], ["", true]] as const) {
      const t = setup({ reply: onlyBundled, picker });
      await t.handlers.skills(arg);
      expect(t.picked).toEqual([]);
      expect(t.shown).toEqual([[T.skills.listActive(1), T.skills.listBundled("web-access")].join("\n")]);
      expect(t.shown[0]).not.toContain(T.skills.listNone);
    }
    // TTY with project items: the picker opens with the project entries only.
    const t = setup({
      reply: () => ({ ...listed(), catalog: [{ name: "a", source: "project" }, { name: "web-access", source: "bundled" }] }),
      picker: true,
    });
    await t.handlers.skills("");
    expect(t.picked[0]?.map((e) => e.name)).toEqual(["a"]);
  });

  it("T1172 approve 성공 뒤에는 활성화 문구 아래에 /skills list 와 같은 목록이 붙는다", async () => {
    const t = setup({ reply: (method) => (method === "skill.list" ? listed() : {}) });
    const list = setup({ reply: listed });
    await list.handlers.skills("list");
    await t.handlers.skills("approve a");
    expect(t.shown).toEqual([`${T.skills.activated("a")}\n\n${T.skills.approvedNow}\n${list.shown[0]}`]);
  });

  it("T1172 approve 는 됐는데 목록을 못 읽으면 활성화 문구 뒤에 실패 사유를 붙인다", async () => {
    const t = setup({ reply: (method) => (method === "skill.list" ? new Error("boom") : {}) });
    await t.handlers.skills("approve a");
    expect(t.shown[0]).toContain(T.skills.activated("a"));
    expect(t.shown[0]).toContain(T.skills.failed("boom"));
  });

  it("approve·delete·restore 뒤에는 자동완성 목록을 다시 읽는다", async () => {
    const t = setup();
    await t.handlers.skills("approve x");
    await t.handlers.skills("delete x");
    await t.handlers.skills("restore x");
    expect(t.refresh).toHaveBeenCalledTimes(3);
  });
});

/** T-555 D8 — 응답 일부가 틀려도 화면은 그려지고, 틀린 필드만 기본값이 된다. */
describe("부분적으로 틀린 응답 (T-555 D8)", () => {
  it("T555-D8-07 context.inspect 의 숫자 하나·섹션 하나가 틀려도 추정 장이 그려진다", async () => {
    const inspected = {
      sections: [{ label: "런타임 프롬프트", tokens: 120, percentOfTotal: 80, group: "system" }, { label: 7 }],
      totalTokens: 150, windowTokens: 1000, percentOfWindow: 15, toolCount: "3", messageCount: 4,
    };
    const t = setup({ overlay: true, reply: (method) => (method === "context.inspect" ? inspected : {}) });
    await t.handlers.usage();
    const context = t.models[0]!.chapters.find((c) => c.body.kind === "context");
    expect(context?.body.kind).toBe("context");
    expect(t.overlays[0]).toContain("런타임 프롬프트");
    expect(t.overlays[0]).not.toContain(T.contextBreakdown.failed(""));
    expect(t.overlays[0]).toContain(T.contextBreakdown.counts(0, 4));
  });

  it("T555-D8-07 skill.list 의 목록에 문자열 아닌 항목이 섞여도 목록이 그려진다", async () => {
    const t = setup({ reply: () => ({ active: ["a", 3], pending: "x", needsReapproval: [null] }) });
    await t.handlers.skills("list");
    const out = JSON.stringify(t.shown);
    expect(out).toContain("✓ a");
    expect(out).not.toContain(T.skills.failed(""));
  });
});

describe("/skills trash — 폴더 이름 (T-2043)", () => {
  it("C3 C7 항목 하나가 한 줄이고 안 보이는 문자가 드러난다", async () => {
    const t = setup({ reply: () => ({ entries: ["a\n  • b", "​‮"] }) });
    await t.handlers.skills("trash");
    expect(t.shown).toEqual([`${T.skills.trashHeader(2)}\n  • a⟨U+000A⟩  • b\n  • ⟨U+200B⟩⟨U+202E⟩`]);
  });
});

describe("/skills on|off (T-2233)", () => {
  const answer = (over: Record<string, unknown> = {}) => ({ name: "weather", enabled: false, changed: true, missingBins: [], missingEnvs: [], ...over });

  it.each([["off", false], ["on", true]] as const)("T-2233 K1 /skills %s weather", async (sub, enabled) => {
    const t = setup({ reply: () => answer({ enabled }) });
    await t.handlers.skills(`${sub} weather`);
    expect(t.request.mock.calls).toEqual([["skill.setEnabled", { sessionKey: "project:alpha:cli:main", name: "weather", enabled }]]);
    expect(t.shown).toEqual([enabled ? T.skills.turnedOn("weather") : T.skills.turnedOff("weather")]);
    expect(t.refresh).toHaveBeenCalledTimes(1);
  });

  it.each(["on", "off"])("T-2233 K2 이름 없는 /skills %s 는 보내지 않고 사용법을 보인다", async (sub) => {
    const t = setup();
    await t.handlers.skills(sub);
    expect(t.request).not.toHaveBeenCalled();
    expect(t.shown).toEqual([T.skills.usage]);
  });

  it("T-2233 K3 K6 거부와 모르는 메서드는 오류 한 줄이고 밖으로 새지 않는다", async () => {
    for (const message of ["번들 스킬이 아닙니다", "unknown method: skill.setEnabled"]) {
      const t = setup({ reply: () => new Error(message) });
      await expect(t.handlers.skills("off weather")).resolves.toBeUndefined();
      expect(t.shown).toEqual([T.skills.failed(message)]);
    }
  });

  it("T-2233 K7 /skills list 는 응답의 builtin 을 목록에 싣는다", async () => {
    const t = setup({ reply: () => ({ active: [], pending: [], builtin: [answer()] }) });
    await t.handlers.skills("list");
    expect(t.shown.join("\n")).toContain(T.skills.listBuiltinOff("weather"));
  });
});

describe("/skills 피커의 내장 스킬 (T-2234)", () => {
  const item = (name: string, over: Record<string, unknown> = {}) =>
    ({ name, enabled: true, missingBins: [], missingEnvs: [], ...over });
  const listed = (entries: unknown[], builtin?: unknown) => () =>
    ({ entries, active: [], pending: [], ...(builtin === undefined ? {} : { builtin }) });

  it("T-2234 S1 프로젝트 항목 뒤에 내장 항목이 붙는다", async () => {
    const t = setup({ picker: true, reply: listed([{ name: "a", tier: "active" }], [item("weather"), item("notion", { enabled: false })]) });
    await t.handlers.skills("");
    expect(t.picked[0]).toEqual([
      { name: "a", tier: "active" },
      { tier: "builtin", name: "weather", enabled: true },
      { tier: "builtin", name: "notion", enabled: false },
    ]);
  });

  it("T-2234 S2 내장만 있어도 피커가 있으면 열고, 없으면 글 목록이다", async () => {
    const reply = listed([], [item("weather")]);
    const tty = setup({ picker: true, reply });
    await tty.handlers.skills("");
    expect(tty.picked[0]).toHaveLength(1);
    const pipe = setup({ reply });
    await pipe.handlers.skills("");
    expect(pipe.shown).toHaveLength(1);
  });

  it("T-2234 S3·S4 builtin 이 없거나 모양이 틀려도 프로젝트 항목은 보인다", async () => {
    for (const builtin of [undefined, "x", [null, { name: 1 }]]) {
      const t = setup({ picker: true, reply: listed([{ name: "a", tier: "active" }], builtin) });
      await t.handlers.skills("");
      expect(t.picked[0]).toEqual([{ name: "a", tier: "active" }]);
    }
  });

  it("T-2234 S5·S6 거절되거나 못 읽는 답에서는 피커 행을 바꾸지 않는다", async () => {
    for (const result of [new Error("번들 스킬이 아닙니다"), {}]) {
      const t = setup({ picker: true, reply: () => result });
      await expect(t.handlers.skills("off weather")).resolves.toBeUndefined();
      expect(t.switched).toEqual([]);
    }
  });

  it("T-2234 S7·S8 T-2377 D3 성공한 답의 상태와 사유를 넘긴다 — 바뀐 것이 없어도", async () => {
    const t = setup({ picker: true, reply: () => item("notion", { enabled: false, changed: false, missingEnvs: ["NOTION_KEY"] }) });
    await t.handlers.skills("on notion");
    expect(t.switched).toEqual([{ tier: "builtin", name: "notion", enabled: false, unmet: { bins: [], envs: ["NOTION_KEY"] } }]);
    expect(t.request).toHaveBeenCalledTimes(1);
    expect(t.refresh).toHaveBeenCalledTimes(1);
  });

  it("T-2234 S10 web-access 를 끌 때만 경고한다", async () => {
    for (const [args, name, warns] of [["off web-access", "web-access", true], ["off weather", "weather", false], ["on web-access", "web-access", false]] as const) {
      const t = setup({ picker: true, reply: () => item(name, { enabled: args.startsWith("on"), changed: true }) });
      await t.handlers.skills(args);
      expect(t.shown.join("\n").includes(T.skills.cautionWebAccess)).toBe(warns);
    }
  });
});

describe("/skills — 조건을 못 채운 스킬 (T-2420)", () => {
  const base = { active: ["bad", "ok"], pending: [], entries: [{ name: "bad", tier: "active" }, { name: "ok", tier: "active" }], catalog: [] };
  const unmet = [
    { name: "bad", source: "project", missingBins: ["gh"], missingEnvs: ["KEY"] },
    { name: "s", source: "user", missingBins: ["gh"], missingEnvs: [] },
  ];
  const run = async (reply: Record<string, unknown>, arg: string) => {
    const t = setup({ reply: () => reply, picker: true });
    await t.handlers.skills(arg);
    return { shown: t.shown, picked: t.picked };
  };

  it("T-2420 C3·P8 목록에는 둘 다, 피커에는 프로젝트 항목에만 실리고 공용 줄은 늘지 않는다", async () => {
    const { shown } = await run({ ...base, unmet }, "list");
    expect(shown[0]?.split("\n")).toEqual([
      "활성 스킬 (1):",
      "  ⚠ bad — 조건이 맞지 않아 쓰이지 않음 — 없는 실행 파일: gh · 없는 환경 변수: KEY",
      "  ✓ ok",
      "  ⚠ s (공용 · 조건이 맞지 않아 쓰이지 않음) — 없는 실행 파일: gh",
    ]);
    const { picked } = await run({ ...base, unmet }, "");
    expect(picked).toEqual([[{ name: "bad", tier: "active", unmet: { bins: ["gh"], envs: ["KEY"] } }, { name: "ok", tier: "active" }]]);
  });

  it("T-2420 C3 unmet 을 모르는 옛 Gateway 의 답에서는 이전과 같다", async () => {
    expect((await run(base, "list")).shown).toEqual(["활성 스킬 (2):\n  ✓ bad\n  ✓ ok"]);
    expect((await run(base, "")).picked).toEqual([base.entries]);
  });

  it("T-2420 P3 승인이 필요한 항목에는 승인 표식만 실린다", async () => {
    const { picked } = await run({ ...base, unmet, needsReapproval: ["bad"] }, "");
    expect(picked[0]?.[0]).toEqual({ name: "bad", tier: "active", needsApproval: true });
  });

  it("T-2420 L9·C4 승인 뒤의 목록에 사유 줄이 있고, 목록을 못 읽으면 승인 줄 뒤에 그 이유만 온다", async () => {
    const good = setup({ reply: (method) => (method === "skill.list" ? { ...base, unmet } : {}) });
    await good.handlers.skills("approve bad");
    expect(good.shown[0]).toContain("  ⚠ bad — 조건이 맞지 않아");
    expect(good.shown[0]).not.toContain("✓ bad");
    const failed = setup({ reply: (method) => (method === "skill.list" ? new Error("boom") : {}) });
    await failed.handlers.skills("approve bad");
    expect(failed.shown).toEqual([`${T.skills.activated("bad")}\n\n${T.skills.failed("boom")}`]);
  });
});
