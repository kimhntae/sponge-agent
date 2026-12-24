/**
 * `cron_create` 사전 점검 경고의 도구별 사유 — 경고 줄이 `bash — 스킬·지시 파일 쓰기` 꼴로 도구마다 사유를 단다.
 * 사용자 알림은 표시 언어로, 모델 결과는 언어 설정과 무관하게 영어로.
 * run 20261025_cron-check-bash-gate §5 CB-60·CB-61·CB-62 (D7).
 */
import { describe, expect, it, vi } from "vitest";
import { createCronTools } from "../../../../src/adapters/tools/cron/index.js";
import { cronToolText, renderBlockedTools } from "../../../../src/adapters/tools/cron/cron-tool-text.js";
import { CATALOGS } from "../../../../src/contracts/copy/catalogs.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { CRON_BLOCK_REASONS, type CronDryRunReport } from "../../../../src/contracts/cron/dry-run.js";
import type { CronRegistrar } from "../../../../src/contracts/cron/registrar.js";
import { okDryRunReport, noRobots } from "../../../helpers/passing-dry-run.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";

const createCronToolRegistry = (deps: Parameters<typeof createCronTools>[0]) =>
  new CompositeToolRegistry(createCronTools(deps));

const SIGNAL = new AbortController().signal;
const HANGUL = /[가-힣]/;

async function register(locale: "ko" | "en", report: CronDryRunReport) {
  const addJob = vi.fn<CronRegistrar["addJob"]>(() => ({ ok: true }));
  const registrar: CronRegistrar = { addJob, updateJob: () => ({ ok: false, reason: "not-found" }) as const, holdOneShot: () => () => {}, removeJob: () => ({ ok: true }) as const, listJobs: () => [] };
  const notice = vi.fn();
  const registry = createCronToolRegistry({
    locale,
    registrar,
    getSessionKey: () => "project:p1:cron:job-1",
    now: () => new Date("2026-09-06T12:00:00Z"),
    dryRun: { checkRobots: noRobots, inspect: async () => report },
    getNotice: () => notice,
  });
  const out = (await registry.executeTool("cron_create", { when: "0 9 * * *", prompt: "tidy" }, SIGNAL)) as string;
  const userText = String(notice.mock.calls.find(([kind]) => kind === "cron_dry_run")?.[1] ?? "");
  return { out, userText, addJob };
}

describe("cron_create — 도구별 막힘 사유 (CB-60~CB-62)", () => {
  it("CB-60 CLI(ko) 사용자 알림 — 경고 줄에 `bash — 스킬·지시 파일 쓰기`", async () => {
    const report = okDryRunReport({ blockedTools: [{ tool: "bash", reasons: ["instruction-write"] }] });
    const { userText, addJob } = await register("ko", report);
    expect(addJob).toHaveBeenCalledTimes(1); // 경고는 등록을 막지 않는다
    expect(userText).toContain(`bash — ${CATALOGS.ko.cronTool.blockReasons["instruction-write"]}`);
    expect(userText).toContain("bash — 스킬·지시 파일 쓰기");
    expect(userText).toContain(cronToolText("ko").blocked("bash — 스킬·지시 파일 쓰기"));
  });

  it("CB-61 모델 결과(en) — 도구 2개가 `bash — <en>, write_file — <en>` 꼴, 한글 없음, ko 설정에서도 같다", async () => {
    const report = okDryRunReport({
      blockedTools: [
        { tool: "bash", reasons: ["instruction-write"] },
        { tool: "write_file", reasons: ["personal", "policy"] },
      ],
    });
    const words = MODEL_COPY.results.cronPrecheck.blockReasons;
    const expected = `bash — ${words["instruction-write"]}, write_file — ${words.personal} · ${words.policy}`;
    for (const locale of ["ko", "en"] as const) {
      const { out } = await register(locale, report);
      expect(out).toContain(expected);
      expect(out).not.toMatch(HANGUL);
    }
  });

  it("T-1946 browser-site — 모델은 대화에서 연 것이 근거가 안 된다는 문장을, 사용자는 화면 문구를 읽는다", async () => {
    const report = okDryRunReport({ blockedTools: [{ tool: "browser_open", reasons: ["browser-site"] }] });
    const screen = {
      ko: "영구 승인되지 않았거나 열 수 없는 사이트",
      en: "a site not approved always, or one the browser never opens",
    };
    for (const locale of ["ko", "en"] as const) {
      const { out, userText, addJob } = await register(locale, report);
      expect(out).toContain(
        "browser_open — a site that stays blocked until the user approves it always (opening it in this conversation does not count), or one the browser never opens",
      );
      expect(out).not.toMatch(HANGUL);
      expect(userText).toContain(`browser_open — ${screen[locale]}`);
      expect(userText).not.toContain("opening it in this conversation");
      expect(addJob).toHaveBeenCalledTimes(1);
    }
  });

  it("T-2161 browser-logged-in — 모델과 사용자 모두 영구 승인으로 풀리지 않는 로그인한 창이라고 읽는다", async () => {
    const report = okDryRunReport({ blockedTools: [{ tool: "browser_open", reasons: ["browser-logged-in"] }] });
    const screen = {
      ko: "영구 승인해도 예약 실행에서 열리지 않는 로그인한 창",
      en: "the logged-in window, which a scheduled run never opens, even for a site the user approved always",
    };
    for (const locale of ["ko", "en"] as const) {
      const { out, userText, addJob } = await register(locale, report);
      expect(out).toContain(
        "browser_open — the logged-in window, which a scheduled run never opens, even for a site the user approved always — so this job cannot read a page that needs the user's login",
      );
      expect(out).not.toMatch(HANGUL);
      expect(out).not.toContain("until the user approves");
      expect(userText).toContain(`browser_open — ${screen[locale]}`);
      expect(userText).not.toContain("cannot read a page");
      expect(userText).not.toContain(CATALOGS[locale].cronTool.blockReasons["browser-site"]);
      expect(addJob).toHaveBeenCalledTimes(1);
    }
  });

  it("CB-61b renderBlockedTools — 사유는 받은 순서, 여러 사유는 ` · `, 도구는 `, `", () => {
    const en = cronToolText("en");
    expect(
      renderBlockedTools(en, [
        { tool: "a", reasons: ["outside-path"] },
        { tool: "b", reasons: ["personal", "scheduled-tool"] },
      ]),
    ).toBe(
      `a — ${en.blockReasons["outside-path"]}, b — ${en.blockReasons["personal"]} · ${en.blockReasons["scheduled-tool"]}`,
    );
  });

  it("CB-62 ko·en cron-tool.json blockReasons 와 model-copy results.cronPrecheck.blockReasons 는 CronBlockReason 7키 정확히 (T-1179 — skill-command 사유 삭제, T-1472 — browser-site 추가, T-2161 — browser-logged-in 추가)", () => {
    const want = [...CRON_BLOCK_REASONS].sort();
    expect(want).toHaveLength(7);
    expect(want).toContain("browser-logged-in");
    expect(want).not.toContain("skill-command");
    for (const [label, words] of [
      ["ko", CATALOGS.ko.cronTool.blockReasons],
      ["en", CATALOGS.en.cronTool.blockReasons],
      ["model", MODEL_COPY.results.cronPrecheck.blockReasons],
    ] as const) {
      expect(Object.keys(words).sort(), label).toEqual(want);
      for (const value of Object.values(words)) expect(typeof value === "string" && value.length > 0, label).toBe(true);
    }
    for (const value of Object.values(CATALOGS.en.cronTool.blockReasons)) expect(value).not.toMatch(HANGUL);
    for (const value of Object.values(MODEL_COPY.results.cronPrecheck.blockReasons)) expect(value).not.toMatch(HANGUL);
    for (const value of Object.values(CATALOGS.ko.cronTool.blockReasons)) expect(value).toMatch(HANGUL);
  });
});
