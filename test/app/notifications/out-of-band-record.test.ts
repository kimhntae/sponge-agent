/**
 * 대화에 놓인 바깥 메시지의 기록 문구 (T-232, run 20261028_t232-out-of-band-transcript §5 OOB-1~6) — 머리가 종류를
 * 밝히고, 보관함 항목은 지금이 아니라 원래 시각을 적는다. 문구는 model-copy 에서 읽은 값과 맞춘다.
 */
import { describe, expect, it } from "vitest";
import {
  inboxRecordText,
  OUT_OF_BAND_RECORD_RUN_ID_PREFIX,
  outOfBandRecordRunId,
  outOfBandRecordText,
} from "../../../src/app/notifications/out-of-band-record.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import { formatModelMoment } from "../../../src/core/time/local-clock.js";

const COPY = MODEL_COPY.messages.outOfBandRecord;
const ZONE = "Asia/Seoul";
const T0 = Date.UTC(2026, 9, 27, 1, 5);
const T1 = Date.UTC(2026, 9, 28, 9, 40);

describe("out-of-band 기록 문구 (T-232)", () => {
  it("OOB-1 보안 경고는 보안 경고 머리와 본문을 그대로 담는다", () => {
    const line = outOfBandRecordText("securityAlert", "X 경고 본문");
    expect(line.startsWith(COPY.securityAlert)).toBe(true);
    expect(line).toContain("X 경고 본문");
  });

  it("OOB-2 알림은 알림 머리를 쓰고 보안 경고 머리는 쓰지 않는다", () => {
    const line = outOfBandRecordText("notice", "Y");
    expect(line).toContain(COPY.notice);
    expect(line).not.toContain(COPY.securityAlert);
    expect(line).toContain("Y");
  });

  it("OOB-3 보관함 항목은 원래 시각(ts)을 적고 지금 시각은 적지 않는다", () => {
    const line = inboxRecordText({ kind: "securityAlert", text: "경고", ts: T0 }, ZONE);
    expect(line).toContain(formatModelMoment(T0, ZONE));
    expect(line).not.toContain(formatModelMoment(T1, ZONE));
    expect(line).toContain(COPY.inboxKinds.securityAlert);
    expect(line).toContain("경고");
  });

  it("OOB-4 / T-235 N9 보관함의 세 종류는 머리 라벨이 서로 다르다 — 예약 결과 라벨은 알림을 겸하지 않는다", () => {
    const kinds = ["cronResult", "securityAlert", "notice"] as const;
    const lines = kinds.map((kind) => inboxRecordText({ kind, text: "본문", ts: T0 }, ZONE));
    kinds.forEach((kind, i) => expect(lines[i]).toContain(COPY.inboxKinds[kind]));
    expect(new Set(kinds.map((kind) => COPY.inboxKinds[kind])).size).toBe(3);
    expect(COPY.inboxKinds.notice).toBe("notice from sponge");
    expect(COPY.inboxKinds.cronResult).toBe("scheduled run result");
    expect(COPY.inboxKinds.cronResult).not.toContain("or notice");
  });

  it("OOB-5 같은 입력이면 같은 문자열이다", () => {
    expect(outOfBandRecordText("notice", "Y")).toBe(outOfBandRecordText("notice", "Y"));
    const item = { kind: "cronResult", text: "결과", ts: T0 } as const;
    expect(inboxRecordText(item, ZONE)).toBe(inboxRecordText(item, ZONE));
  });

  it("OOB-6 기록 runId 는 oob-record- 로 시작하고 cron-result- 가 아니며 매번 다르다", () => {
    const a = outOfBandRecordRunId();
    const b = outOfBandRecordRunId();
    expect(OUT_OF_BAND_RECORD_RUN_ID_PREFIX).toBe("oob-record-");
    expect(a.startsWith("oob-record-")).toBe(true);
    expect(a.startsWith("cron-result-")).toBe(false);
    expect(a).not.toBe(b);
  });
});
