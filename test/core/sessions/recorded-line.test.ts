import { describe, expect, it } from "vitest";
import {
  CRON_RESULT_RUN_ID_PREFIX,
  isCronResultRunId,
  OUT_OF_BAND_RECORD_RUN_ID_PREFIX,
  recordedLineKind,
  SKILL_APPROVED_RUN_ID_PREFIX,
  SKILL_DISCARDED_RUN_ID_PREFIX,
  SKILL_REMOVED_RUN_ID_PREFIX,
  SKILL_RESTORED_RUN_ID_PREFIX,
} from "../../../src/core/sessions/recorded-line.js";
import { CRON_RESULT_RUN_ID_PREFIX as DELIVERY_PREFIX } from "../../../src/app/cron/run-delivery.js";
import { OUT_OF_BAND_RECORD_RUN_ID_PREFIX as OOB_WRITER_PREFIX } from "../../../src/app/notifications/out-of-band-record.js";
import {
  SKILL_APPROVED_RUN_ID_PREFIX as SKILL_APPROVED_WRITER,
  SKILL_DISCARDED_RUN_ID_PREFIX as SKILL_DISCARDED_WRITER,
  SKILL_REMOVED_RUN_ID_PREFIX as SKILL_REMOVED_WRITER,
  SKILL_RESTORED_RUN_ID_PREFIX as SKILL_RESTORED_WRITER,
} from "../../../src/app/skills/skill-draft-service.js";

describe("recorded-line — 예약 결과 기록 줄의 runId 접두 (T-1497)", () => {
  it("CR-P1 접두는 runId 맨 앞에서만 맞는다", () => {
    expect(isCronResultRunId("cron-result-a-1")).toBe(true);
    expect(isCronResultRunId("run-1")).toBe(false);
    expect(isCronResultRunId("compact-1")).toBe(false);
    expect(isCronResultRunId("")).toBe(false);
    expect(isCronResultRunId("xcron-result-a")).toBe(false);
    expect(isCronResultRunId(undefined)).toBe(false);
  });

  it("CR-P2 기록 줄을 쓰는 쪽(run-delivery)과 같은 접두다", () => {
    expect(CRON_RESULT_RUN_ID_PREFIX).toBe("cron-result-");
    expect(DELIVERY_PREFIX).toBe(CRON_RESULT_RUN_ID_PREFIX);
  });
});

describe("recorded-line — sponge 기록 줄 판정 (T-1665)", () => {
  const SPONGE_RECORD_RUN_IDS = [
    "oob-record-2a0a6e23-1111-4222-8333-444455556666",
    "skill-approved-daily-summary-1700000000000",
    "skill-removed-daily-summary-1700000000000",
    "skill-restored-daily-summary-1700000000000",
    "skill-discarded-daily-summary-1700000000000",
  ];
  const NOT_RECORDED = [
    undefined,
    "",
    "run-1",
    "compact-1",
    "gateway-inject-1",
    "skill-draft-x-1",
    "skill-x",
    "xoob-record-1",
    " oob-record-1",
    "oob-record",
  ];

  it("SR-P1 여섯 접두가 글자 그대로다", () => {
    expect(CRON_RESULT_RUN_ID_PREFIX).toBe("cron-result-");
    expect(OUT_OF_BAND_RECORD_RUN_ID_PREFIX).toBe("oob-record-");
    expect(SKILL_APPROVED_RUN_ID_PREFIX).toBe("skill-approved-");
    expect(SKILL_REMOVED_RUN_ID_PREFIX).toBe("skill-removed-");
    expect(SKILL_RESTORED_RUN_ID_PREFIX).toBe("skill-restored-");
    expect(SKILL_DISCARDED_RUN_ID_PREFIX).toBe("skill-discarded-");
  });

  it("SR-P2 줄을 쓰는 쪽(알림 기록·스킬 서비스)이 내보내는 접두가 core 값과 같다", () => {
    expect(OOB_WRITER_PREFIX).toBe(OUT_OF_BAND_RECORD_RUN_ID_PREFIX);
    expect(SKILL_APPROVED_WRITER).toBe(SKILL_APPROVED_RUN_ID_PREFIX);
    expect(SKILL_REMOVED_WRITER).toBe(SKILL_REMOVED_RUN_ID_PREFIX);
    expect(SKILL_RESTORED_WRITER).toBe(SKILL_RESTORED_RUN_ID_PREFIX);
    expect(SKILL_DISCARDED_WRITER).toBe(SKILL_DISCARDED_RUN_ID_PREFIX);
  });

  it("SR-K1 예약 결과는 scheduledResult, 알림·보관함·스킬 상태 줄은 spongeRecord", () => {
    expect(recordedLineKind("cron-result-cron:j1-1")).toBe("scheduledResult");
    for (const runId of SPONGE_RECORD_RUN_IDS) expect(recordedLineKind(runId)).toBe("spongeRecord");
  });

  it("SR-K2 접두가 runId 맨 앞에 글자 그대로 있지 않으면 기록 줄이 아니다", () => {
    for (const runId of NOT_RECORDED) expect(recordedLineKind(runId)).toBeUndefined();
  });

  it("SR-K3 isCronResultRunId 는 recordedLineKind 의 scheduledResult 와 같은 판정이다", () => {
    for (const runId of ["cron-result-cron:j1-1", ...SPONGE_RECORD_RUN_IDS, ...NOT_RECORDED]) {
      expect(isCronResultRunId(runId)).toBe(recordedLineKind(runId) === "scheduledResult");
    }
  });
});
