import { Type } from "@sinclair/typebox";
import { describe, expect, it } from "vitest";
import {
  isNewerParse,
  knownVersionOf,
  isOlderLine,
  LINE_VERSION_KEY,
  missingLineSteps,
  newerLineOf,
  newerFormatOf,
  persistedFormat,
  persistedFormatWith,
  upgradeLine,
  upgradePersisted,
  versionKeyOf,
  type NewerParse,
  type PersistedFormat,
  type PersistedRead,
} from "../../src/contracts/persisted-format.js";
import type { ParseResult } from "../../src/contracts/parse.js";
import { cronLastRunFileFormat } from "../../src/contracts/cron/last-run.js";
import { persistedCronJobsFormat } from "../../src/contracts/cron/persisted.js";
import { watchCursorFileFormat } from "../../src/contracts/cron/watch-cursor.js";
import { siteExperienceFileFormat } from "../../src/contracts/browser/site-experience.js";
import { rollbackCandidateFileFormat } from "../../src/contracts/projects/rollback-candidate.js";
import {
  structureAppliedRecordFormat,
  structureProposalFormat,
  structureReviewStateFormat,
} from "../../src/contracts/projects/structure-review.js";
import { systemJobStateFileFormat } from "../../src/contracts/system-jobs/job.js";
import { ProjectManifestSchema } from "../../src/contracts/projects/manifest.js";
import { ApprovalManifestSchema, newerApprovalManifestFormat } from "../../src/contracts/skills/approval.js";

const Item = Type.Object({ a: Type.String() }, { additionalProperties: false });
const V1 = Type.Object({ version: Type.Literal(1), items: Type.Array(Item) }, { additionalProperties: false });
const V12 = Type.Object(
  { version: Type.Union([Type.Literal(1), Type.Literal(2)]), items: Type.Array(Item) },
  { additionalProperties: false },
);
const NoVersion = Type.Object({ items: Type.Array(Item) }, { additionalProperties: false });

describe("newerFormatOf — 더 새 모양 판정 (T-1542)", () => {
  it("T-1542 판 상한은 스키마의 version 리터럴에서 읽는다 — Literal·Union·없음", () => {
    expect(knownVersionOf(V1)).toBe(1);
    expect(knownVersionOf(V12)).toBe(2);
    expect(knownVersionOf(NoVersion)).toBeUndefined();
  });

  it("T-1542 아는 판보다 높으면 version newer", () => {
    expect(newerFormatOf(V1, { version: 2, items: [] })).toEqual({ kind: "version", found: 2, known: 1 });
    expect(newerFormatOf(V12, { version: 3, items: [] })).toEqual({ kind: "version", found: 3, known: 2 });
    expect(newerFormatOf(V12, { version: 2, items: [] })).toBeUndefined();
  });

  it("T-1542 높은 판 + 모르는 칸도 판으로 판정한다", () => {
    expect(newerFormatOf(V1, { version: 5, items: [], extra: 1 })?.kind).toBe("version");
  });

  it("T-1542 낮거나 이상한 판은 newer 가 아니다(깨짐)", () => {
    for (const version of [0, -1, "2", null, 1.5]) {
      expect(newerFormatOf(V1, { version, items: [] })).toBeUndefined();
    }
  });

  it("T-1542 모르는 칸뿐이면 fields newer — 최상위·항목 안 경로와 함께", () => {
    expect(newerFormatOf(V1, { version: 1, items: [], futureField: 1 })).toEqual({ kind: "fields", paths: ["/futureField"] });
    expect(newerFormatOf(V1, { version: 1, items: [{ a: "x", b: 1 }] })).toEqual({ kind: "fields", paths: ["/items/0/b"] });
  });

  it("T-1542 모르는 칸 + 진짜 불일치는 깨짐", () => {
    expect(newerFormatOf(V1, { version: 1, items: [{ b: 1 }] })).toBeUndefined();
    expect(newerFormatOf(V1, { version: 1, items: "x", futureField: 1 })).toBeUndefined();
  });

  it("T-1542 판 없는 스키마의 최상위 version 은 모르는 칸이다", () => {
    expect(newerFormatOf(NoVersion, { items: [], version: 9 })).toEqual({ kind: "fields", paths: ["/version"] });
  });

  it("T-1542 맞는 값은 newer 가 아니다", () => {
    expect(newerFormatOf(V1, { version: 1, items: [{ a: "x" }] })).toBeUndefined();
  });
});

describe("persistedFormat — 아는 부분 (T-1542)", () => {
  const format = persistedFormat(V1);

  it("T-1542 최상위 모르는 칸만 있으면 그 칸을 뺀 값이 known", () => {
    const read = format.parse({ version: 1, items: [{ a: "x" }], futureField: { deep: true } });
    expect(isNewerParse(read)).toBe(true);
    expect(isNewerParse(read) && read.known).toEqual({ version: 1, items: [{ a: "x" }] });
  });

  it("T-1542 항목 안 모르는 칸이면 known 없음 — 항목을 제한할 수 있는 칸을 빼고 읽지 않는다", () => {
    const read = format.parse({ version: 1, items: [{ a: "x", expiresAt: 1 }] });
    expect(isNewerParse(read)).toBe(true);
    expect(isNewerParse(read) && read.known).toBeUndefined();
  });

  it("T-1542 높은 판이면 known 없음", () => {
    const read = format.parse({ version: 2, items: [] });
    expect(isNewerParse(read) && read.newer.kind).toBe("version");
    expect(isNewerParse(read) && read.known).toBeUndefined();
  });

  it("T-1542 깨진 값·맞는 값은 지금과 같다", () => {
    expect(isNewerParse(format.parse("x"))).toBe(false);
    expect(format.parse("x").ok).toBe(false);
    expect(format.parse({ version: 1, items: [] })).toEqual({ ok: true, value: { version: 1, items: [] } });
  });
});

describe("판 표지 파일의 형식 객체 전수 — 최고 판 + 1 은 newer (T-1542)", () => {
  const cases: Array<[string, PersistedFormat<unknown>, Record<string, unknown>]> = [
    ["cron.json", persistedCronJobsFormat, { version: 3, jobs: [] }],
    ["cron-last-run.json", cronLastRunFileFormat, { version: 2, runs: {} }],
    ["cron-watch.json", watchCursorFileFormat, { version: 2, cursors: {} }],
    ["rollback-candidates.json", rollbackCandidateFileFormat, { version: 2, items: [] }],
    ["structure-review/state.json", structureReviewStateFormat, { version: 2 }],
    ["structure-review/proposal.json", structureProposalFormat, { version: 2, ops: [] }],
    ["structure-review/last-applied.json", structureAppliedRecordFormat, { version: 2, ops: [] }],
    ["browser-sites.json", siteExperienceFileFormat, { version: 2, sites: [] }],
    ["system-jobs.json", systemJobStateFileFormat, { version: 2, jobs: {} }],
  ];
  it.each(cases)("T-1542 %s", (_name, format, raw) => {
    const read = format.parse(raw);
    expect(isNewerParse(read) && read.newer.kind).toBe("version");
  });
});

describe("판 칸 이름 — version 또는 예약 키 $version (T-1657)", () => {
  it("T-1657 RV-1 version 칸이 있는 스키마는 그 칸이 판이고 상한은 그대로다", () => {
    expect(versionKeyOf(V1)).toBe("version");
    expect(versionKeyOf(V12)).toBe("version");
    expect(versionKeyOf(ProjectManifestSchema)).toBe("version");
    expect(knownVersionOf(ProjectManifestSchema)).toBe(1);
  });

  it("T-1657 RV-2 version 스키마는 최상위 $version 을 판이 아니라 모르는 칸으로 본다", () => {
    expect(newerFormatOf(V1, { version: 1, items: [], $version: 9 })).toEqual({ kind: "fields", paths: ["/$version"] });
    expect(newerFormatOf(V1, { version: 2, items: [], $version: 1 })).toEqual({ kind: "version", found: 2, known: 1 });
  });

  it("T-1657 RV-3 판 칸이 없는 스키마는 $version·version 어느 쪽도 판으로 읽지 않는다", () => {
    expect(versionKeyOf(NoVersion)).toBeUndefined();
    expect(newerFormatOf(NoVersion, { items: [], $version: 2 })).toEqual({ kind: "fields", paths: ["/$version"] });
    expect(newerFormatOf(NoVersion, { items: [], version: 2 })).toEqual({ kind: "fields", paths: ["/version"] });
  });

  it("T-1657 RV-4 승인 기록 스키마의 판 칸은 $version, 아는 판은 1", () => {
    expect(versionKeyOf(ApprovalManifestSchema)).toBe("$version");
    expect(knownVersionOf(ApprovalManifestSchema)).toBe(1);
  });

  it("T-1657 RV-18 승인 기록도 최고 판 + 1 은 판 newer 다", () => {
    expect(newerApprovalManifestFormat({ $version: 2 })).toEqual({ kind: "version", found: 2, known: 1 });
  });
});

describe("newerLineOf — 줄 판 (T-1737)", () => {
  it("T-1737 L1 v 없는 줄은 1판 — 더 새 아님", () => {
    expect(newerLineOf({ a: 1 }, 1)).toBeUndefined();
  });

  it("T-1737 L2 v:1 은 아는 판", () => {
    expect(newerLineOf({ v: 1 }, 1)).toBeUndefined();
  });

  it("T-1737 L3 v 가 아는 판보다 높으면 더 새 줄", () => {
    expect(newerLineOf({ v: 2 }, 1)).toEqual({ found: 2, known: 1 });
  });

  it("T-1737 L4 아는 판이 2 면 v:2 는 더 새 아님", () => {
    expect(newerLineOf({ v: 2 }, 2)).toBeUndefined();
  });

  it.each([["2"], [1.5], [null], [0]])("T-1737 L5 v 가 %j 이면 더 새 아님 — 줄 파서가 판정한다", (v) => {
    expect(newerLineOf({ v }, 1)).toBeUndefined();
  });

  it.each([[[]], ["x"], [3], [null]])("T-1737 L6 객체가 아닌 값(%j)도 던지지 않고 더 새 아님", (value) => {
    expect(newerLineOf(value, 1)).toBeUndefined();
  });

  it("T-1737 L7 줄 판 칸 이름은 v", () => {
    expect(LINE_VERSION_KEY).toBe("v");
  });
});

describe("upgradeLine — 낮은 판 줄을 올린다 (T-1755)", () => {
  function tracing(...versions: number[]) {
    const calls: number[] = [];
    const steps = Object.fromEntries(
      versions.map((version) => [
        version,
        (raw: unknown) => {
          calls.push(version);
          return raw;
        },
      ]),
    );
    return { calls, steps };
  }

  it.each([
    [{ a: 1 }, [1, 2]],
    [{ v: 1 }, [1, 2]],
    [{ v: 2 }, [2]],
  ])("T-1755 LU1 %j 는 제 판부터 단계를 차례로 탄다", (value, expected) => {
    const { calls, steps } = tracing(1, 2);
    expect(upgradeLine(value, 3, steps).ok).toBe(true);
    expect(calls).toEqual(expected);
  });

  it.each([[{ v: 2 }], [{ v: 3 }]])("T-1755 LU2 낮은 판이 아닌 %j 는 값 그대로", (value) => {
    const { calls, steps } = tracing(1);
    const result = upgradeLine(value, 2, steps);
    expect(result.ok && result.value).toBe(value);
    expect(isOlderLine(value, 2)).toBe(false);
    expect(calls).toEqual([]);
  });

  it.each([[new Error("boom")], ["boom"]])("T-1755 LU3 단계가 %s 을 던져도 실패 결과다", (thrown) => {
    const step = () => {
      throw thrown;
    };
    expect(upgradeLine({}, 2, { 1: step }).ok).toBe(false);
  });

  it("T-1755 LU3 빠진 단계가 있으면 아무 단계도 부르지 않고 실패한다", () => {
    const { calls, steps } = tracing(2);
    expect(upgradeLine({}, 3, steps).ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it.each([[{ v: 0 }], [{ v: -1 }], [{ v: 1.5 }], [{ v: "1" }], [{ v: null }], [[]], ["x"], [3], [null]])(
    "T-1755 LU4 판을 알 수 없는 %j 는 값 그대로 — 단계를 부르지 않는다",
    (value) => {
      const { calls, steps } = tracing(1);
      const result = upgradeLine(value, 2, steps);
      expect(result.ok && result.value).toBe(value);
      expect(isOlderLine(value, 2)).toBe(false);
      expect(calls).toEqual([]);
    },
  );

  it("T-1755 LU5 단계가 v 를 고치지 않아도 단계마다 한 번씩만 부른다", () => {
    const { calls, steps } = tracing(1, 2);
    expect(upgradeLine({ v: 1 }, 3, steps)).toEqual({ ok: true, value: { v: 1 } });
    expect(calls).toEqual([1, 2]);
  });

  it("T-1755 LM1 missingLineSteps 는 1 ~ 판-1 중 빠진 번호를 돌려준다", () => {
    const same = (raw: unknown) => raw;
    expect(missingLineSteps(1, {})).toEqual([]);
    expect(missingLineSteps(3, {})).toEqual([1, 2]);
    expect(missingLineSteps(3, { 2: same })).toEqual([1]);
    expect(missingLineSteps(3, { 1: same, 2: same })).toEqual([]);
  });
});

describe("older — 아는 판보다 낮은 파일 (T-1732)", () => {
  const V2 = Type.Object({ version: Type.Literal(2), items: Type.Array(Item) }, { additionalProperties: false });
  const V23 = Type.Object(
    { version: Type.Union([Type.Literal(2), Type.Literal(3)]), items: Type.Array(Item) },
    { additionalProperties: false },
  );
  const OptV2 = Type.Object({ version: Type.Optional(Type.Literal(2)), items: Type.Array(Item) }, { additionalProperties: false });
  const OptV1 = Type.Object({ version: Type.Optional(Type.Literal(1)), items: Type.Array(Item) }, { additionalProperties: false });
  const Dollar2 = Type.Object({ $version: Type.Optional(Type.Literal(2)) });

  it("T-1732 OF-1 받는 판보다 낮으면 older", () => {
    expect(newerFormatOf(V2, { version: 1, items: [] })).toEqual({ kind: "older", found: 1, known: 2 });
  });

  it("T-1732 OF-2 현재 판은 older 가 아니다", () => {
    expect(newerFormatOf(V2, { version: 2, items: [] })).toBeUndefined();
  });

  it("T-1732 OF-3 0 이하·정수 아님·문자열 판은 older 가 아니다(깨짐)", () => {
    for (const version of [0, -1, 1.5, "1"]) {
      expect(newerFormatOf(V2, { version, items: [] })).toBeUndefined();
    }
  });

  it("T-1732 OF-4 표지가 필수인데 없으면 older 가 아니다(깨짐)", () => {
    expect(newerFormatOf(V2, { items: [] })).toBeUndefined();
  });

  it("T-1732 OF-5 표지가 Optional 이고 없으면 1 로 읽어 older", () => {
    expect(newerFormatOf(OptV2, { items: [{ a: "x", b: 1 }] })).toEqual({ kind: "older", found: 1, known: 2 });
  });

  it("T-1732 OF-6 표지 Optional·아는 판 1·표지 없음은 older 가 아니다", () => {
    expect(newerFormatOf(OptV1, { items: [] })).toBeUndefined();
    expect(newerFormatOf(OptV1, { items: [], extra: 1 })).toEqual({ kind: "fields", paths: ["/extra"] });
  });

  it("T-1732 OF-7 리터럴 합집합은 가장 낮은 받는 판 아래만 older", () => {
    expect(newerFormatOf(V23, { version: 2, items: [] })).toBeUndefined();
    expect(newerFormatOf(V23, { version: 1, items: [] })).toEqual({ kind: "older", found: 1, known: 3 });
    expect(newerFormatOf(V23, { version: 4, items: [] })).toEqual({ kind: "version", found: 4, known: 3 });
  });

  it("T-1732 OF-8 $version 표지도 같다", () => {
    expect(newerFormatOf(Dollar2, { $version: 1 })).toEqual({ kind: "older", found: 1, known: 2 });
  });

  it("T-1732 OF-9 older + 모르는 칸은 older 이고 아는 부분이 없다", () => {
    const raw = { version: 1, items: [], extra: 1 };
    expect(newerFormatOf(V2, raw)).toEqual({ kind: "older", found: 1, known: 2 });
    const read = persistedFormat(V2).parse(raw);
    expect(isNewerParse(read)).toBe(true);
    expect(isNewerParse(read) ? read.known : "not newer").toBeUndefined();
  });

  it("T-1732 OF-10 실제 cron.json 봉투 version 1 은 older", () => {
    const read = persistedCronJobsFormat.parse({ version: 1, jobs: [] });
    expect(isNewerParse(read) ? read.newer : undefined).toEqual({ kind: "older", found: 1, known: 2 });
  });
});

describe("upgradePersisted — 판마다 한 단계씩 옮긴다 (T-1732)", () => {
  const isObject = (raw: unknown): raw is Record<string, unknown> => typeof raw === "object" && raw !== null;
  const fitsVersion = (n: number) => (raw: unknown) => isObject(raw) && raw.version === n;
  const mark = (tag: string, to: number) => (raw: unknown) => {
    const value = isObject(raw) ? raw : {};
    const marks: unknown[] = Array.isArray(value.marks) ? value.marks : [];
    return { ...value, version: to, marks: [...marks, tag] };
  };

  it("T-1732 UP-1 한 단계", () => {
    expect(upgradePersisted({ version: 1 }, 1, 2, { steps: { 1: mark("a", 2) }, fits: fitsVersion(2) })).toEqual({
      ok: true,
      value: { version: 2, marks: ["a"] },
    });
  });

  it("T-1732 UP-2 단계를 순서대로 잇는다", () => {
    const result = upgradePersisted({ version: 1 }, 1, 3, { steps: { 1: mark("a", 2), 2: mark("b", 3) }, fits: fitsVersion(3) });
    expect(result).toEqual({ ok: true, value: { version: 3, marks: ["a", "b"] } });
  });

  it("T-1732 UP-3 빠진 단계는 실패하고 아무 단계도 부르지 않는다", () => {
    let calls = 0;
    const result = upgradePersisted({ version: 1 }, 1, 3, {
      steps: {
        2: (raw) => {
          calls += 1;
          return raw;
        },
      },
      fits: () => true,
    });
    expect(result.ok).toBe(false);
    expect(calls).toBe(0);
  });

  it("T-1732 UP-4 결과가 현재 판에 맞지 않으면 실패", () => {
    expect(upgradePersisted({ version: 1 }, 1, 2, { steps: { 1: (raw) => raw }, fits: fitsVersion(2) }).ok).toBe(false);
  });

  it("T-1732 UP-5 던지는 단계는 실패 Result — 던지지 않는다", () => {
    const result = upgradePersisted({ version: 1 }, 1, 2, {
      steps: {
        1: () => {
          throw new Error("boom");
        },
      },
      fits: () => true,
    });
    expect(result).toEqual({ ok: false, reason: expect.stringContaining("boom") });
  });

  it("T-1732 UP-6 입력은 바뀌지 않는다", () => {
    const raw = { version: 1, list: [1] };
    const mutate = (value: unknown) => {
      if (isObject(value) && Array.isArray(value.list)) value.list.push(2);
      return { ...(isObject(value) ? value : {}), version: 2 };
    };
    upgradePersisted(raw, 1, 2, { steps: { 1: mutate }, fits: fitsVersion(2) });
    upgradePersisted(raw, 1, 2, { steps: { 1: mutate }, fits: () => false });
    expect(raw).toEqual({ version: 1, list: [1] });
  });
});

describe("upgradePersisted 의 실패 이유 문장 (T-1755)", () => {
  const boom = () => {
    throw new Error("boom");
  };
  const same = (raw: unknown) => raw;

  it("T-1755 U8 이유 문장 네 개가 글자까지 같다", () => {
    const reasonOf = (known: number, steps: Record<number, (raw: unknown) => unknown>, fits: boolean) => {
      const result = upgradePersisted({ version: 1 }, 1, known, { steps, fits: () => fits });
      return result.ok ? undefined : result.reason;
    };
    expect(reasonOf(3, { 2: same }, true)).toBe("no upgrade step from version 1");
    expect(reasonOf(2, { 1: boom }, true)).toBe("upgrade step from version 1 failed: boom");
    expect(reasonOf(2, { 1: same }, false)).toBe("the upgraded file does not fit version 2");
    expect(reasonOf(3, { 1: same, 2: boom }, true)).toBe("upgrade step from version 2 failed: boom");
  });
});

describe("판을 모양보다 먼저 본다 — 표지 없이 태어난 파일 (T-1766)", () => {
  const items = Type.Array(Item);
  const closed = { additionalProperties: false };
  const V2 = Type.Object({ version: Type.Literal(2), items }, closed);
  const OptV1 = Type.Object({ version: Type.Optional(Type.Literal(1)), items }, closed);
  const OptV2 = Type.Object({ version: Type.Optional(Type.Literal(2)), items }, closed);
  const OptV12 = Type.Object(
    { version: Type.Optional(Type.Union([Type.Literal(1), Type.Literal(2)])), items },
    closed,
  );
  const Dollar2 = Type.Object({ $version: Type.Optional(Type.Literal(2)) });
  const older = { kind: "older", found: 1, known: 2 };
  const higher = { kind: "version", found: 3, known: 2 };
  const passes = (raw: unknown): ParseResult<unknown> => ({ ok: true, value: raw });
  /** 판이 다른 파일로 읽힌 결과. 아니면 실패한다. */
  const newerRead = (read: PersistedRead<unknown>): NewerParse<unknown> => {
    if (!isNewerParse(read)) throw new Error(`판이 다른 파일로 읽히지 않았다: ${JSON.stringify(read)}`);
    return read;
  };

  it.each([
    ["모양이 맞음", { items: [{ a: "x" }] }],
    ["은퇴한 칸이 있음", { items: [], retired: 1 }],
    ["칸의 타입이 다름", { items: "x" }],
  ])("T-1766 OF-11 받는 판이 2 일 때 표지 없는 값은 older 이고 아는 부분이 없다 — %s", (_label, raw) => {
    const read = newerRead(persistedFormat(OptV2).parse(raw));
    expect(read.newer).toEqual(older);
    expect(read.known).toBeUndefined();
  });

  it.each([
    ["표지 없음", { items: [] }, older, "1"],
    ["version 1", { version: 1, items: [] }, older, "1"],
    ["version 3", { version: 3, items: [] }, higher, "3"],
  ])("T-1766 OF-12 parse 가 통과시켜도 판이 다르면 정상이 아니다 — %s", (_label, raw, newer, found) => {
    const read = newerRead(persistedFormatWith(OptV2, passes).parse(raw));
    expect(read.newer).toEqual(newer);
    expect(read.known).toBeUndefined();
    expect(read.issues).toEqual([{ path: "/version", message: expect.stringContaining(found) }]);
  });

  it("T-1766 OF-13 $version 표지도 같고 issues 의 경로는 /$version", () => {
    const read = newerRead(persistedFormatWith(Dollar2, passes).parse({}));
    expect(read.newer).toEqual(older);
    expect(read.issues.map((issue) => issue.path)).toEqual(["/$version"]);
  });

  it.each([
    ["표지 없음", { items: [] }, older],
    ["version 3", { version: 3, items: [] }, higher],
  ])("T-1766 OF-14 parse 가 떨어지면 그 issues 를 그대로 낸다 — %s", (_label, raw, newer) => {
    const issues = [{ path: "/items", message: "정해 둔 문구" }];
    const read = newerRead(persistedFormatWith(OptV2, () => ({ ok: false, issues })).parse(raw));
    expect(read.newer).toEqual(newer);
    expect(read.issues).toEqual(issues);
    expect(read.known).toBeUndefined();
  });

  it("T-1766 OF-15 받는 판에 1 이 있으면 표지 없는 값은 정상이다", () => {
    const unmarked = { items: [{ a: "x" }] };
    expect(persistedFormat(OptV1).parse(unmarked)).toEqual({ ok: true, value: unmarked });
    expect(persistedFormat(OptV12).parse(unmarked)).toEqual({ ok: true, value: unmarked });
    const marked = { version: 2, ...unmarked };
    expect(persistedFormat(OptV2).parse(marked)).toEqual({ ok: true, value: marked });
  });

  it("T-1766 OF-16 필수 표지가 없거나 표지가 판이 아니면 깨짐이다", () => {
    const broken = [
      persistedFormat(V2).parse({ items: [] }),
      ...[0, -1, 1.5, "1", null].map((version) => persistedFormat(OptV2).parse({ version, items: [] })),
    ];
    for (const read of broken) {
      expect(read.ok).toBe(false);
      expect(isNewerParse(read)).toBe(false);
    }
  });

  it.each([[null], ["x"], [3], [[]]])("T-1766 OF-17 객체가 아닌 값(%j)은 표지 없는 1판이 아니라 깨짐이다", (raw) => {
    const read = persistedFormat(OptV2).parse(raw);
    expect(read.ok).toBe(false);
    expect(isNewerParse(read)).toBe(false);
  });

  it("T-1766 OF-18 지금 판이면 parse 가 바꾼 값이 그대로 나온다", () => {
    const format = persistedFormatWith(OptV1, () => ({ ok: true, value: "바꾼 값" }));
    expect(format.parse({ items: [] })).toEqual({ ok: true, value: "바꾼 값" });
  });

  it("T-1766 OF-19 지금 판의 최상위 모르는 칸은 fields 이고 아는 부분을 낸다", () => {
    const read = newerRead(persistedFormat(OptV1).parse({ items: [{ a: "x" }], extra: 1 }));
    expect(read.newer).toEqual({ kind: "fields", paths: ["/extra"] });
    expect(read.known).toEqual({ items: [{ a: "x" }] });
  });

  it("T-1766 UP-7 포맷 읽기를 fits 로 쓰면 표지를 빠뜨린 결과를 거절한다", () => {
    const fits = (raw: unknown): boolean => persistedFormat(OptV2).parse(raw).ok;
    const raw = { items: [] };
    expect(upgradePersisted(raw, 1, 2, { steps: { 1: (value) => value }, fits }).ok).toBe(false);
    expect(upgradePersisted(raw, 1, 2, { steps: { 1: () => ({ version: 2, items: [] }) }, fits })).toEqual({
      ok: true,
      value: { version: 2, items: [] },
    });
  });
});
