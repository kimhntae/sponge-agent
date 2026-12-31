import { describe, expect, it } from "vitest";
import { composeSessionSystemContext } from "../../../src/app/projects/session-system-context.js";
import { parseBasePrompt, renderBasePrompt, renderLanguageLine } from "../../../src/core/projects/base-prompt.js";
import { MCP_BRIDGE_PROVIDER_ID } from "../../../src/contracts/providers/descriptor.js";
import { realPrompts } from "../../helpers/prompt-templates.js";

const trust = { reach: "owner-only", trust: "live-owner" } as const;
const base = {
  assembled: { stable: "S", variable: "V" },
  basePrompt: undefined,
  channelType: "cli" as const,
  channelConversationLabel: () => "x",
  channelDrawsTables: () => false,
  ownerCommands: [],
  trust,
  guideOffered: false,
  contextEntries: [],
  provider: "anthropic",
  model: "model-a",
  clock: { atMs: Date.parse("2026-12-14T03:00:00Z"), timeZone: "Asia/Seoul" },
};

describe("composeSessionSystemContext", () => {
  it("passes the assembly through when nothing varies", () => {
    expect(composeSessionSystemContext(base)).toEqual({ stable: "S", variable: "V" });
  });

  it("returns undefined with no assembly and no naming rule", () => {
    expect(composeSessionSystemContext({ ...base, assembled: undefined })).toBeUndefined();
  });

  it("adds the naming rule to stable only for the MCP bridge provider", () => {
    const bridge = composeSessionSystemContext({ ...base, provider: MCP_BRIDGE_PROVIDER_ID });
    expect(bridge?.stable.startsWith("S\n\n")).toBe(true);
    expect(bridge?.variable).toBe("V");
  });
});

describe("소유자 대화 줄 — 그 채널의 명령 목록이 실린다 (T-1403)", () => {
  const sections = {
    identity: "I",
    language: "L {{responseLanguage}}",
    languageAfterTools: "A {{responseLanguage}}",
    projectLine: "P {{project}}",
    workspace: "W {{project}}",
    shared: "S",
    guide: "G",
    attitude: "A",
    conversationOwner: "Conversation: {{channel}} — commands: {{ownerCommands}}",
    conversationOwnerGuide: "OwnerGuide",
    conversationScheduled: "Scheduled",
    conversationThirdParty: "Third {{channel}}",
    conversationNoTables: "NoTables {{channel}}",
    today: "Today {{date}} {{weekday}}",
    model: "Model {{model}}",
  };
  const parsed = parseBasePrompt(
    Object.entries(sections).map(([name, body]) => `<!-- section: ${name} -->\n${body}\n`).join("\n"),
  );
  if (!parsed.ok) throw new Error(parsed.reason);
  const withLine = {
    ...base,
    basePrompt: { template: parsed.value, locale: "ko" as const },
    channelConversationLabel: () => "Telegram",
    channelDrawsTables: () => false,
    ownerCommands: [
      { label: "CLI", commands: [{ name: "compact", description: "Compact" }, { name: "exit", description: "Quit" }] },
      { label: "Telegram", commands: [{ name: "stop", description: "Stop" }, { name: "project", description: "Projects" }] },
    ],
  };

  it("T13 두 채널 목록이 채널 이름과 함께 실리고, 이 세션의 채널 것이 앞에 온다", () => {
    const telegram = composeSessionSystemContext({ ...withLine, channelType: "telegram" })?.variable ?? "";
    expect(telegram).toContain("Conversation: Telegram — commands: Telegram: /stop (Stop), /project (Projects); CLI: /compact (Compact), /exit (Quit)");
    for (const channelType of ["cli"] as const) {
      const cli = composeSessionSystemContext({ ...withLine, channelType })?.variable ?? "";
      expect(cli).toContain("Conversation: CLI — commands: CLI: /compact (Compact), /exit (Quit); Telegram: /stop (Stop), /project (Projects)");
    }
  });

  it("T14 받은 guideOffered 를 대화 줄에 넘긴다 — 참이면 소유자 줄 뒤에 가이드 문장, 거짓이면 없음 (T-1901)", () => {
    const on = composeSessionSystemContext({ ...withLine, channelType: "cli", guideOffered: true })?.variable ?? "";
    expect(on).toMatch(/Conversation: CLI — commands: [^\n]* OwnerGuide/);
    expect(on.split("OwnerGuide").length - 1).toBe(1);
    const off = composeSessionSystemContext({ ...withLine, channelType: "cli", guideOffered: false })?.variable ?? "";
    expect(off).not.toContain("OwnerGuide");
    // The sentence goes in the variable part only: the cached stable prefix is the same either way.
    expect(composeSessionSystemContext({ ...withLine, guideOffered: true })?.stable).toBe(
      composeSessionSystemContext({ ...withLine, guideOffered: false })?.stable,
    );
  });
  // T-1905: the language line closes the per-session part — after the conversation line and the session context.
  const sessions = [
    ["소유자", trust],
    ["예약 실행", { reach: "owner-only", trust: "deferred-owner" }],
    ["제3자", { reach: "third-party", trust: "third-party" }],
  ] as const;
  const languageCases = sessions.flatMap(([kind, sessionTrust]) =>
    ([["ko", "Korean"], ["en", "English"]] as const).map(([locale, name]) => ({ kind, sessionTrust, locale, name })),
  );

  it.each(languageCases)(
    "T15 $kind · $locale — 언어 줄은 variable 의 맨 끝에 한 번, 대화 줄과 세션 컨텍스트 뒤에 있고 stable 에는 없다 (T-1905)",
    ({ sessionTrust, locale, name }) => {
      const composed = composeSessionSystemContext({
        ...withLine,
        basePrompt: { template: parsed.value, locale },
        channelType: "cli",
        trust: sessionTrust,
        contextEntries: [{ key: "focus", value: "CTX_ENTRY_MARKER" }],
      });
      const variable = composed?.variable ?? "";
      const line = `L ${name}`;
      expect(variable.trimEnd().endsWith(line)).toBe(true);
      expect(variable.split(line).length - 1).toBe(1);
      expect(composed?.stable ?? "").not.toContain(line);
      const conversation = Math.max(variable.indexOf("Conversation:"), variable.indexOf("Scheduled"), variable.indexOf("Third "));
      expect(conversation).toBeGreaterThanOrEqual(0);
      expect(conversation).toBeLessThan(variable.lastIndexOf(line));
      if (sessionTrust.reach === "owner-only") {
        expect(variable.indexOf("CTX_ENTRY_MARKER")).toBeLessThan(variable.lastIndexOf(line));
      }
    },
  );

  it.each(languageCases)(
    "TD-04·CD-01 $kind · $locale — 날짜 줄은 한 번, 언어 줄 바로 앞에 있다. stable 에는 없다 (T-2019, 예약은 T-2027)",
    ({ sessionTrust, locale, name }) => {
      const composed = composeSessionSystemContext({
        ...withLine,
        basePrompt: { template: parsed.value, locale },
        channelType: "cli",
        trust: sessionTrust,
        contextEntries: [{ key: "focus", value: "CTX_ENTRY_MARKER" }],
      });
      const lines = (composed?.variable ?? "").split("\n").filter((line) => line.trim() !== "");
      expect(lines.at(-1)).toBe(`L ${name}`);
      expect(composed?.stable ?? "").not.toContain("Today ");
      const days = lines.filter((line) => line.startsWith("Today "));
      expect(days).toEqual(["Today 2026-12-14 Monday"]);
      expect(lines.at(-2)).toBe("Today 2026-12-14 Monday");
    },
  );

  it.each(languageCases)(
    "CD-03 $kind · $locale — 날짜가 이미 메시지에 있으면 날짜 줄만 빠지고 나머지는 글자까지 같다 (T-2027)",
    ({ sessionTrust, locale }) => {
      const params = { ...withLine, basePrompt: { template: parsed.value, locale }, channelType: "cli" as const, trust: sessionTrust };
      const dated = composeSessionSystemContext(params);
      const undated = composeSessionSystemContext({ ...params, clock: "in-message" });
      expect(undated?.variable).not.toContain("Today ");
      expect(undated?.variable).toBe(dated?.variable?.replace("Today 2026-12-14 Monday\n\n", ""));
      expect(undated?.stable).toBe(dated?.stable);
    },
  );

  it("TD-05 날짜가 바뀌어도 stable 은 글자까지 같고, variable 은 날짜 줄 하나만 다르다 (T-2019)", () => {
    const on = (iso: string) =>
      composeSessionSystemContext({ ...withLine, clock: { atMs: Date.parse(iso), timeZone: "Asia/Seoul" } });
    const before = on("2026-12-13T03:00:00Z");
    const after = on("2026-12-14T03:00:00Z");
    expect(after?.stable).toBe(before?.stable);
    const beforeLines = (before?.variable ?? "").split("\n");
    const afterLines = (after?.variable ?? "").split("\n");
    expect(afterLines).toHaveLength(beforeLines.length);
    expect(afterLines.filter((line, i) => line !== beforeLines[i])).toEqual(["Today 2026-12-14 Monday"]);
  });

  const linesOf = (text: string | undefined): string[] => (text ?? "").split("\n").filter((line) => line.trim() !== "");

  it.each(languageCases)(
    "AM-04·AM-05 $kind · $locale — 모델 줄은 한 번, 오늘 줄 바로 앞이다. 날짜가 메시지에 있어도 남는다 (T-2402)",
    ({ sessionTrust, locale, name }) => {
      const params = {
        ...withLine,
        basePrompt: { template: parsed.value, locale },
        channelType: "cli" as const,
        trust: sessionTrust,
        contextEntries: [{ key: "focus", value: "CTX_ENTRY_MARKER" }],
      };
      const composed = composeSessionSystemContext(params);
      const lines = linesOf(composed?.variable);
      expect(lines.slice(-3)).toEqual(["Model model-a", "Today 2026-12-14 Monday", `L ${name}`]);
      expect(lines.filter((line) => line.startsWith("Model "))).toHaveLength(1);
      expect(lines.findIndex((line) => /^(Conversation:|Scheduled|Third )/.test(line))).toBeGreaterThanOrEqual(0);
      if (sessionTrust.reach === "owner-only") {
        const context = lines.findIndex((line) => line.includes("CTX_ENTRY_MARKER"));
        expect(context).toBeGreaterThanOrEqual(0);
        expect(context).toBeLessThan(lines.indexOf("Model model-a"));
      }
      expect(composed?.stable ?? "").not.toContain("Model ");
      const late = linesOf(composeSessionSystemContext({ ...params, clock: "in-message" })?.variable);
      expect(late.slice(-2)).toEqual(["Model model-a", `L ${name}`]);
      expect(late.filter((line) => line.startsWith("Today "))).toEqual([]);
    },
  );

  it("AM-06 모델이 바뀌어도 stable 은 글자까지 같고, variable 은 모델 줄 하나만 다르다 (T-2402)", () => {
    const before = composeSessionSystemContext(withLine);
    const after = composeSessionSystemContext({ ...withLine, model: "model-b" });
    expect(after?.stable).toBe(before?.stable);
    const beforeLines = (before?.variable ?? "").split("\n");
    const afterLines = (after?.variable ?? "").split("\n");
    expect(afterLines).toHaveLength(beforeLines.length);
    expect(afterLines.filter((line, i) => line !== beforeLines[i])).toEqual(["Model model-b"]);
  });

  it("AM-07 모델 이름이 아니라 라우팅 값 default 면 모델 줄만 빠진다 (T-2402)", () => {
    const named = composeSessionSystemContext(withLine);
    const unnamed = composeSessionSystemContext({ ...withLine, model: "default" });
    expect(unnamed?.variable).not.toContain("Model ");
    expect(unnamed?.variable).toBe(named?.variable?.replace("Model model-a\n\n", ""));
    expect(unnamed?.stable).toBe(named?.stable);
  });

  it("T16 기본 지시문이 없으면 언어 줄도 없다 — 조립을 그대로 넘긴다 (T-1905)", () => {
    const composed = composeSessionSystemContext(base);
    expect(composed).toEqual({ stable: "S", variable: "V" });
    expect(JSON.stringify(composed)).not.toContain("preferred language");
  });
});

describe("기본 태도의 도구 이름 줄 — 실제 지시문, provider 별 이름으로 채운다 (T-1948)", () => {
  const real = realPrompts().base;
  const project = { name: "daily", dir: "/Users/u/.sponge/projects/daily" };
  const sessions = [
    ["소유자", { reach: "owner-only", trust: "live-owner" }],
    ["예약 실행", { reach: "owner-only", trust: "deferred-owner" }],
    ["제3자", { reach: "third-party", trust: "third-party" }],
  ] as const;
  const providers = [
    ["MCP 다리", MCP_BRIDGE_PROVIDER_ID, "mcp__sponge__cron_list"],
    ["API provider", "anthropic", "cron_list"],
  ] as const;
  const cases = sessions.flatMap(([kind, sessionTrust]) =>
    providers.map(([label, provider, name]) => ({ kind, sessionTrust, label, provider, name })),
  );

  it.each(cases)("TP-1·TP-2 $kind · $label — 그 provider 의 이름으로 한 번, 채우지 않은 자리표시 없음", ({ sessionTrust, provider, name }) => {
    const composed = composeSessionSystemContext({
      ...base,
      assembled: { stable: renderBasePrompt(real, { project, reach: sessionTrust.reach }), variable: "" },
      basePrompt: { template: real, locale: "ko" },
      trust: sessionTrust,
      provider,
    });
    const text = `${composed?.stable ?? ""}\n${composed?.variable ?? ""}`;
    const line = `- Do not write tool names such as ${name} in replies; say what you did in plain words.`;
    expect(text.split(line).length - 1).toBe(1);
    expect(text).not.toContain("{{tool:");
    if (provider !== MCP_BRIDGE_PROVIDER_ID) expect(text).not.toContain("mcp__sponge__");
  });
});

describe("도구 결과 뒤에 실을 언어 줄 (T-2035)", () => {
  const template = realPrompts().base;
  const composeWith = (languageAfterTools: string) =>
    composeSessionSystemContext({ ...base, basePrompt: { template: { ...template, languageAfterTools }, locale: "ko" } });

  it("LA-S1 afterToolResults 는 짧은 표시 모양의 언어 줄이고 variable 은 선호 언어 문장으로 끝난다 (T-2061)", () => {
    const composed = composeSessionSystemContext({ ...base, basePrompt: { template, locale: "ko" } });
    expect(composed?.afterToolResults).toBe("[preferred language: Korean]");
    expect(composed?.variable?.endsWith(renderLanguageLine(template, "ko"))).toBe(true);
    expect(composed?.variable).not.toContain("[preferred language:");
  });

  it("LA-S2 언어 줄이 비면 afterToolResults 키가 없다", () => {
    expect("afterToolResults" in (composeWith("") ?? {})).toBe(false);
  });

  it("LA-S3 기본 지시문이 없으면 afterToolResults 키가 없다", () => {
    expect("afterToolResults" in (composeSessionSystemContext(base) ?? {})).toBe(false);
  });
});
