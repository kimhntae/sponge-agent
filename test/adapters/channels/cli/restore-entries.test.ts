/**
 * `/resume` 화면 복원 (T-021 D8) — 되돌린 기록의 줄을 화면 entries 로.
 */
import { describe, expect, it } from "vitest";
import { marked, restoreEntries } from "../../../../src/adapters/channels/cli/restore-entries.js";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";
import type { TranscriptEntryShape } from "../../../../src/contracts/runtime.js";
import { COMPACTION_SEED_USER_TEXT } from "../../../../src/core/compaction/compaction-seed.js";
import { renderProjectKickoff } from "../../../../src/core/projects/kickoff.js";
import { realPrompts } from "../../../helpers/prompt-templates.js";

const toolCutOff = cliText("ko").restoredToolCutOff;

describe("restoreEntries", () => {
  it("C-53 user·assistant 는 그대로, tool 은 done·output 없음(헤더 한 줄)", () => {
    const messages: TranscriptEntryShape[] = [
      { role: "user", text: "내 표식은 빨간-여우-7 이야", runId: "r1", at: "2026-10-19T00:00:00.000Z" },
      { role: "tool", toolName: "bash", input: { command: "ls" }, result: "a\nb\nc", runId: "r1" },
      { role: "tool", toolName: "memory_read", runId: "r1" },
      { role: "assistant", text: "기억했어요", runId: "r1", model: "m" },
    ];
    const entries = restoreEntries(messages, toolCutOff);

    expect(entries.map((e) => e.type)).toEqual(["user", "tool", "tool", "assistant"]);
    expect(entries[0]).toMatchObject({ type: "user", text: "내 표식은 빨간-여우-7 이야" });
    expect(entries[3]).toMatchObject({ type: "assistant", text: "기억했어요" });

    const withInput = entries[1];
    expect(withInput).toMatchObject({ type: "tool", toolName: "bash", input: { command: "ls" }, status: "done" });
    expect(withInput).not.toHaveProperty("output");

    const withoutInput = entries[2];
    expect(withoutInput).toMatchObject({ type: "tool", toolName: "memory_read", status: "done" });
    expect(withoutInput).not.toHaveProperty("output");
    expect(withoutInput).not.toHaveProperty("input");
  });

  it("C-53 id·toolUseId 는 결정적이고 서로 겹치지 않는다", () => {
    const messages: TranscriptEntryShape[] = [
      { role: "user", text: "a", runId: "r" },
      { role: "tool", toolName: "t", runId: "r" },
      { role: "tool", toolName: "t", runId: "r" },
    ];
    const first = restoreEntries(messages, toolCutOff);
    const second = restoreEntries(messages, toolCutOff);
    expect(first).toEqual(second);
    const ids = first.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    const toolIds = first.flatMap((e) => (e.type === "tool" ? [e.toolUseId] : []));
    expect(new Set(toolIds).size).toBe(2);
  });

  it("C-53 빈 입력 → 빈 배열", () => {
    expect(restoreEntries([], toolCutOff)).toEqual([]);
  });

  it("R-05 다른 채널(telegram)에서 쓴 줄만 [telegram] 표시 — cli 줄·채널 칸 없는 옛 줄은 그대로", () => {
    const entries = restoreEntries([
      { role: "user", text: "텔레그램에서", runId: "r1", channel: "telegram" },
      { role: "assistant", text: "답", runId: "r1", channel: "telegram" },
      { role: "user", text: "CLI 에서", runId: "r2", channel: "cli" },
      { role: "user", text: "옛 줄", runId: "r3" },
    ], toolCutOff);
    expect(entries.map((e) => ("text" in e ? e.text : ""))).toEqual(["[telegram] 텔레그램에서", "[telegram] 답", "CLI 에서", "옛 줄"]);
  });
});

describe("restoreEntries — 결과 없이 끊긴 도구 줄 (T-1275)", () => {
  it("TL15 cutOff 칸 없는 빈 결과 줄은 지금처럼 done·출력 없음", () => {
    const [entry] = restoreEntries([{ role: "tool", toolName: "bash", input: { command: "ls" }, result: "", runId: "r" }], toolCutOff);
    expect(entry).toMatchObject({ type: "tool", status: "done" });
    expect(entry).not.toHaveProperty("output");
  });

  it("TL16 aborted·timeout·error 줄은 error 블록과 그 이유의 카탈로그 문구 한 줄", () => {
    const ko = cliText("ko");
    for (const why of ["aborted", "timeout", "error"] as const) {
      const [entry] = restoreEntries([{ role: "tool", toolName: "bash", input: { command: "sleep 99" }, result: "", runId: "r", cutOff: why }], ko.restoredToolCutOff);
      expect(entry).toMatchObject({ type: "tool", toolName: "bash", status: "error", output: ko.restoredToolCutOff(why) });
    }
    expect(new Set(["aborted", "timeout", "error"].map((why) => ko.restoredToolCutOff(why))).size).toBe(3);
  });

  it("TL17 모르는 이유는 other 문구 — ko·en 모두 비어 있지 않다", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = cliText(locale);
      const [entry] = restoreEntries([{ role: "tool", toolName: "bash", result: "", runId: "r", cutOff: "future-reason" }], text.restoredToolCutOff);
      expect(entry).toMatchObject({ status: "error", output: text.restoredToolCutOff("future-reason") });
      expect(text.restoredToolCutOff("future-reason").trim()).not.toBe("");
      expect(text.restoredToolCutOff("future-reason")).not.toBe(text.restoredToolCutOff("timeout"));
    }
  });

  it("TL18 en 로캘은 영어 문구, 한글 없음", () => {
    const en = cliText("en");
    for (const why of ["aborted", "timeout", "error", "future-reason"]) {
      const [entry] = restoreEntries([{ role: "tool", toolName: "bash", result: "", runId: "r", cutOff: why }], en.restoredToolCutOff);
      expect(entry).toMatchObject({ status: "error" });
      expect(entry && "output" in entry ? entry.output : "").not.toMatch(/[가-힣]/);
    }
  });
});

describe("marked — 다른 채널 줄 표시 (T-950 D5, 실시간 경로와 공유)", () => {
  it("C1 telegram 은 [telegram] 을 앞에 붙이고, cli·undefined·빈 문자열은 표시 없음", () => {
    expect(marked("질문", "telegram")).toBe("[telegram] 질문");
    expect(marked("질문", "cli")).toBe("질문");
    expect(marked("질문", undefined)).toBe("질문");
    expect(marked("질문", "")).toBe("질문");
  });
});

describe("restoreEntries — 앞 시도의 도구 줄 (T-1350)", () => {
  const tools = (messages: TranscriptEntryShape[]) =>
    restoreEntries(messages, toolCutOff).filter((e) => e.type === "tool");

  it("T-1350 FR14 attempt 칸 없는 옛 줄은 표지 없이 그린다", () => {
    const [tool] = tools([
      { role: "tool", toolName: "bash", runId: "r1" },
      { role: "assistant", text: "a", runId: "r1" },
    ]);
    expect(tool).not.toHaveProperty("earlierAttempt");
    expect(tool).toMatchObject({ status: "done" });
  });

  it("T-1350 FR15 모든 줄이 attempt:1 인 run 은 표지가 없다", () => {
    const [tool] = tools([
      { role: "tool", toolName: "bash", runId: "r1", attempt: 1 },
      { role: "assistant", text: "a", runId: "r1", attempt: 1 },
    ]);
    expect(tool).not.toHaveProperty("earlierAttempt");
  });

  it("T-1350 FR16 failover run — attempt:1 도구는 표지, 답은 그대로", () => {
    const entries = restoreEntries(
      [
        { role: "user", text: "q", runId: "r1" },
        { role: "tool", toolName: "bash", input: { command: "sleep 20" }, runId: "r1", attempt: 1 },
        { role: "assistant", text: "답", runId: "r1", attempt: 2 },
      ],
      toolCutOff,
    );
    expect(entries[1]).toMatchObject({ type: "tool", status: "done", earlierAttempt: true });
    expect(entries[2]).toMatchObject({ type: "assistant", text: "답" });
  });

  it("T-1350 FR17 최대 시도 번호는 run 마다 — 다른 run 의 줄이 표지를 만들지 않는다", () => {
    const [a, b] = tools([
      { role: "tool", toolName: "bash", runId: "A", attempt: 1 },
      { role: "assistant", text: "a", runId: "A", attempt: 2 },
      { role: "tool", toolName: "bash", runId: "B", attempt: 1 },
      { role: "assistant", text: "b", runId: "B", attempt: 1 },
    ]);
    expect(a).toMatchObject({ earlierAttempt: true });
    expect(b).not.toHaveProperty("earlierAttempt");
  });

  it("T-1350 FR18 앞 시도의 끊긴 도구 줄은 지금처럼 error 블록·이유 문구에 표지를 더한다", () => {
    const [tool] = tools([
      { role: "tool", toolName: "bash", runId: "r1", attempt: 1, cutOff: "error" },
      { role: "assistant", text: "a", runId: "r1", attempt: 2 },
    ]);
    expect(tool).toMatchObject({ status: "error", output: toolCutOff("error"), earlierAttempt: true });
  });

  it("T-1350 FR19 받아들인 한계 — 뒤 시도의 줄이 하나도 없으면 표지가 없다", () => {
    const [tool] = tools([{ role: "tool", toolName: "bash", runId: "r1", attempt: 1 }]);
    expect(tool).not.toHaveProperty("earlierAttempt");
  });

  it("T-1350 FR20 2시도 도구는 표지 없음, 1시도 도구만 표지", () => {
    const [first, second] = tools([
      { role: "tool", toolName: "bash", runId: "r1", attempt: 1 },
      { role: "tool", toolName: "read_file", runId: "r1", attempt: 2 },
      { role: "assistant", text: "a", runId: "r1", attempt: 2 },
    ]);
    expect(first).toMatchObject({ toolName: "bash", earlierAttempt: true });
    expect(second).not.toHaveProperty("earlierAttempt");
  });
});

describe("restoreEntries — 새 프로젝트의 시작 지시문 (T-2181)", () => {
  const kickoff = renderProjectKickoff(realPrompts().projectKickoff, "p2");

  it("K1 지시문 줄만 빠지고 나머지 entry 의 순서·id·본문은 그대로다", () => {
    const withFirst = (text: string): TranscriptEntryShape[] => [
      { role: "user", text, runId: "r1" },
      { role: "tool", toolName: "read_file", input: { path: "PROJECT.md" }, runId: "r1" },
      { role: "assistant", text: "초안이에요", runId: "r1" },
      { role: "user", text: "다음 질문", runId: "r2" },
      { role: "assistant", text: "답", runId: "r2" },
    ];
    const entries = restoreEntries(withFirst(kickoff), toolCutOff);
    expect(entries.map((e) => e.type)).toEqual(["tool", "assistant", "user", "assistant"]);
    expect(entries).toEqual(restoreEntries(withFirst("보통 글"), toolCutOff).slice(1));
  });

  it.each([
    { channel: "telegram", answer: "[telegram] 초안이에요" },
    { channel: "cli", answer: "초안이에요" },
    { channel: undefined, answer: "초안이에요" },
  ])("K2 어느 채널에서 만든 대화든 지시문은 빠지고 답만 남는다 ($channel)", ({ channel, answer }) => {
    const from = channel === undefined ? {} : { channel };
    const entries = restoreEntries([
      { role: "user", text: kickoff, runId: "r1", ...from },
      { role: "assistant", text: "초안이에요", runId: "r1", ...from },
    ], toolCutOff);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ type: "assistant", text: answer });
  });

  it("K3 지시문의 첫머리로 시작하지 않는 사용자 글은 남는다", () => {
    const quoted = `이 문장이 뭐야?\n${kickoff}`;
    const entries = restoreEntries([
      { role: "user", text: "[sponge] 이게 뭐야?", runId: "r1" },
      { role: "user", text: quoted, runId: "r2" },
      { role: "user", text: quoted, runId: "r3", channel: "telegram" },
    ], toolCutOff);
    expect(entries).toMatchObject([
      { type: "user", text: "[sponge] 이게 뭐야?" },
      { type: "user", text: quoted },
      { type: "user", text: `[telegram] ${quoted}` },
    ]);
  });

  it("K4 지시문과 같은 본문이어도 assistant 줄은 남는다", () => {
    const entries = restoreEntries([{ role: "assistant", text: kickoff, runId: "r1" }], toolCutOff);
    expect(entries).toMatchObject([{ type: "assistant", text: kickoff }]);
  });

  it("K5 지시문뿐인 대화는 빈 화면이다", () => {
    expect(restoreEntries([{ role: "user", text: kickoff, runId: "r1" }], toolCutOff)).toEqual([]);
  });
});

describe("restoreEntries — 압축 뒤 이어가기 줄 (T-2295)", () => {
  const turn: TranscriptEntryShape[] = [
    { role: "user", text: "다음 질문", runId: "r1" },
    { role: "assistant", text: "다음 답", runId: "r1" },
  ];

  it("U1 이어가기 줄은 그리지 않고 요약과 그 뒤 턴은 순서·id 그대로 남는다", () => {
    const entries = restoreEntries([
      { role: "user", text: COMPACTION_SEED_USER_TEXT, runId: "compact-1" },
      { role: "assistant", text: "요약", runId: "compact-1" },
      ...turn,
    ], toolCutOff);
    const plain = restoreEntries([
      { role: "user", text: "보통 글", runId: "r0" },
      { role: "assistant", text: "요약", runId: "compact-1" },
      ...turn,
    ], toolCutOff);
    expect(entries).toEqual(plain.slice(1));
    expect(entries.map((e) => [e.type, "text" in e ? e.text : ""])).toEqual([
      ["assistant", "요약"],
      ["user", "다음 질문"],
      ["assistant", "다음 답"],
    ]);
  });

  it("U2 사용자가 같은 문장을 직접 친 줄은 남는다", () => {
    const entries = restoreEntries([
      { role: "user", text: COMPACTION_SEED_USER_TEXT, runId: "r2" },
      { role: "user", text: COMPACTION_SEED_USER_TEXT, runId: "r3", channel: "telegram" },
    ], toolCutOff);
    expect(entries).toMatchObject([
      { type: "user", text: COMPACTION_SEED_USER_TEXT },
      { type: "user", text: `[telegram] ${COMPACTION_SEED_USER_TEXT}` },
    ]);
  });

  it("U3 요약 답만 있으면 그대로 그린다", () => {
    expect(restoreEntries([{ role: "assistant", text: "요약", runId: "compact-1" }], toolCutOff)).toMatchObject([
      { type: "assistant", text: "요약" },
    ]);
  });

  it("U4 압축 쌍뿐이면 채널 칸과 상관없이 요약만 남는다", () => {
    for (const channel of [undefined, "cli", "telegram"]) {
      const entries = restoreEntries([
        { role: "user", text: COMPACTION_SEED_USER_TEXT, runId: "compact-1", ...(channel !== undefined ? { channel } : {}) },
        { role: "assistant", text: "요약", runId: "compact-1" },
      ], toolCutOff);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ type: "assistant", text: "요약" });
    }
  });
});
