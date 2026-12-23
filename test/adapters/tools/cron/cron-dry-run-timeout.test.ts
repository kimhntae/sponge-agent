/**
 * `cron_create` 의 사전 점검이 제한 시간을 넘었을 때의 안내 (T-270).
 *
 * 시간 초과면 "점검을 수행하지 못했다" 대신 "제한 시간을 넘어 끝나지 못했다"는 이유를 알린다 —
 * 모델 결과(영어)와 사용자 알림(표시 언어) 두 갈래 모두. 그 밖의 점검 실패는 지금 문장 그대로다.
 */
import { describe, expect, it, vi } from "vitest";
import { createCronTools } from "../../../../src/adapters/tools/cron/index.js";
import { bindCronToolWords, cronToolText } from "../../../../src/adapters/tools/cron/cron-tool-text.js";
import { CATALOGS } from "../../../../src/contracts/copy/catalogs.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import type { CronDryRunReport } from "../../../../src/contracts/cron/dry-run.js";
import type { CronRegistrar } from "../../../../src/contracts/cron/registrar.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { noRobots } from "../../../helpers/passing-dry-run.js";

const createCronToolRegistry = (deps: Parameters<typeof createCronTools>[0]) =>
  new CompositeToolRegistry(createCronTools(deps));

const SIGNAL = new AbortController().signal;
const FIXED_NOW = new Date("2026-09-06T12:00:00Z");
const HANGUL = /[가-힣]/;

const MODEL = MODEL_COPY.results.cronPrecheck;

function countOf(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

async function register(locale: "ko" | "en", report: CronDryRunReport) {
  const addJob = vi.fn<CronRegistrar["addJob"]>(() => ({ ok: true }));
  const registrar: CronRegistrar = { addJob, updateJob: () => ({ ok: false, reason: "not-found" }) as const, holdOneShot: () => () => {}, removeJob: () => ({ ok: true }) as const, listJobs: () => [] };
  const notice = vi.fn();
  const registry = createCronToolRegistry({
    locale,
    registrar,
    getSessionKey: () => "project:p1:cron:job-1",
    now: () => FIXED_NOW,
    dryRun: { checkRobots: noRobots, inspect: async () => report },
    getNotice: () => notice,
  });
  const out = (await registry.executeTool("cron_create", { when: "0 9 * * *", prompt: "tidy" }, SIGNAL)) as string;
  const userText = String(notice.mock.calls.find(([kind]) => kind === "cron_dry_run")?.[1] ?? "");
  return { out, userText, addJob };
}

describe("cron_create — 사전 점검 시간 초과 안내 (T-270 §5 TO-7~TO-11)", () => {
  it("TO-7 시간 초과면 모델·사용자 양쪽에 시간 초과 문장이 한 번, 일반 실패 문장은 없다", async () => {
    for (const locale of ["ko", "en"] as const) {
      const { out, userText, addJob } = await register(locale, { ok: false, reason: "x", timedOut: true });
      expect(countOf(out, MODEL.checkTimedOut)).toBe(1);
      expect(out).not.toContain(MODEL.checkFailed);
      const user = CATALOGS[locale].cronTool;
      expect(countOf(userText, user.checkTimedOut)).toBe(1);
      expect(userText).not.toContain(user.checkFailed);
      expect(addJob).toHaveBeenCalledTimes(1);
    }
  });

  it("TO-8 일반 실패는 지금 문장 그대로이고 시간 초과 문장은 없다", async () => {
    const { out, userText } = await register("ko", { ok: false, reason: "provider down" });
    expect(countOf(out, MODEL.checkFailed)).toBe(1);
    expect(out).not.toContain(MODEL.checkTimedOut);
    expect(countOf(userText, CATALOGS.ko.cronTool.checkFailed)).toBe(1);
    expect(userText).not.toContain(CATALOGS.ko.cronTool.checkTimedOut);
  });

  it("TO-9 세 카탈로그 모두 시간 초과 문장을 갖고, 모델 문장은 영어 표시 문장과 같다", () => {
    const ko = CATALOGS.ko.cronTool.checkTimedOut;
    const en = CATALOGS.en.cronTool.checkTimedOut;
    expect(MODEL.checkTimedOut).toBe(en);
    expect(ko).toMatch(HANGUL);
    expect(en).not.toMatch(HANGUL);
    expect(ko).not.toBe(CATALOGS.ko.cronTool.checkFailed);
    expect(en).not.toBe(CATALOGS.en.cronTool.checkFailed);
    expect(MODEL.checkTimedOut).not.toBe(MODEL.checkFailed);
  });

  it("TO-10 바인딩이 각 카탈로그의 문장을 그대로 건넨다", () => {
    expect(bindCronToolWords(MODEL).checkTimedOut).toBe(MODEL.checkTimedOut);
    expect(cronToolText("ko").checkTimedOut).toBe(CATALOGS.ko.cronTool.checkTimedOut);
    expect(cronToolText("en").checkTimedOut).toBe(CATALOGS.en.cronTool.checkTimedOut);
  });

  it("TO-11 시간 초과 문장에 숫자를 적지 않는다 — 제한 시간은 상수 한 곳에만 있다", () => {
    for (const text of [MODEL.checkTimedOut, CATALOGS.ko.cronTool.checkTimedOut, CATALOGS.en.cronTool.checkTimedOut]) {
      expect(text).not.toMatch(/\d/);
    }
  });
});
