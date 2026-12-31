/**
 * 보존 규칙 — 지울 목록 계산(순수). run 20261025_state-retention §5 S·Q·B·K.
 */
import { parseTurnPictureId, turnPictureId } from "../../../src/core/sessions/turn-picture-id.js";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { MANAGED_FILE_NAMES } from "../../../src/core/projects/file-contracts.js";
import {
  planDateFolderRemovals,
  DAY_MS,
  isRetentionTarget,
  planQuarantineRemovals,
  planSkeletonPointRemovals,
  planSnapshotRemovals,
  RETENTION_RULES,
  RECEIVED_FILE_MAX_AGE_DAYS,
  TURN_PICTURE_MAX_AGE_DAYS,
  retentionCutoffMs,
  snapshotSource,
  type RetentionRule,
} from "../../../src/core/system-jobs/retention.js";

const NOW = Date.parse("2026-10-25T12:00:00.000Z");
const SNAP = { maxAgeDays: 30, keepNewestPerSource: 20 };
const QUAR = { maxAgeDays: 30 };
const BASES = ["cron.json", "sessions.json", "system-jobs.json"];

function snaps(count: number, file: string, ageMs: (i: number) => number) {
  return Array.from({ length: count }, (_, i) => ({ name: `pre-write-${1000 + i}-${file}`, mtimeMs: NOW - ageMs(i) }));
}

describe("규칙 데이터", () => {
  it("SKP-28 첫 규칙 — 스냅샷 20개·30일, 격리 30일, 이력 90일, transcript 없음 · 복구 지점은 나이 없음", () => {
    expect(RETENTION_RULES).toEqual([
      { id: "snapshots", target: "snapshots", maxAgeDays: 30, keepNewestPerSource: 20 },
      { id: "quarantine", target: "quarantine", maxAgeDays: 30 },
      { id: "run-history", target: "run-history", maxAgeDays: 90 },
      // T-1749: judged by whether the session is live, so it carries no age.
      { id: "skeleton-points", target: "skeleton-points" },
      // T-1868: the browser step log's day folders, 7 days.
      { id: "browser-steps", target: "browser-steps", maxAgeDays: 7 },
      // T-2231: the pictures the user attached to a turn, 7 days.
      { id: "turn-pictures", target: "turn-pictures", maxAgeDays: 7 },
      // T-2398: the files the user sent, 7 days.
      { id: "received-files", target: "received-files", maxAgeDays: 7 },
    ]);
    expect(RETENTION_RULES.filter((rule) => !("maxAgeDays" in rule)).map((rule) => rule.id)).toEqual(["skeleton-points"]);
  });
});

describe("스냅샷 계획", () => {
  it("S1 한 원본 25개, 모두 1일 이내 → 가장 오래된 5개만", () => {
    const entries = snaps(25, "memory.md", (i) => (i + 1) * 60_000);
    const plan = planSnapshotRemovals(entries, SNAP, NOW);
    expect(plan.remove).toEqual(entries.slice(20).map((e) => e.name).sort());
    expect(plan.unknown).toBe(0);
  });

  it("S2 한 원본 3개 중 1개만 31일 → 그 1개 (OR 조건)", () => {
    const entries = snaps(3, "todo.md", (i) => (i === 2 ? 31 * DAY_MS : DAY_MS));
    expect(planSnapshotRemovals(entries, SNAP, NOW).remove).toEqual([entries[2]!.name]);
  });

  it("S3 원본별 독립 — A 25개 + B 5개 → A 의 5개만", () => {
    const a = snaps(25, "memory.md", (i) => (i + 1) * 1000);
    const b = snaps(5, "PROJECT.md", (i) => (i + 1) * 1000);
    const plan = planSnapshotRemovals([...a, ...b], SNAP, NOW);
    expect(plan.remove).toHaveLength(5);
    expect(plan.remove.every((name) => name.endsWith("-memory.md"))).toBe(true);
  });

  it("S4 라벨 속 `-`·숫자는 원본 판정을 흐리지 않는다", () => {
    expect(snapshotSource("pre-migrate-v2-manual-PROJECT.md")).toBe("PROJECT.md");
    expect(snapshotSource("pre-recover-20261002-232659-memory.md")).toBe("memory.md");
    expect(snapshotSource("distill-1792848641495-memory.md")).toBe("memory.md");
    expect(snapshotSource("structure-review-1-STRUCTURE.md")).toBe("STRUCTURE.md");
    const old = { name: "pre-recover-20261002-232659-memory.md", mtimeMs: NOW - 40 * DAY_MS };
    expect(planSnapshotRemovals([old], SNAP, NOW).remove).toEqual([old.name]);
  });

  it("S5 관리 파일로 끝나지 않는 이름은 오래돼도 지우지 않고 개수만", () => {
    const plan = planSnapshotRemovals(
      [
        { name: "random.txt", mtimeMs: NOW - 400 * DAY_MS },
        { name: "memory.md", mtimeMs: NOW - 400 * DAY_MS },
      ],
      SNAP,
      NOW,
    );
    expect(plan).toEqual({ remove: [], unknown: 2 });
  });

  it("S6 원본의 마지막 1개라도 31일이면 지운다", () => {
    const only = { name: "pre-write-1-STRUCTURE.md", mtimeMs: NOW - 31 * DAY_MS };
    expect(planSnapshotRemovals([only], SNAP, NOW).remove).toEqual([only.name]);
  });

  it("S8 관리 파일 이름끼리 접미사 관계면 가장 긴 것 — 지금 목록에 그런 쌍이 없음도 확인", () => {
    const pairs = MANAGED_FILE_NAMES.flatMap((a) => MANAGED_FILE_NAMES.filter((b) => a !== b && a.endsWith(`-${b}`)).map((b) => [a, b]));
    expect(pairs).toEqual([]);
    for (const file of MANAGED_FILE_NAMES) expect(snapshotSource(`pre-write-1-${file}`)).toBe(file);
  });

  it("S7 mtime 이 같아 20번째 경계에 걸려도 결과가 결정적", () => {
    const entries = snaps(22, "memory.md", () => 1000);
    const first = planSnapshotRemovals(entries, SNAP, NOW).remove;
    const second = planSnapshotRemovals([...entries].reverse(), SNAP, NOW).remove;
    expect(first).toHaveLength(2);
    expect(second).toEqual(first);
  });
});

describe("격리 파일 계획", () => {
  it("Q1·Q2 30일 넘으면 목록, 29일이면 없음", () => {
    const old = `cron.json.corrupt-${NOW - 31 * DAY_MS}`;
    const young = `cron.json.corrupt-${NOW - 29 * DAY_MS}`;
    expect(planQuarantineRemovals([old, young], BASES, QUAR, NOW)).toEqual([old]);
  });

  it("Q3 세 종류 모두", () => {
    const stamp = NOW - 60 * DAY_MS;
    const names = [`cron.json.corrupt-${stamp}`, `sessions.json.corrupt-${stamp}`, `system-jobs.json.corrupt-${stamp}`];
    expect(planQuarantineRemovals(names, BASES, QUAR, NOW)).toEqual([...names].sort());
  });

  it("Q4 숫자 아닌 꼬리·빈 꼬리·미래 시각은 남는다", () => {
    const names = ["cron.json.corrupt-abc", "cron.json.corrupt-", `cron.json.corrupt-${NOW + DAY_MS}`];
    expect(planQuarantineRemovals(names, BASES, QUAR, NOW)).toEqual([]);
  });

  it("Q5 나이는 이름의 ms 로 잰다 — 다른 정보는 받지도 않는다", () => {
    // 이름이 최근이면 mtime 이 어떻든 남는다 — 이 함수는 이름만 받는다.
    expect(planQuarantineRemovals([`cron.json.corrupt-${NOW - DAY_MS}`], BASES, QUAR, NOW)).toEqual([]);
  });

  it("Q6 기준 파일이 아닌 격리본은 남는다", () => {
    expect(planQuarantineRemovals([`other.json.corrupt-${NOW - 90 * DAY_MS}`], BASES, QUAR, NOW)).toEqual([]);
  });
});

describe("기한 경계", () => {
  it("B1 정확히 기한인 것은 남고 1ms 더 된 것은 목록", () => {
    const at = { name: "pre-write-1-memory.md", mtimeMs: NOW - 30 * DAY_MS };
    const over = { name: "pre-write-2-memory.md", mtimeMs: NOW - 30 * DAY_MS - 1 };
    expect(planSnapshotRemovals([at, over], SNAP, NOW).remove).toEqual([over.name]);
    const qAt = `cron.json.corrupt-${NOW - 30 * DAY_MS}`;
    const qOver = `cron.json.corrupt-${NOW - 30 * DAY_MS - 1}`;
    expect(planQuarantineRemovals([qAt, qOver], BASES, QUAR, NOW)).toEqual([qOver]);
  });

  it("B2 기한은 ms 차이 — 달력·시간대와 무관", () => {
    expect(retentionCutoffMs(NOW, 90)).toBe(NOW - 90 * 86_400_000);
    const midnight = Date.parse("2026-01-01T00:00:00.000Z");
    expect(retentionCutoffMs(midnight, 1)).toBe(midnight - 86_400_000);
  });
});

describe("isRetentionTarget", () => {
  const root = path.join(path.sep, "data");
  const layout = dataLayout(root);
  const state = layout.stateDir;

  it("K1 state/ 루트 파일·프로젝트 스냅샷은 대상", () => {
    expect(isRetentionTarget(layout, path.join(state, "system-jobs.json.corrupt-1"))).toBe(true);
    expect(isRetentionTarget(layout, path.join(layout.projectState("p").snapshotsDir, "x-memory.md"))).toBe(true);
    expect(isRetentionTarget(layout, `${layout.projectState("p").cronFile}.corrupt-1`)).toBe(true);
  });

  it("K2 state/ 밖(집·shared·config·logs)은 대상 아님", () => {
    expect(isRetentionTarget(layout, path.join(layout.projectHome("p"), "memory.md"))).toBe(false);
    expect(isRetentionTarget(layout, path.join(layout.sharedDir, "x"))).toBe(false);
    expect(isRetentionTarget(layout, layout.configFile)).toBe(false);
    expect(isRetentionTarget(layout, layout.gatewayLogFile)).toBe(false);
  });

  it("K3 `..` 로 올라가는 경로는 대상 아님", () => {
    expect(isRetentionTarget(layout, path.join(state, "projects", "p", "..", "..", "..", "projects", "p", "memory.md"))).toBe(false);
  });

  it("K4 접두사만 같은 형제 폴더(state-x)는 대상 아님", () => {
    expect(isRetentionTarget(layout, path.join(`${state}-x`, "a"))).toBe(false);
    expect(isRetentionTarget(layout, state)).toBe(false);
  });

  it("K5 transcript 폴더 아래는 대상 아님", () => {
    expect(isRetentionTarget(layout, path.join(layout.projectState("p").transcriptsDir, "s.jsonl"))).toBe(false);
  });

  it("K6 삭제한 프로젝트 보관본 아래는 대상 아님", () => {
    expect(isRetentionTarget(layout, path.join(layout.projectArchive("p", "1").stateDir, "snapshots", "x-memory.md"))).toBe(false);
  });
});

describe("복구 지점 계획 (T-1749)", () => {
  const isPoint = (name: string): boolean => name.startsWith("pt-");

  it("SKP-3 모양이 맞고 살아 있지 않은 이름만, 정렬해서 낸다 — 입력은 그대로", () => {
    const names = ["pt-z", "notes", "pt-live", "pt-a"];
    const before = [...names];
    expect(planSkeletonPointRemovals(names, isPoint, new Set(["pt-live"]))).toEqual(["pt-a", "pt-z"]);
    expect(names).toEqual(before);
  });

  it("SKP-4 살아 있는 이름이 없으면 모양이 맞는 것 전부, 이름이 없거나 모두 살아 있으면 없음", () => {
    expect(planSkeletonPointRemovals(["pt-b", "notes", "pt-a"], isPoint, new Set())).toEqual(["pt-a", "pt-b"]);
    expect(planSkeletonPointRemovals([], isPoint, new Set())).toEqual([]);
    expect(planSkeletonPointRemovals(["pt-a", "pt-b"], isPoint, new Set(["pt-a", "pt-b"]))).toEqual([]);
  });

  it("SKP-5 모르는 이름은 지우지 않는다", () => {
    expect(planSkeletonPointRemovals(["a", "b"], () => false, new Set())).toEqual([]);
  });

  it("SKP-31 나이 규칙은 기한 없이 쓸 수 없다(타입 검사)", () => {
    // @ts-expect-error an age rule must carry maxAgeDays
    const rule: RetentionRule = { id: "x", target: "snapshots" };
    expect(rule.id).toBe("x");
  });
});

describe("브라우저 단계 로그 날짜 폴더 (T-1868)", () => {
  const rule7 = { maxAgeDays: 7 };
  const at = (iso: string) => Date.parse(iso);

  it("RS1 규칙은 browser-steps 7일 하나", () => {
    expect(RETENTION_RULES.filter((rule) => rule.target === "browser-steps")).toEqual([
      { id: "browser-steps", target: "browser-steps", maxAgeDays: 7 },
    ]);
  });

  it("RS2 경계 — 그 날의 끝이 정확히 7일 전이면 남고 1ms 넘으면 간다", () => {
    expect(planDateFolderRemovals(["2026-12-04"], rule7, at("2026-12-12T00:00:00.000Z"))).toEqual([]);
    expect(planDateFolderRemovals(["2026-12-04"], rule7, at("2026-12-12T00:00:00.001Z"))).toEqual(["2026-12-04"]);
  });

  it("RS3 7일이 다 지난 날짜만", () => {
    const names = ["2026-12-03", "2026-12-04", "2026-12-05", "2026-12-11"];
    expect(planDateFolderRemovals(names, rule7, at("2026-12-12T12:00:00.000Z"))).toEqual(["2026-12-03", "2026-12-04"]);
  });

  it("RS4 날짜가 아닌 이름·없는 날짜·미래 날짜는 남는다", () => {
    const names = ["2026-13-01", "2026-02-30", "2026-12-4", "26-12-04", "2026-12-04.bak", "2026-12-04 ", "notes", "", "2031-01-01"];
    expect(planDateFolderRemovals(names, rule7, at("2030-01-01T00:00:00Z"))).toEqual([]);
  });

  it("RS5 기계 시간대와 무관", () => {
    const names = ["2026-12-03", "2026-12-04", "2026-12-05", "2026-12-11"];
    const before = process.env["TZ"];
    try {
      for (const tz of ["Asia/Seoul", "America/Los_Angeles"]) {
        process.env["TZ"] = tz;
        expect(planDateFolderRemovals(names, rule7, at("2026-12-12T12:00:00.000Z"))).toEqual(["2026-12-03", "2026-12-04"]);
      }
    } finally {
      if (before === undefined) delete process.env["TZ"];
      else process.env["TZ"] = before;
    }
  });

  it("RS6 규칙의 maxAgeDays 를 쓴다", () => {
    expect(planDateFolderRemovals(["2026-12-04", "2026-12-05"], { maxAgeDays: 1 }, at("2026-12-06T00:00:00.001Z"))).toEqual(["2026-12-04"]);
  });

  it("RS7 순수 — 같은 입력에 같은 결과, 입력을 바꾸지 않는다", () => {
    const names = Object.freeze(["2026-12-05", "2026-12-01", "x"]);
    const now = at("2026-12-20T00:00:00Z");
    expect(planDateFolderRemovals(names, rule7, now)).toEqual(["2026-12-01", "2026-12-05"]);
    expect(planDateFolderRemovals(names, rule7, now)).toEqual(["2026-12-01", "2026-12-05"]);
    expect(names).toEqual(["2026-12-05", "2026-12-01", "x"]);
  });
});

describe("사용자가 보낸 사진의 날짜 폴더 (T-2231)", () => {
  const [rule] = RETENTION_RULES.flatMap((one) => (one.target === "turn-pictures" ? [one] : []));

  it("RP1 규칙은 하나, 도구가 말하는 날수와 같은 7일", () => {
    expect(RETENTION_RULES.filter((one) => one.target === "turn-pictures")).toHaveLength(1);
    expect(rule!.maxAgeDays).toBe(7);
    expect(TURN_PICTURE_MAX_AGE_DAYS).toBe(7);
  });

  it("RP2·RP3 그 날의 끝에서 정확히 7일은 남고 1ms 넘으면 간다 · 날짜 아닌 이름과 미래는 남는다", () => {
    const names = ["2026-12-04", "2026-02-30", "keep-me", "2031-01-01"];
    expect(planDateFolderRemovals(names, rule!, Date.parse("2026-12-12T00:00:00.000Z"))).toEqual([]);
    expect(planDateFolderRemovals(names, rule!, Date.parse("2026-12-12T00:00:00.001Z"))).toEqual(["2026-12-04"]);
  });

  it("RP4 보관소가 만든 id 의 날짜 폴더를 규칙이 날짜로 읽는다", () => {
    const saved = new Date("2026-12-04T23:59:59.999Z");
    const { day } = parseTurnPictureId(turnPictureId(saved, "0a1b2c3d", "image/png"))!;
    expect(planDateFolderRemovals([day], rule!, saved.getTime() + 8 * DAY_MS)).toEqual([day]);
  });
});

describe("사용자가 보낸 파일의 날짜 폴더 (T-2398)", () => {
  const rules = RETENTION_RULES.flatMap((one) => (one.target === "received-files" ? [one] : []));

  it("T1 규칙은 하나, 안내가 말하는 날수와 같은 7일", () => {
    expect(rules).toHaveLength(1);
    expect(rules[0]!.maxAgeDays).toBe(RECEIVED_FILE_MAX_AGE_DAYS);
    expect(RECEIVED_FILE_MAX_AGE_DAYS).toBe(7);
  });

  it("T2 그 날의 끝에서 정확히 7일은 남고 1ms 넘으면 간다 · 날짜 아닌 이름과 미래는 남는다", () => {
    const names = ["2026-12-04", "2026-02-30", "keep-me", "2031-01-01"];
    expect(planDateFolderRemovals(names, rules[0]!, Date.parse("2026-12-12T00:00:00.000Z"))).toEqual([]);
    expect(planDateFolderRemovals(names, rules[0]!, Date.parse("2026-12-12T00:00:00.001Z"))).toEqual(["2026-12-04"]);
  });
});
