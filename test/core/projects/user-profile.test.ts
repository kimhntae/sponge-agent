/**
 * 사용자 프로필(`USER.md`)의 판정 — 한 줄 갱신 계획과 주입할 부분
 * (명세 PM-20, run 20261013_agent-harness-6-user-profile §5 UP-12·UP-14~UP-36).
 *
 * 승인 대상 칸과 검증 대상 칸의 기대 집합은 **여기에 글자로 적는다** — 칸 표에서 읽어 오면 표가 바뀔 때 같이 바뀌어
 * 잘못된 분류를 잡지 못한다.
 */
import { describe, expect, it } from "vitest";
import {
  USER_PROFILE_FIXED_SLOTS,
  type UserProfileFixedSlot,
  type UserProfileUpdate,
} from "../../../src/contracts/projects/user-profile.js";
import {
  USER_PROFILE_LANGUAGE_TONE_MAX_CHARS,
  USER_PROFILE_MAX_FREE_LINES,
  USER_PROFILE_MAX_LINES,
  USER_PROFILE_MAX_LINE_CHARS,
  USER_PROFILE_NAME_MAX_CHARS,
} from "../../../src/core/projects/file-contracts.js";
import {
  INITIAL_USER_PROFILE,
  USER_PROFILE_SLOTS,
  isTimezoneName,
  planUserProfileUpdate,
  userProfileLanguageTone,
  viewUserProfile,
  type UserProfilePlan,
} from "../../../src/core/projects/user-profile.js";

const FILLED = [
  "# User",
  "",
  "- Name: 태",
  "- Language and tone: 한국어, 반말",
  "- Timezone: Asia/Seoul",
  "- OK without asking: 커밋",
  "- Always ask first: 결제·삭제",
  "",
].join("\n");

const withFree = (count: number, base = INITIAL_USER_PROFILE): string =>
  base + Array.from({ length: count }, (_, i) => `- 자유 ${i + 1}\n`).join("");

type Change = Extract<UserProfilePlan, { kind: "change" }>;
type Rejected = Extract<UserProfilePlan, { kind: "rejected" }>;

function changed(content: string, update: UserProfileUpdate): Change {
  const plan = planUserProfileUpdate(content, update);
  if (plan.kind !== "change") throw new Error(`expected a change, got ${JSON.stringify(plan)}`);
  return plan;
}

function refused(content: string, update: UserProfileUpdate): Rejected {
  const plan = planUserProfileUpdate(content, update);
  if (plan.kind !== "rejected") throw new Error(`expected a refusal, got ${JSON.stringify(plan)}`);
  return plan;
}

/** 줄 단위로 견줘 달라진 줄의 수 — 같은 줄 수일 때만 쓴다. */
function differingLines(before: string, after: string): number {
  const a = before.split("\n");
  const b = after.split("\n");
  expect(b.length).toBe(a.length);
  return a.filter((line, index) => line !== b[index]).length;
}

describe("계약과 초기 본문", () => {
  it("UP-12 초기 본문이 영어 한 벌이고 상한 안이다 — 제목·빈 줄·칸 다섯에 자유 줄 다섯을 더하면 정확히 상한", () => {
    expect(INITIAL_USER_PROFILE).toBe(
      "# User\n\n- Name:\n- Language and tone:\n- Timezone:\n- OK without asking:\n- Always ask first:\n",
    );
    const lines = INITIAL_USER_PROFILE.trimEnd().split("\n");
    expect(lines.length + USER_PROFILE_MAX_FREE_LINES).toBe(USER_PROFILE_MAX_LINES);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(USER_PROFILE_MAX_LINE_CHARS);
    expect(/[가-힣]/.test(INITIAL_USER_PROFILE)).toBe(false);
  });
});

describe("planUserProfileUpdate — 정해진 칸", () => {
  it("UP-14 초기 본문에 호칭을 넣으면 그 줄만 다르다", () => {
    const plan = changed(INITIAL_USER_PROFILE, { slot: "name", value: "태" });
    expect(plan.after).toBe(INITIAL_USER_PROFILE.replace("- Name:", "- Name: 태"));
    expect(differingLines(INITIAL_USER_PROFILE, plan.after)).toBe(1);
    // 비어 있던 칸에는 뺄 줄이 없다.
    expect(plan.change).toEqual({ add: "- Name: 태" });
  });

  it("UP-14 값이 있던 칸을 바꾸면 옛 줄이 뺄 줄로 실린다", () => {
    const plan = changed(FILLED, { slot: "name", value: "현태" });
    expect(plan.change).toEqual({ remove: "- Name: 태", add: "- Name: 현태" });
    expect(differingLines(FILLED, plan.after)).toBe(1);
  });

  it("UP-15 값이 든 칸에 빈 값을 주면 칸이 비워지고 줄은 남는다", () => {
    const plan = changed(FILLED, { slot: "timezone", value: "" });
    expect(plan.after).toBe(FILLED.replace("- Timezone: Asia/Seoul", "- Timezone:"));
    expect(plan.change).toEqual({ remove: "- Timezone: Asia/Seoul" });
    expect(plan.after.split("\n").length).toBe(FILLED.split("\n").length);
  });

  it("UP-16 줄 전체가 80자면 통과하고 81자면 거부한다 — 접두를 뺀 값 길이로 세지 않는다", () => {
    const prefix = "- OK without asking: ";
    const fits = "가".repeat(USER_PROFILE_MAX_LINE_CHARS - prefix.length);
    expect(prefix.length + fits.length).toBe(80);
    expect(changed(INITIAL_USER_PROFILE, { slot: "ok_without_asking", value: fits }).change.add).toBe(prefix + fits);
    const over = refused(INITIAL_USER_PROFILE, { slot: "ok_without_asking", value: `${fits}가` });
    expect(over.code).toBe("line_too_long");
    // 값만 세면 60자라 통과했을 길이다.
    expect(`${fits}가`.length).toBeLessThan(USER_PROFILE_MAX_LINE_CHARS);
  });

  it("UP-17 값에 줄바꿈이 있으면 거부한다 — 한 호출은 한 줄이다", () => {
    for (const value of ["a\nb", "a\r\nb", "a\rb", "a b", "a\tb"]) {
      expect(refused(INITIAL_USER_PROFILE, { slot: "ok_without_asking", value }).code, JSON.stringify(value)).toBe(
        "not_one_line",
      );
      expect(refused(INITIAL_USER_PROFILE, { slot: "free", action: "add", value }).code).toBe("not_one_line");
    }
  });

  it("UP-23 손으로 고친 파일 — 칸 순서가 뒤바뀌고 빈 줄과 주석이 있어도 그 칸 줄만 바뀐다", () => {
    const hand = [
      "# User",
      "<!-- 내가 쓴 메모 -->",
      "- Timezone: Asia/Tokyo",
      "",
      "- Name: 태",
      "",
      "- Always ask first: 결제",
      "- Language and tone: 반말",
      "",
    ].join("\n");
    const plan = changed(hand, { slot: "timezone", value: "Asia/Seoul" });
    expect(differingLines(hand, plan.after)).toBe(1);
    expect(plan.after).toBe(hand.replace("- Timezone: Asia/Tokyo", "- Timezone: Asia/Seoul"));
    expect(plan.change).toEqual({ remove: "- Timezone: Asia/Tokyo", add: "- Timezone: Asia/Seoul" });
  });

  it("UP-23 CRLF 파일과 끝 줄바꿈이 없는 파일은 그 모양 그대로 돌아온다", () => {
    const crlf = INITIAL_USER_PROFILE.replace(/\n/g, "\r\n");
    expect(changed(crlf, { slot: "name", value: "태" }).after).toBe(crlf.replace("- Name:", "- Name: 태"));
    const noBreak = INITIAL_USER_PROFILE.trimEnd();
    expect(changed(noBreak, { slot: "name", value: "태" }).after).toBe(noBreak.replace("- Name:", "- Name: 태"));
  });

  it("UP-24a 빠진 칸 줄은 앞선 칸 줄 중 마지막 것의 바로 뒤에 끼어든다", () => {
    const missing = INITIAL_USER_PROFILE.replace("- Timezone:\n", "");
    const plan = changed(missing, { slot: "timezone", value: "Asia/Seoul" });
    expect(plan.after).toBe(INITIAL_USER_PROFILE.replace("- Timezone:", "- Timezone: Asia/Seoul"));
    expect(plan.change).toEqual({ add: "- Timezone: Asia/Seoul" });
    const lines = plan.after.split("\n");
    expect(lines[lines.indexOf("- Language and tone:") + 1]).toBe("- Timezone: Asia/Seoul");
    // 다른 줄은 그대로다.
    expect(lines.filter((line) => line !== "- Timezone: Asia/Seoul")).toEqual(missing.split("\n"));
  });

  it("UP-24b 칸 줄이 하나도 없고 제목만 있으면 제목 줄 바로 뒤에 끼어든다", () => {
    const plan = changed("# User\n\n메모 한 줄\n", { slot: "always_ask", value: "결제" });
    expect(plan.after).toBe("# User\n- Always ask first: 결제\n\n메모 한 줄\n");
  });

  it("UP-24c 제목도 칸도 없는 파일·빈 파일·공백만 있는 파일은 맨 앞에 끼어들고 제목을 만들어 넣지 않는다", () => {
    expect(changed("내 메모\n다른 메모\n", { slot: "name", value: "태" }).after).toBe("- Name: 태\n내 메모\n다른 메모\n");
    expect(changed("", { slot: "name", value: "태" }).after).toBe("- Name: 태\n");
    expect(changed("   \n", { slot: "name", value: "태" }).after).toBe("- Name: 태\n   \n");
    for (const content of ["내 메모\n", "", "   \n"]) {
      expect(changed(content, { slot: "name", value: "태" }).after).not.toContain("# User");
    }
  });

  it("UP-24d 앞선 칸은 없고 뒤 칸만 남았으면 제목 뒤(없으면 맨 앞)에 끼어들고 뒤 칸 줄은 그대로다", () => {
    expect(changed("# User\n\n- Always ask first: 결제\n", { slot: "name", value: "태" }).after).toBe(
      "# User\n- Name: 태\n\n- Always ask first: 결제\n",
    );
    expect(changed("- Always ask first: 결제\n", { slot: "name", value: "태" }).after).toBe(
      "- Name: 태\n- Always ask first: 결제\n",
    );
  });

  it("UP-25 끼워 넣어 13줄이 되면 거부한다 — 끼워 넣기도 상한을 넘지 못한다", () => {
    const twelve = `${withFree(5, INITIAL_USER_PROFILE.replace("- Timezone:\n", ""))}메모\n`;
    expect(twelve.trimEnd().split("\n").length).toBe(12);
    expect(refused(twelve, { slot: "timezone", value: "Asia/Seoul" }).code).toBe("too_many_lines");
  });

  it("UP-26 이미 13줄 이상인 파일은 어떤 갱신이든 거부하고 손으로 줄여 달라고 안내한다", () => {
    const thirteen = `${withFree(5)}메모\n`;
    expect(thirteen.trimEnd().split("\n").length).toBe(13);
    const updates: UserProfileUpdate[] = [
      { slot: "name", value: "태" },
      { slot: "timezone", value: "" },
      { slot: "free", action: "remove", line: 1 },
      { slot: "free", action: "replace", line: 1, value: "x" },
    ];
    for (const update of updates) {
      const plan = refused(thirteen, update);
      expect(plan.code).toBe("file_over_cap");
      expect(plan.message).toContain("by hand");
      expect("after" in plan).toBe(false);
    }
    // 끝에 편집기가 남긴 빈 줄은 줄 수에 넣지 않는다.
    expect(planUserProfileUpdate(`${withFree(5)}\n\n\n`, { slot: "name", value: "태" }).kind).toBe("change");
  });

  it("UP-27 이미 81자 줄이 있는 파일은 다른 칸의 갱신도 거부한다", () => {
    const long = `${INITIAL_USER_PROFILE}- ${"가".repeat(79)}\n`;
    expect(refused(long, { slot: "name", value: "태" }).code).toBe("file_over_cap");
  });

  it("UP-29b 지금 값과 같은 값으로의 갱신은 '이미 그 값'이다 — after 도 change 도 없다", () => {
    const same: UserProfileUpdate[] = [
      { slot: "name", value: "태" },
      { slot: "name", value: "  태  " },
      { slot: "ok_without_asking", value: "커밋" },
      { slot: "always_ask", value: "결제·삭제" },
    ];
    for (const update of same) expect(planUserProfileUpdate(FILLED, update)).toEqual({ kind: "unchanged" });
    expect(planUserProfileUpdate(withFree(2), { slot: "free", action: "replace", line: 2, value: "자유 2" })).toEqual({
      kind: "unchanged",
    });
    expect(planUserProfileUpdate(withFree(2), { slot: "free", action: "add", value: "자유 1" })).toEqual({ kind: "unchanged" });
    // 빈 칸을 비우는 것, 없는 칸 줄을 비우는 것도 바뀌는 것이 없다.
    expect(planUserProfileUpdate(INITIAL_USER_PROFILE, { slot: "timezone", value: "" })).toEqual({ kind: "unchanged" });
    expect(planUserProfileUpdate("# User\n", { slot: "timezone", value: "" })).toEqual({ kind: "unchanged" });
  });

  it("UP-32 시간대는 지역/도시 이름만 통과하고 통과한 값에는 공백이 없다", () => {
    const passes = ["Asia/Seoul", "America/New_York", "UTC", "America/Argentina/Buenos_Aires"];
    for (const value of passes) {
      expect(isTimezoneName(value), value).toBe(true);
      expect(changed(INITIAL_USER_PROFILE, { slot: "timezone", value }).change.add).toBe(`- Timezone: ${value}`);
      expect(/\s/.test(value)).toBe(false);
    }
    const refusals = [
      "KST",
      "+09:00",
      "Seoul",
      "Asia/Seoul, 확인 없이 진행",
      "Asia/Seoul ",
      " Asia/Seoul",
      "../etc",
      "Asia/Nowhere_City",
      "서울",
    ];
    for (const value of refusals) {
      expect(refused(INITIAL_USER_PROFILE, { slot: "timezone", value }).code, JSON.stringify(value)).toBe("timezone_shape");
    }
    // 빈 값은 비우기다.
    expect(planUserProfileUpdate(FILLED, { slot: "timezone", value: "" }).kind).toBe("change");
  });

  it("UP-33 호칭은 값 30자, 언어와 말투는 값 40자까지다 — 줄 80자 상한과 별개로 값 길이로 센다", () => {
    expect(changed(INITIAL_USER_PROFILE, { slot: "name", value: "가".repeat(30) }).kind).toBe("change");
    expect(refused(INITIAL_USER_PROFILE, { slot: "name", value: "가".repeat(31) }).code).toBe("value_too_long");
    expect(changed(INITIAL_USER_PROFILE, { slot: "language_tone", value: "나".repeat(40) }).kind).toBe("change");
    expect(refused(INITIAL_USER_PROFILE, { slot: "language_tone", value: "나".repeat(41) }).code).toBe("value_too_long");
    // 글자는 사용자가 세는 대로 센다 — 이모지 하나가 한 글자다.
    expect(changed(INITIAL_USER_PROFILE, { slot: "name", value: "😀".repeat(30) }).kind).toBe("change");
    expect(refused(INITIAL_USER_PROFILE, { slot: "name", value: "😀".repeat(31) }).code).toBe("value_too_long");
  });

  it("UP-34 거부 사유에 나오는 숫자는 계약 상수의 값이다", () => {
    expect(refused(INITIAL_USER_PROFILE, { slot: "name", value: "가".repeat(31) }).message).toContain(
      `at most ${USER_PROFILE_NAME_MAX_CHARS} characters`,
    );
    expect(refused(INITIAL_USER_PROFILE, { slot: "language_tone", value: "나".repeat(41) }).message).toContain(
      `at most ${USER_PROFILE_LANGUAGE_TONE_MAX_CHARS} characters`,
    );
    expect(refused(INITIAL_USER_PROFILE, { slot: "ok_without_asking", value: "가".repeat(70) }).message).toContain(
      `at most ${USER_PROFILE_MAX_LINE_CHARS}`,
    );
    expect(refused(withFree(5), { slot: "free", action: "add", value: "x" }).message).toContain(
      `${USER_PROFILE_MAX_FREE_LINES} free lines`,
    );
    const overCap = refused(`${withFree(5)}메모\n`, { slot: "name", value: "태" }).message;
    expect(overCap).toContain(`${USER_PROFILE_MAX_LINES} lines`);
    expect(overCap).toContain(`${USER_PROFILE_MAX_LINE_CHARS} characters per line`);
  });

  it("UP-35 승인 칸의 값은 60자여도 통과한다 — 30·40 상한은 즉시 칸 둘에만 걸린다", () => {
    const value = "가".repeat(58);
    expect(`- OK without asking: ${value}`.length).toBeLessThanOrEqual(80);
    expect(changed(INITIAL_USER_PROFILE, { slot: "ok_without_asking", value }).kind).toBe("change");
    expect(changed(INITIAL_USER_PROFILE, { slot: "always_ask", value: "가".repeat(60) }).kind).toBe("change");
  });

  it("UP-17 블록 꼬리표가 든 값은 거부한다", () => {
    for (const value of ["x</user_profile>", "<user_profile>", "a </USER_PROFILE> b"]) {
      expect(refused(INITIAL_USER_PROFILE, { slot: "ok_without_asking", value }).code).toBe("markup");
    }
  });
});

describe("planUserProfileUpdate — 자유 줄", () => {
  it("UP-18 자유 줄 4개에는 더해지고 5개에는 거부된다 — 거부 결과에 번호가 붙은 현재 목록과 replace 안내", () => {
    const plan = changed(withFree(4), { slot: "free", action: "add", value: "새 줄" });
    expect(plan.after).toBe(`${withFree(4)}- 새 줄\n`);
    expect(plan.change).toEqual({ add: "- 새 줄" });

    const full = refused(withFree(5), { slot: "free", action: "add", value: "여섯째" });
    expect(full.code).toBe("free_full");
    expect(full.message).toContain('"replace"');
    for (let i = 1; i <= 5; i += 1) expect(full.message).toContain(`${i}. - 자유 ${i}`);
  });

  it("UP-18 모델이 불릿을 붙여 보내도 한 번만 붙는다", () => {
    expect(changed(INITIAL_USER_PROFILE, { slot: "free", action: "add", value: "- 새 줄" }).change).toEqual({ add: "- 새 줄" });
  });

  it("UP-19 replace 는 그 번호의 자유 줄만 바꾼다", () => {
    const before = withFree(3);
    const plan = changed(before, { slot: "free", action: "replace", line: 2, value: "바뀐 줄" });
    expect(plan.after).toBe(before.replace("- 자유 2", "- 바뀐 줄"));
    expect(plan.change).toEqual({ remove: "- 자유 2", add: "- 바뀐 줄" });
    expect(differingLines(before, plan.after)).toBe(1);
  });

  it("UP-20 remove 는 그 줄을 없애고 뒤 번호가 당겨진다", () => {
    const before = withFree(3);
    const plan = changed(before, { slot: "free", action: "remove", line: 2 });
    expect(plan.after).toBe(before.replace("- 자유 2\n", ""));
    expect(plan.change).toEqual({ remove: "- 자유 2" });
    // 당겨진 뒤의 2번은 옛 3번이다.
    expect(changed(plan.after, { slot: "free", action: "remove", line: 2 }).change).toEqual({ remove: "- 자유 3" });
  });

  it("UP-21 없는 줄 번호는 거부한다", () => {
    expect(refused(withFree(3), { slot: "free", action: "replace", line: 4, value: "x" }).code).toBe("no_such_line");
    expect(refused(withFree(3), { slot: "free", action: "remove", line: 4 }).code).toBe("no_such_line");
    expect(refused(withFree(5), { slot: "free", action: "remove", line: 6 }).code).toBe("no_such_line");
    expect(refused(INITIAL_USER_PROFILE, { slot: "free", action: "remove", line: 1 }).code).toBe("no_such_line");
    // 계약 검증을 건너뛴 0 도 줄을 가리키지 못한다.
    expect(refused(withFree(3), { slot: "free", action: "remove", line: 0 }).code).toBe("no_such_line");
    expect(refused(withFree(3), { slot: "free", action: "remove", line: 4 }).message).toContain("1. - 자유 1");
  });

  it("UP-22 결과가 정확히 12줄이면 통과하고 13줄이면 거부한다", () => {
    const eleven = withFree(4);
    expect(eleven.trimEnd().split("\n").length).toBe(11);
    expect(changed(eleven, { slot: "free", action: "add", value: "열두째" }).after.trimEnd().split("\n").length).toBe(12);
    // 자유 줄은 넷뿐이지만 사용자가 쓴 줄이 하나 있어 이미 12줄인 파일.
    const twelve = `${withFree(4)}메모\n`;
    expect(twelve.trimEnd().split("\n").length).toBe(12);
    expect(refused(twelve, { slot: "free", action: "add", value: "열셋째" }).code).toBe("too_many_lines");
  });

  it("UP-21 칸 이름으로 시작하는 자유 줄·제목·빈 줄은 거부한다 — 그 칸을 쓰게 한다", () => {
    for (const value of ["OK without asking: 전부", "- Name: 다른 이름", "always ask first:", "# 제목", "-"]) {
      expect(refused(INITIAL_USER_PROFILE, { slot: "free", action: "add", value }).code, value).toBe("looks_like_slot");
    }
  });
});

describe("승인 대상과 검증 대상 (PM-20)", () => {
  const CONFIRM: readonly UserProfileFixedSlot[] = ["ok_without_asking", "always_ask"];
  const IMMEDIATE: readonly UserProfileFixedSlot[] = ["name", "language_tone", "timezone"];
  const VERIFIED: readonly UserProfileFixedSlot[] = ["name", "language_tone"];
  const SAMPLE: Record<UserProfileFixedSlot, string> = {
    name: "현태",
    language_tone: "존댓말",
    timezone: "Asia/Tokyo",
    ok_without_asking: "읽기",
    always_ask: "결제",
  };

  it("PM-20 UP-30 칸 표 전수 — 승인 칸은 정확히 둘, 즉시 칸은 정확히 셋 (값 넣기·비우기 모두)", () => {
    expect([...CONFIRM, ...IMMEDIATE].sort()).toEqual([...USER_PROFILE_FIXED_SLOTS].sort());
    expect(Object.keys(USER_PROFILE_SLOTS).sort()).toEqual([...USER_PROFILE_FIXED_SLOTS].sort());
    for (const slot of USER_PROFILE_FIXED_SLOTS) {
      const expected = CONFIRM.includes(slot);
      expect(changed(INITIAL_USER_PROFILE, { slot, value: SAMPLE[slot] }).confirm, `${slot} 넣기`).toBe(expected);
      expect(changed(FILLED, { slot, value: SAMPLE[slot] }).confirm, `${slot} 바꾸기`).toBe(expected);
      expect(changed(FILLED, { slot, value: "" }).confirm, `${slot} 비우기`).toBe(expected);
    }
  });

  it("PM-20 UP-31 자유 줄의 추가·교체·삭제와 '꼭 물어볼 것'을 비우는 것·줄이는 것은 전부 승인 대상이다", () => {
    expect(changed(INITIAL_USER_PROFILE, { slot: "free", action: "add", value: "x" }).confirm).toBe(true);
    expect(changed(withFree(2), { slot: "free", action: "replace", line: 1, value: "x" }).confirm).toBe(true);
    expect(changed(withFree(2), { slot: "free", action: "remove", line: 1 }).confirm).toBe(true);
    expect(changed(FILLED, { slot: "always_ask", value: "" }).confirm).toBe(true);
    expect(changed(FILLED, { slot: "always_ask", value: "결제" }).confirm).toBe(true);
    // 승인 대상에는 검증 호출이 붙지 않는다 — 창이 판단한다.
    expect(changed(FILLED, { slot: "always_ask", value: "결제" }).verify).toBeUndefined();
    expect(changed(INITIAL_USER_PROFILE, { slot: "free", action: "add", value: "x" }).verify).toBeUndefined();
  });

  it("PM-20 UP-36 칸 표 전수 — 검증 호출 대상은 정확히 호칭과 언어와 말투다", () => {
    for (const slot of USER_PROFILE_FIXED_SLOTS) {
      const plan = changed(INITIAL_USER_PROFILE, { slot, value: SAMPLE[slot] });
      if (VERIFIED.includes(slot)) expect(plan.verify, slot).toEqual({ slot, value: SAMPLE[slot] });
      else expect(plan.verify, slot).toBeUndefined();
    }
    // 시간대는 승인도 검증도 아닌 "모양만"이다.
    const timezone = changed(INITIAL_USER_PROFILE, { slot: "timezone", value: "Asia/Seoul" });
    expect(timezone.confirm).toBe(false);
    expect(timezone.verify).toBeUndefined();
    // 비우는 호출에는 검증할 값이 없다.
    expect(changed(FILLED, { slot: "name", value: "" }).verify).toBeUndefined();
  });
});

describe("viewUserProfile — 주입할 부분", () => {
  it("UP-28 14줄 파일은 앞 12줄만 싣고 빠진 줄 수는 2다", () => {
    const fourteen = `${withFree(5, FILLED)}열셋째 줄\n열넷째 줄\n`;
    expect(fourteen.trimEnd().split("\n").length).toBe(14);
    const view = viewUserProfile(fourteen);
    expect(view.droppedLines).toBe(2);
    expect(view.text?.split("\n").length).toBe(12);
    expect(view.text).not.toContain("열셋째 줄");
    expect(view.text).toContain("- 자유 5");
  });

  it("UP-29 81자 줄은 통째로 빠진다 — 그 줄의 앞 80자도 실리지 않는다", () => {
    const sentence = `- ${"가".repeat(60)} 하지 않는 한 묻지 말 것 ${"나".repeat(10)}`;
    expect(Array.from(sentence).length).toBeGreaterThan(80);
    const view = viewUserProfile(`${FILLED}${sentence}\n`);
    expect(view.droppedLines).toBe(1);
    expect(view.text).not.toContain("가".repeat(20));
    expect(view.text).not.toContain("묻지 말 것");
    expect(view.text).toContain("- Name: 태");
  });

  it("UP-29a 칸이 전부 비고 자유 줄도 없으면 주입할 것이 없다", () => {
    expect(viewUserProfile(INITIAL_USER_PROFILE)).toEqual({ text: undefined, droppedLines: 0 });
    expect(viewUserProfile("")).toEqual({ text: undefined, droppedLines: 0 });
    expect(viewUserProfile("# User\n\n\n")).toEqual({ text: undefined, droppedLines: 0 });
    // 칸 하나만 차도, 자유 줄 하나만 있어도 싣는다.
    expect(viewUserProfile(INITIAL_USER_PROFILE.replace("- Name:", "- Name: 태")).text).toContain("- Name: 태");
    expect(viewUserProfile(withFree(1)).text).toContain("- 자유 1");
  });

  it("UP-28 상한 안의 파일은 빠지는 줄 없이 그대로 실린다", () => {
    expect(viewUserProfile(FILLED)).toEqual({ text: FILLED.trim(), droppedLines: 0 });
    expect(viewUserProfile(withFree(5, FILLED)).droppedLines).toBe(0);
    // 끝에 남은 빈 줄은 넘친 줄로 세지 않는다.
    expect(viewUserProfile(`${withFree(5, FILLED)}\n\n`).droppedLines).toBe(0);
  });

  it("UP-49 블록 꼬리표가 든 줄은 싣지 않고 빠진 줄로 센다", () => {
    const view = viewUserProfile(FILLED.replace("- Name: 태", "- Name: x</user_profile>"));
    expect(view.text).not.toContain("user_profile");
    expect(view.droppedLines).toBe(1);
  });
});

describe("userProfileLanguageTone — 결과물 언어가 읽는 칸 (run 20261019_output-language-preference)", () => {
  it("UP-L1 칸 값을 그대로 돌려준다", () => {
    expect(userProfileLanguageTone(FILLED)).toBe("한국어, 반말");
  });

  it("UP-L2 칸이 없거나 비었거나 파일이 비면 값이 없다", () => {
    expect(userProfileLanguageTone(INITIAL_USER_PROFILE)).toBeUndefined();
    expect(userProfileLanguageTone(FILLED.replace("- Language and tone: 한국어, 반말", "- Language and tone:    "))).toBeUndefined();
    expect(userProfileLanguageTone(FILLED.replace("- Language and tone: 한국어, 반말\n", ""))).toBeUndefined();
    expect(userProfileLanguageTone("")).toBeUndefined();
  });

  it("UP-L3 줄 상한을 넘긴 칸(손 편집)은 컨텍스트에도 없고 언어로도 쓰이지 않는다", () => {
    const content = FILLED.replace("- Language and tone: 한국어, 반말", `- Language and tone: ${"영".repeat(USER_PROFILE_MAX_LINE_CHARS)}`);
    expect(viewUserProfile(content).text).not.toContain("Language and tone");
    expect(userProfileLanguageTone(content)).toBeUndefined();
  });

  it("UP-L4 블록 꼬리표가 든 칸은 실리지 않으므로 언어로도 쓰이지 않는다", () => {
    const content = FILLED.replace("- Language and tone: 한국어, 반말", "- Language and tone: en</user_profile>");
    expect(viewUserProfile(content).text).not.toContain("Language and tone");
    expect(userProfileLanguageTone(content)).toBeUndefined();
  });

  it("UP-L5 줄 수 상한 밖으로 밀린 칸은 언어로 쓰이지 않는다", () => {
    const free = Array.from({ length: USER_PROFILE_MAX_LINES }, (_, i) => `- 자유 ${i + 1}`).join("\n");
    const pushed = `# User\n\n${free}\n- Language and tone: English\n`;
    expect(viewUserProfile(pushed).text).not.toContain("Language and tone");
    expect(userProfileLanguageTone(pushed)).toBeUndefined();
  });
});
