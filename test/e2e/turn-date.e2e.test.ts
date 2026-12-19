/**
 * 오늘 날짜 줄의 **배선** — 실제 Gateway 를 지나 이번 사용자 메시지 앞에만 실리고, 저장되는 기록에는 남지 않는다
 * (T-2019, run 20261214_turn-local-date §5 TD-10).
 *
 * 지난 턴의 메시지에 날짜가 함께 남으면 기록이 턴마다 달라져 프롬프트 캐시가 깨지고, 화면·검색·기억 정리에도
 * 사용자가 쓰지 않은 글이 보인다. 실제 모델이 그 줄을 따르는지는 통합 TC 의 몫이다.
 *
 * 예약 실행도 같은 자리에 한 번 싣고, 늦은 실행은 날짜가 이미 적힌 안내만 받는다 (T-2027, run 20261214_cron-local-date §5 CD-15·16).
 * 회차가 쌓인 예약에서도 날짜는 이번 회차에만 있다 (T-2020·T-2022, run 20261214_past-tool-lines-as-traces §5 TR-24).
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { renderTodayLine } from "../../src/core/projects/base-prompt.js";
import { ProjectStore } from "../../src/platform/projects/store.js";
import { realPrompts } from "../helpers/prompt-templates.js";
import { splitToolRecord } from "../helpers/tool-record.js";
import { GROUP_KEY, OWNER_KEY, systemOf, useScriptedGateway } from "../helpers/scripted-gateway.js";

const { launch, run, queue, requests } = useScriptedGateway();
const count = (text: string, needle: string): number => text.split(needle).length - 1;
const todayLine = (): string =>
  renderTodayLine(realPrompts().base, { atMs: Date.now(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });

function textOf(message: unknown): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((part) => (part as { text?: string }).text ?? "").join("\n") : "";
}

function readAll(dir: string, suffix: string): string {
  if (!fs.existsSync(dir)) return "";
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(suffix))
    .map((name) => fs.readFileSync(path.join(dir, name), "utf8"))
    .join("\n");
}

describe("오늘 날짜 줄이 모델에 닿는다 (T-2019)", () => {
  it.each([
    ["소유자", OWNER_KEY, true],
    ["그룹", GROUP_KEY, false],
  ] as const)("TD-10 %s — 둘째 요청에서도 이번 사용자 메시지 앞에만 한 번 있고, transcript 와 일지에는 없다", async (_label, sessionKey, logged) => {
    const { app, client } = await launch();
    expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
    // 턴 사이에 자정이 지나도 흔들리지 않게 앞뒤의 날짜를 모두 받아 준다.
    const before = todayLine();
    await run(client, sessionKey, [], { message: "첫째 사용자 글" });
    const request = (await run(client, sessionKey, [], { message: "둘째 사용자 글" })).at(-1);
    const lines = [...new Set([before, todayLine()])];
    const days = (text: string): number => lines.reduce((sum, line) => sum + count(text, line), 0);

    const messages = (request?.messages ?? []).map(textOf);
    expect(days(systemOf(request))).toBe(0);
    expect(messages.slice(0, -1).join("\n")).toContain("첫째 사용자 글");
    expect(days(messages.slice(0, -1).join("\n"))).toBe(0);
    const last = messages.at(-1) ?? "";
    expect(days(last)).toBe(1);
    expect(days(last.slice(last.indexOf("<project_context>"), last.indexOf("</project_context>")))).toBe(1);
    expect(last.endsWith("둘째 사용자 글")).toBe(true);

    const transcripts = readAll(path.join(app.dataDir, "state", "projects", "alpha", "sessions"), ".jsonl");
    expect(transcripts).toContain("둘째 사용자 글");
    expect(days(transcripts)).toBe(0);
    if (!logged) return;
    const logsDir = path.join(app.dataDir, "projects", "alpha", "memory", "logs");
    await vi.waitFor(() => expect(readAll(logsDir, ".md")).toContain("둘째 사용자 글"), { timeout: 5_000 });
    expect(days(readAll(logsDir, ".md"))).toBe(0);
  });
});

describe("예약 실행의 날짜 (T-2027)", () => {
  const MIN = 60_000;
  const NOTICE = "[Scheduled run notice]";

  /** 프로젝트 `beta` 와 예약 하나를 심고 띄운다. */
  const launchWithJob = (schedule: () => Record<string, unknown>) =>
    launch({
      prepare: () => {
        const dataDir = process.env["SPONGE_DATA_DIR"]!;
        expect(new ProjectStore({ dataDir }).createProject({ name: "beta", tone: "concise." }).ok).toBe(true);
        const file = dataLayout(dataDir).projectState("beta").cronFile;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const sessionKey = "project:beta:cli:main";
        const job = {
          id: "cron:dated",
          name: "날짜 확인",
          schedule: schedule(),
          message: "예약이 시킨 글",
          sessionKey,
          origin: { channelType: "cli", sessionKey },
        };
        fs.writeFileSync(file, `${JSON.stringify({ version: 2, jobs: [job] }, null, 2)}\n`);
      },
    });

  /** 이미 지난 1회성 예약을 심고 띄운다 — 기동하자마자 발화한다. 그 실행이 모델에 보낸 요청과 저장된 기록을 돌려준다. */
  async function fired(lateMs: number) {
    const before = todayLine();
    const { app } = await launchWithJob(() => ({ kind: "at", at: new Date(Date.now() - lateMs).toISOString() }));
    const sessions = path.join(app.dataDir, "state", "projects", "beta", "sessions");
    await vi.waitFor(() => expect(readAll(sessions, ".jsonl")).toContain("끝"), { timeout: 10_000 });
    const request = requests().find((one) => JSON.stringify(one.messages).includes("예약이 시킨 글"));
    const lines = [...new Set([before, todayLine()])];
    return {
      system: systemOf(request),
      messages: (request?.messages ?? []).map(textOf),
      transcripts: readAll(sessions, ".jsonl"),
      days: (text: string): number => lines.reduce((sum, line) => sum + count(text, line), 0),
    };
  }

  it("CD-15 제때 도는 예약은 이번 메시지 앞에만 한 번 싣고 기록에는 남기지 않는다", async () => {
    const t = await fired(1 * MIN);
    const last = t.messages.at(-1) ?? "";
    expect(t.days(t.system)).toBe(0);
    expect(t.days(t.messages.join("\n"))).toBe(1);
    expect(t.days(last.slice(last.indexOf("<project_context>"), last.indexOf("</project_context>")))).toBe(1);
    expect(last.endsWith("예약이 시킨 글")).toBe(true);
    expect(last).not.toContain(NOTICE);
    expect(t.days(t.transcripts)).toBe(0);
  });

  it("CD-16 늦게 도는 예약은 예정 시각 안내만 한 번 받는다", async () => {
    const t = await fired(10 * MIN);
    expect(t.days([t.system, ...t.messages].join("\n"))).toBe(0);
    expect(count(t.messages.at(-1) ?? "", NOTICE)).toBe(1);
  });

  it("TR-24 회차가 쌓인 예약은 지난 회차의 요청·도구 줄·답과 함께 가도 날짜는 이번 회차에만 한 번 싣는다", async () => {
    const before = todayLine();
    // 첫 회차만 도구를 부른다 — 뒤 회차의 기록에 지난 도구 줄이 있다.
    queue([{ name: "glob", input: { pattern: "*.md" } }]);
    await launchWithJob(() => ({ kind: "every", everyMs: 1_000 }));
    const rounds = () => requests().map((one) => one.messages.map(textOf)).filter((all) => (all.at(-1) ?? "").endsWith("예약이 시킨 글"));
    await vi.waitFor(() => expect(rounds().length).toBeGreaterThanOrEqual(4), { timeout: 20_000 });
    const lines = [...new Set([before, todayLine()])];
    const days = (text: string): number => lines.reduce((sum, line) => sum + count(text, line), 0);

    for (const [index, messages] of rounds().slice(0, 4).entries()) {
      const past = messages.slice(0, -1);
      expect(past.filter((text) => splitToolRecord(text).text === "예약이 시킨 글"), `${index + 1}회차에 실린 지난 요청`).toHaveLength(index);
      expect(days(past.join("\n")), `${index + 1}회차의 지난 글`).toBe(0);
      expect(days(messages.at(-1) ?? ""), `${index + 1}회차의 이번 글`).toBe(1);
      if (index === 0) continue;
      expect(splitToolRecord(past[0]!).lines, `${index + 1}회차의 지난 도구 기록`).toMatch(/^\[tool use: glob\(/);
      expect(past[1]).toBe("끝");
    }
  });
});
