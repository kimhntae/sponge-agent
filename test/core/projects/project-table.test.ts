/**
 * `/project list` 상태 표 — 순수 함수 (T-334 §5 T1~T8, L1~L3).
 * 폭은 표시 칸(한글 2칸)으로 센다. 시계는 `nowMs` 로 주입한다.
 */
import stringWidth from "string-width";
import { describe, expect, it } from "vitest";
import type { ProjectSummary } from "../../../src/contracts/commands/owner-commands.js";
import { ownerCommandText } from "../../../src/core/commands/owner-command-text.js";
import {
  ageLabel,
  formatProjectTable,
  latestConversationAt,
  PROJECT_TABLE_PHONE_WIDTH,
} from "../../../src/core/projects/project-table.js";

const KO = ownerCommandText("ko").project.table;
const EN = ownerCommandText("en").project.table;
const NOW = Date.parse("2026-11-04T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

const row = (over: Partial<ProjectSummary> & { name: string }): ProjectSummary => ({
  current: false,
  scheduledJobs: 0,
  deletable: true,
  ...over,
});

const linesOf = (table: string) => table.split("\n");
const widest = (table: string) => Math.max(...linesOf(table).map((line) => stringWidth(line)));

describe("formatProjectTable — 칸과 현재 표시", () => {
  it("T1 행 3개·현재 1개·폭 36 — 현재 행에만 ●, 칸 순서는 ●·이름·설명·마지막 대화·예약", () => {
    const rows = [
      row({ name: "alpha", description: "d-a", lastActiveAt: ago(3 * DAY), scheduledJobs: 2 }),
      row({ name: "beta", current: true, deletable: false, description: "d-b" }),
      row({ name: "gamma" }),
    ];
    const table = formatProjectTable(rows, KO, { nowMs: NOW, width: 36 });
    const [header, ...body] = linesOf(table);
    expect(body).toHaveLength(3);
    // Header column order.
    const at = (label: string) => header!.indexOf(label);
    expect(at(KO.name)).toBeGreaterThanOrEqual(0);
    expect(at(KO.name)).toBeLessThan(at(KO.description));
    expect(at(KO.description)).toBeLessThan(at(KO.lastActive));
    expect(at(KO.lastActive)).toBeLessThan(at(KO.jobs));
    // The mark only on the current row, first.
    expect(body.filter((line) => line.includes("●"))).toHaveLength(1);
    expect(body[1]!.startsWith("●")).toBe(true);
    expect(body[0]!.startsWith("●")).toBe(false);
    // A row's cells in the same order.
    const alpha = body[0]!;
    expect(alpha.indexOf("alpha")).toBeLessThan(alpha.indexOf("d-a"));
    expect(alpha.indexOf("d-a")).toBeLessThan(alpha.indexOf(KO.age.days(3)));
    expect(alpha.indexOf(KO.age.days(3))).toBeLessThan(alpha.lastIndexOf("2"));
    expect(widest(table)).toBeLessThanOrEqual(36);
  });

  it("T2 긴 영문 설명·폭 36 — 모든 줄 ≤ 36, 잘린 설명은 … 로 끝", () => {
    const long = "Collects daily stock prices and writes a short morning report for the owner";
    const table = formatProjectTable([row({ name: "stocks", description: long, scheduledJobs: 1 })], EN, { nowMs: NOW, width: 36 });
    for (const line of linesOf(table)) expect(stringWidth(line)).toBeLessThanOrEqual(36);
    const body = linesOf(table)[1]!;
    expect(body).toContain("…");
    expect(body).not.toContain(long);
  });

  it("T3 긴 한글 설명·폭 36 — 한글 1자는 2칸, 모든 줄 ≤ 36, … 로 끝", () => {
    const long = "매일 아침 주식 시세를 모아 짧은 보고서를 써서 보내는 프로젝트입니다";
    const table = formatProjectTable([row({ name: "stocks", description: long })], KO, { nowMs: NOW, width: 36 });
    for (const line of linesOf(table)) expect(stringWidth(line)).toBeLessThanOrEqual(36);
    const body = linesOf(table)[1]!;
    expect(body).toContain("…");
    expect(body).not.toContain(long);
    // Counted in cells, not characters: the line would pass a .length check long before it fits 36 cells.
    expect(stringWidth(body)).toBeGreaterThan(body.length);
  });

  it("T4 설명·마지막 대화 없음·예약 0 — 빈 칸 표시, undefined·NaN·null 문자열 없음", () => {
    const table = formatProjectTable([row({ name: "empty" })], KO, { nowMs: NOW, width: 36 });
    expect(table).not.toMatch(/undefined|NaN|null/);
    const body = linesOf(table)[1]!;
    expect(body).toContain("empty");
    expect(body).toContain(KO.age.none);
    expect(body.trimEnd().endsWith("0")).toBe(true);
  });

  it("T5 상대 시각 — 3일 전·5분 전, 미래·잘못된 시각은 깨지지 않는다", () => {
    expect(ageLabel(ago(3 * DAY), NOW, KO.age)).toBe("3일 전");
    expect(ageLabel(ago(5 * MIN), NOW, KO.age)).toBe("5분 전");
    expect(ageLabel(ago(2 * 60 * MIN), NOW, KO.age)).toBe("2시간 전");
    expect(ageLabel(ago(-10 * MIN), NOW, KO.age)).toBe(KO.age.now);
    expect(ageLabel("not-a-date", NOW, KO.age)).toBe(KO.age.none);
    expect(ageLabel(undefined, NOW, KO.age)).toBe(KO.age.none);
    const table = formatProjectTable([row({ name: "future", lastActiveAt: ago(-DAY) })], KO, { nowMs: NOW, width: 36 });
    expect(table).not.toMatch(/-\d|NaN|undefined/);
  });

  it("T6 topics 를 주면 토픽 칸이 생기고, 안 주면 없다", () => {
    const rows = [row({ name: "alpha" }), row({ name: "beta" })];
    const topics = new Map([["alpha", "#374"]]);
    const withTopics = formatProjectTable(rows, KO, { nowMs: NOW, width: 60, topics });
    expect(linesOf(withTopics)[0]).toContain(KO.topic);
    expect(linesOf(withTopics)[1]).toContain("#374");
    const without = formatProjectTable(rows, KO, { nowMs: NOW, width: 60 });
    expect(linesOf(without)[0]).not.toContain(KO.topic);
    expect(without).not.toContain("#374");
  });

  it("T7 아주 좁은 폭(20) — 예외 없이 그리고, 이름은 자르지 않는다", () => {
    const rows = [row({ name: "a-very-long-project-name", description: "설명이 아주 길게 이어지는 프로젝트" })];
    let table = "";
    expect(() => {
      table = formatProjectTable(rows, KO, { nowMs: NOW, width: 20 });
    }).not.toThrow();
    expect(linesOf(table)[1]).toContain("a-very-long-project-name");
  });

  it("T8 같은 입력은 같은 문자열 (nowMs 주입, 결정적)", () => {
    const rows = [row({ name: "alpha", description: "x", lastActiveAt: ago(5 * MIN), scheduledJobs: 3 }), row({ name: "beta", current: true })];
    const options = { nowMs: NOW, width: PROJECT_TABLE_PHONE_WIDTH };
    expect(formatProjectTable(rows, KO, options)).toBe(formatProjectTable(rows, KO, options));
  });

  it("T2·T3 설명 속 개행은 표에 실리지 않는다 — 줄 수는 머리 + 행 수", () => {
    const table = formatProjectTable([row({ name: "alpha", description: "첫 줄\n둘째 줄" })], KO, { nowMs: NOW, width: 60 });
    expect(linesOf(table)).toHaveLength(2);
  });
});

describe("latestConversationAt — 사람이 대화한 세션의 최신 updatedAt", () => {
  it("L1 일반·cron·subagent·acp 가 섞이면 일반 세션 중 최신", () => {
    const sessions = [
      { key: "project:alpha:cli:main", updatedAt: "2026-11-01T00:00:00.000Z" },
      { key: "project:alpha:telegram:dm:1", updatedAt: "2026-11-02T00:00:00.000Z" },
      { key: "project:alpha:cron:daily", updatedAt: "2026-11-03T00:00:00.000Z" },
      { key: "project:alpha:subagent:x", updatedAt: "2026-11-03T01:00:00.000Z" },
      { key: "project:alpha:acp:y", updatedAt: "2026-11-03T02:00:00.000Z" },
    ];
    expect(latestConversationAt(sessions)).toBe("2026-11-02T00:00:00.000Z");
  });

  it("L2 cron 세션만 있으면 undefined", () => {
    expect(latestConversationAt([{ key: "project:alpha:cron:daily", updatedAt: "2026-11-03T00:00:00.000Z" }])).toBeUndefined();
  });

  it("L3 빈 목록은 undefined", () => {
    expect(latestConversationAt([])).toBeUndefined();
  });
});
