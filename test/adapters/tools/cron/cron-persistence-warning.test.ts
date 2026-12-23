/**
 * `cron_create` 의 "외부 글이 개인·지시 파일에 영속될 수 있다" 경고 한 줄 (T-087).
 *
 * 두 관측이 **둘 다** 참일 때만 줄이 붙고, 모델 결과(영어)와 사용자 알림(표시 언어) 두 갈래가 같은 사실을 각자
 * 말로 전한다. 경고는 등록을 막지 않는다.
 */
import { describe, expect, it, vi } from "vitest";
import { createCronTools } from "../../../../src/adapters/tools/cron/index.js";
import { bindCronToolWords, cronToolText } from "../../../../src/adapters/tools/cron/cron-tool-text.js";
import { CATALOGS } from "../../../../src/contracts/copy/catalogs.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import type { CronDryRunReport } from "../../../../src/contracts/cron/dry-run.js";
import type { CronRegistrar } from "../../../../src/contracts/cron/registrar.js";
import { okDryRunReport, noRobots } from "../../../helpers/passing-dry-run.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";

const createCronToolRegistry = (deps: Parameters<typeof createCronTools>[0]) =>
  new CompositeToolRegistry(createCronTools(deps));

const SIGNAL = new AbortController().signal;
const FIXED_NOW = new Date("2026-09-06T12:00:00Z");
const HANGUL = /[가-힣]/;

const MODEL_PERSISTENCE = MODEL_COPY.results.cronPrecheck.persistence;
const KO_PERSISTENCE = CATALOGS.ko.cronTool.persistence;
const EN_PERSISTENCE = CATALOGS.en.cronTool.persistence;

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

describe("cron_create — 영속 경로 경고 (T-087)", () => {
  it("C21 둘 다 참이면 모델 결과와 사용자 알림에 각 언어의 문장이 정확히 한 번씩 실린다", async () => {
    const report = okDryRunReport({ readsExternalContent: true, writesPersistentLayers: true });
    const ko = await register("ko", report);
    const en = await register("en", report);

    expect(countOf(ko.out, MODEL_PERSISTENCE)).toBe(1);
    expect(countOf(en.out, MODEL_PERSISTENCE)).toBe(1);
    expect(ko.out).not.toContain(KO_PERSISTENCE); // 모델 결과는 언어 설정을 타지 않는다
    expect(ko.out).not.toMatch(HANGUL);

    expect(countOf(ko.userText, KO_PERSISTENCE)).toBe(1);
    expect(ko.userText).not.toContain(EN_PERSISTENCE);
    expect(countOf(en.userText, EN_PERSISTENCE)).toBe(1);
    expect(en.userText).not.toMatch(HANGUL);
  });

  it("C22 읽기만 참이면 줄이 없다", async () => {
    const { out, userText } = await register("ko", okDryRunReport({ readsExternalContent: true }));
    expect(out).not.toContain(MODEL_PERSISTENCE);
    expect(userText).toBe("");
  });

  it("C23 쓰기만 참이면 줄이 없고 기존 막힘 줄은 그대로다", async () => {
    const { out } = await register(
      "ko",
      okDryRunReport({ writesPersistentLayers: true, blockedTools: [{ tool: "write_file", reasons: ["policy"] }] }),
    );
    expect(out).not.toContain(MODEL_PERSISTENCE);
    expect(out).toContain("write_file");
  });

  it("C24 둘 다 거짓이면 기존과 같은 출력이다 (경고 없음)", async () => {
    const { out, userText } = await register("ko", okDryRunReport());
    // T-1178: 예약 셸 네트워크 고정 안내를 거둬 등록 줄 하나뿐이다 — 경고 줄은 없다.
    expect(out.split("\n")).toEqual([expect.stringMatching(/^✅ Scheduled/)]);
    expect(userText).toBe("");
  });

  it("C25 막힌 도구·쓸 수 없는 도구와 함께면 세 줄이 각 한 번씩 순서대로 나온다", async () => {
    const { out } = await register(
      "en",
      okDryRunReport({
        blockedTools: [{ tool: "bash", reasons: ["policy"] }],
        unavailableTools: ["skill_run"],
        readsExternalContent: true,
        writesPersistentLayers: true,
      }),
    );
    const model = bindCronToolWords(MODEL_COPY.results.cronPrecheck);
    const blocked = model.blocked("bash — policy");
    const unavailable = model.unavailable("skill_run");
    for (const line of [blocked, unavailable, MODEL_PERSISTENCE]) expect(countOf(out, line)).toBe(1);
    expect(out.indexOf(blocked)).toBeLessThan(out.indexOf(unavailable));
    expect(out.indexOf(unavailable)).toBeLessThan(out.indexOf(MODEL_PERSISTENCE));
  });

  it("C26 점검 실패에는 영속 경고가 붙지 않고 기존 문장이 그대로다", async () => {
    const { out } = await register("en", { ok: false, reason: "provider down" });
    expect(out).toContain(MODEL_COPY.results.cronPrecheck.checkFailed);
    expect(out).not.toContain(MODEL_PERSISTENCE);
  });

  it("C27 경고는 등록을 막지 않는다 — 둘 다 참이어도 작업이 저장되고 결과는 성공이다", async () => {
    const { out, addJob } = await register("ko", okDryRunReport({ readsExternalContent: true, writesPersistentLayers: true }));
    expect(addJob).toHaveBeenCalledTimes(1);
    expect(out.startsWith("✅ Scheduled")).toBe(true);
  });
});

describe("cron 사전 점검 문구 — persistence (C17~C19)", () => {
  it("C17 모델·ko·en 세 카탈로그가 같은 키 집합이고 persistence 는 비어 있지 않다", () => {
    const model = Object.keys(MODEL_COPY.results.cronPrecheck).sort();
    expect(Object.keys(CATALOGS.ko.cronTool).sort()).toEqual(model);
    expect(Object.keys(CATALOGS.en.cronTool).sort()).toEqual(model);
    expect(model).toContain("persistence");
    for (const text of [MODEL_PERSISTENCE, KO_PERSISTENCE, EN_PERSISTENCE]) expect(text.trim().length).toBeGreaterThan(20);
    expect(MODEL_PERSISTENCE).not.toMatch(HANGUL);
    expect(EN_PERSISTENCE).not.toMatch(HANGUL);
    expect(KO_PERSISTENCE).toMatch(HANGUL);
  });

  it("C18 바인딩된 단어 묶음의 persistence 는 각 카탈로그 값 그대로다", () => {
    expect(bindCronToolWords(MODEL_COPY.results.cronPrecheck).persistence).toBe(MODEL_PERSISTENCE);
    expect(cronToolText("ko").persistence).toBe(KO_PERSISTENCE);
    expect(cronToolText("en").persistence).toBe(EN_PERSISTENCE);
  });

  it("C19 문장이 위험 경로와 보장 범위 한계를 함께 말한다", () => {
    for (const text of [MODEL_PERSISTENCE, EN_PERSISTENCE]) {
      expect(text).toContain("registration");
      expect(text).toMatch(/not covered|does not guarantee/);
    }
    expect(KO_PERSISTENCE).toContain("등록");
    expect(KO_PERSISTENCE).toContain("보장하지 않");
  });
});
