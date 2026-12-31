import { describe, expect, it } from "vitest";
import {
  CONFIRM_NO_TOKENS,
  CONFIRM_YES_TOKENS,
  telegramText,
} from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { TELEGRAM_OWNER_COMMANDS } from "../../../../src/adapters/channels/telegram/commands.js";
import { classifyBashConfirmAnswer } from "../../../../src/adapters/channels/telegram/approvals.js";

const HANGUL = /[가-힣]/;

/** 문구 객체를 끝까지 내려가 `경로 → 문자열`로 편다. 함수 문구는 대표 인자로 불러 결과를 본다. */
function flatten(node: unknown, path = ""): Array<[string, string]> {
  if (typeof node === "string") return [[path, node]];
  if (typeof node === "function") {
    // 인자가 문구에 그대로 끼워지므로 한글이 없는 값을 넣는다. 숫자 자리에 문자열이 들어가도 문장은 만들어진다.
    const args = Array.from({ length: node.length }, (_, i) => `arg${i}`);
    return [[`${path}()`, String((node as (...a: unknown[]) => unknown)(...args))]];
  }
  if (node && typeof node === "object") {
    return Object.entries(node).flatMap(([key, value]) => flatten(value, path ? `${path}.${key}` : key));
  }
  throw new Error(`문구가 아닌 값: ${path}`);
}

describe("Telegram 문구 — ko·en 두 벌", () => {
  const ko = flatten(telegramText("ko"));
  const en = flatten(telegramText("en"));

  it("T-2243 쓰지 않은 사진의 안내는 두 언어에 있고 명령 경로의 말과 다르다", () => {
    for (const locale of ["ko", "en"] as const) {
      const { notKept, unused } = telegramText(locale).photo;
      expect(notKept).toBeTruthy();
      expect(notKept).not.toBe(unused);
      expect(notKept.toLowerCase()).not.toMatch(/명령|command/);
    }
  });

  it("T-817 TT 빈 토픽 만들기 문구 7개가 두 언어에 있고 어디에도 /project 명령을 쓰지 않는다", () => {
    const keys = ["topicCreateAsk", "topicCreateYes", "topicCreateNo", "topicCreateAskName", "topicCreateDeclined", "topicCreateExpired"] as const;
    for (const locale of ["ko", "en"] as const) {
      const p = telegramText(locale).project;
      for (const k of keys) {
        expect(p[k], `${locale}.${k}`).not.toBe("");
        expect(p[k], `${locale}.${k}`).not.toContain("/project");
      }
      expect(p.topicCreateAskNamed("블로그")).toContain("블로그");
      expect(p.topicCreateAskNamed("블로그")).not.toContain("/project");
    }
  });

  it("T-2255 X1 전달된 글을 답으로 쓰지 않는다는 안내 두 개가 두 언어에 있고 서로 다르다", () => {
    const [ko, en] = (["ko", "en"] as const).map((l) => telegramText(l).project);
    const lines = [ko!, en!].flatMap((p) => [p.topicForwardedNotName, p.topicForwardedNotAnswer]);
    expect(new Set(lines).size).toBe(4);
    expect(lines).not.toContain("");
    expect(ko!.topicForwardedNotName).toMatch(/이름으로 쓰지 않.*직접 입력/);
    expect(ko!.topicForwardedNotAnswer).toMatch(/직접 답/);
    expect(en!.topicForwardedNotName).toMatch(/not used as the project name.*yourself/);
    expect(en!.topicForwardedNotAnswer).toMatch(/Answer .*yourself/);
  });

  it("T2 두 언어의 키가 같다", () => {
    expect(en.map(([path]) => path).sort()).toEqual(ko.map(([path]) => path).sort());
    expect(ko.length).toBeGreaterThan(50);
  });

  it("T2 빈 문구가 없다", () => {
    for (const [path, value] of [...ko, ...en]) {
      expect(value.trim(), path).not.toBe("");
    }
  });

  it("T2 영어 문구에 한글이 없다", () => {
    const leaked = en.filter(([, value]) => HANGUL.test(value)).map(([path]) => path);
    expect(leaked).toEqual([]);
  });

  it("T2 한국어 문구는 영어 문구와 다른 객체이고 실제로 한글이다", () => {
    expect(telegramText("ko")).not.toBe(telegramText("en"));
    expect(HANGUL.test(telegramText("ko").sharedSessionNotice)).toBe(true);
  });

  it("값이 들어가는 문구는 두 언어 모두 그 값을 담는다", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = telegramText(locale);
      expect(text.blockedChatNotice(-100123)).toContain("-100123");
      expect(text.model.reselect("anthropic/x", "1. a")).toContain("anthropic/x");
      expect(text.model.reselect("anthropic/x", "1. a")).toContain("1. a");
      expect(text.toolBoard.andMore("a, b", 3)).toContain("a, b");
    }
  });

  it("T-1389 긴 명령 문구 세 개가 두 언어에 있고 잘림 안내는 보인 수·전체 수를 담는다", () => {
    for (const locale of ["ko", "en"] as const) {
      const a = telegramText(locale).approval;
      expect(a.commandLabel.trim(), locale).not.toBe("");
      expect(a.commandCutHowToAnswer.trim(), locale).not.toBe("");
      const cut = a.commandCut(3881, 6005);
      expect(cut).toContain("3881");
      expect(cut).toContain("6005");
      expect(cut).not.toContain("{{");
    }
  });

  it("기호는 두 언어가 같다", () => {
    const ko = telegramText("ko");
    const en = telegramText("en");
    const lead = (s: string) => [...s][0];
    expect(lead(en.sharedSessionNotice)).toBe(lead(ko.sharedSessionNotice));
    expect(lead(en.run.timedOut)).toBe(lead(ko.run.timedOut));
    expect(lead(en.run.failed)).toBe(lead(ko.run.failed));
    expect(lead(en.run.aborted("x"))).toBe(lead(ko.run.aborted("x")));
    expect(lead(en.run.noTextReply("x"))).toBe(lead(ko.run.noTextReply("x")));
    expect(lead(en.toolBoard.running("x"))).toBe(lead(ko.toolBoard.running("x")));
  });
});

describe("Telegram 문구 — 끝난 승인 창의 결과 줄", () => {
  const OUTCOMES = ["once", "session", "persistent", "session-folder", "persistent-folder", "session-read", "persistent-read", "session-domain", "persistent-domain", "deny", "unavailable", "timeout", "stopped", "superseded"] as const;

  it.each(["ko", "en"] as const)("T2 %s: 끝나는 모든 경우에 결과 줄이 있다", (locale) => {
    const closed = telegramText(locale).approval.closed;
    expect(Object.keys(closed).sort()).toEqual([...OUTCOMES].sort());
    for (const outcome of OUTCOMES) expect(closed[outcome].trim(), outcome).not.toBe("");
  });

  it.each(["ko", "en"] as const)("T2 %s: 거부·시간 초과·중단이 서로 구분된다", (locale) => {
    const closed = telegramText(locale).approval.closed;
    expect(new Set([closed.deny, closed.timeout, closed.stopped]).size).toBe(3);
    expect(new Set([closed.once, closed.session, closed.persistent]).size).toBe(3);
  });

  it.each(["ko", "en"] as const)("X2 %s: 새 요청으로 대체된 경우가 거부·시간 초과·중단과 구분된다", (locale) => {
    const closed = telegramText(locale).approval.closed;
    expect(new Set([closed.superseded, closed.deny, closed.timeout, closed.stopped]).size).toBe(4);
  });
});

describe("텍스트 승인 답 낱말 — 언어별 카탈로그를 합친 것 (LR-30)", () => {
  it("LR-30a 승인·거부로 읽는 낱말은 정확히 이 목록이다 — 늘면 승인으로 읽는 말이 늘어난다", () => {
    expect(CONFIRM_YES_TOKENS).toEqual(["yes", "y", "ok", "승인", "응", "네"]);
    expect(CONFIRM_NO_TOKENS).toEqual(["no", "n", "거부", "아니오", "아니요"]);
  });

  it("LR-30b 두 언어의 낱말을 모두 알아듣는다 — 판정은 표시 언어를 받지 않는다", () => {
    for (const word of ["yes", "y", "ok", "승인", "응", "네", " YES "]) expect(classifyBashConfirmAnswer(word), word).toBe("approve");
    for (const word of ["no", "n", "거부", "아니오", "아니요"]) expect(classifyBashConfirmAnswer(word), word).toBe("deny");
    expect(classifyBashConfirmAnswer("maybe")).toBeNull();
    expect(classifyBashConfirmAnswer.length).toBe(1);
  });
});

describe("Telegram 명령 뜻 원본 (T-1443)", () => {
  it("TT-CMD 두 언어 모두 Telegram 소유자 명령 7개마다 뜻이 하나씩 있다", () => {
    for (const locale of ["ko", "en"] as const) {
      expect(Object.keys(telegramText(locale).commands).sort(), locale).toEqual([...TELEGRAM_OWNER_COMMANDS].sort());
    }
  });

  it("TT-CMD-2 뜻은 Telegram 에서 하는 일이다 — /skills 는 지우지 못하고, /resume 은 이 대화방을 옮긴다", () => {
    const en = telegramText("en").commands;
    expect(en.skills).not.toMatch(/delete|trash/i);
    expect(en.resume).toMatch(/chat|conversation/i);
    expect(en.resume).toMatch(/move|switch/i);
  });
});

describe("Telegram 점검 창 마감 줄 (T-1945)", () => {
  it("T1945-C2 시간 초과 줄이 있고 답한 줄은 그대로다", () => {
    expect(telegramText("ko").approval.skipDryRunClosed).toEqual({
      once: "✅ 점검 없이 등록",
      deny: "🔎 점검하고 등록",
      timeout: "⌛ 시간 초과 — 점검하고 진행",
    });
    expect(telegramText("en").approval.skipDryRunClosed.timeout).toBe("⌛ Timed out — pre-check, then go ahead");
  });
});

describe("Telegram 꺼진 내장 스킬 문구 (T-2242)", () => {
  it.each([
    ["ko", /소유자/],
    ["en", /owner/i],
  ] as const)("%s 는 소유자가 껐다는 말과 CLI 의 켜는 명령을 담는다", (locale, who) => {
    const text = telegramText(locale).run.skillTurnedOff("weather");
    expect(text).toContain("/skills on weather");
    expect(text).toContain("CLI");
    expect(text).toMatch(who);
    expect(text).not.toContain("{{");
  });

  it("T-2244 N1 켤 수 있는 자리 둘(소유자 1:1 대화·CLI)을 함께 말한다", () => {
    expect(telegramText("ko").run.skillTurnedOff("weather")).toMatch(/소유자 1:1 대화나 sponge CLI 에서 \/skills on weather/);
    expect(telegramText("en").run.skillTurnedOff("weather")).toMatch(/\/skills on weather in the owner's 1:1 chat or the sponge CLI/);
  });
});

describe("Telegram `/model` 문구 (T-2400)", () => {
  it.each([
    ["ko", /모델/, /앞서|메시지/],
    ["en", /model/i, /message|earlier/i],
  ] as const)("X1 %s 명령 뜻은 모델을 말하고, `/model` 취소 문구는 메시지를 말하지 않는다", (locale, model, message) => {
    const text = telegramText(locale);
    expect(text.commands.model).toMatch(model);
    expect(text.model.chooseCancelled).not.toMatch(message);
  });
});

describe("CLI 전용 명령 안내 (T-2401)", () => {
  it("X1 두 언어의 한 줄", () => {
    expect(telegramText("ko").run.cliOnly).toBe("이 명령은 CLI 에서만 됩니다.");
    expect(telegramText("en").run.cliOnly).toBe("This command works only in the CLI.");
  });
});

describe("돌리지 않은 명령에 딸린 사진·파일 안내 (T-2391)", () => {
  it.each([
    ["ko", "함께 온 사진은 쓰지 않았습니다.", "함께 온 파일은 받지 않았습니다."],
    ["en", "The picture sent with it was not used.", "The file sent with it was not taken."],
  ] as const)("C1 %s 는 쓰지 않았다는 말만 한다", (locale, photo, file) => {
    const text = telegramText(locale);
    expect(text.photo.commandNotRun).toBe(photo);
    expect(text.file.commandNotRun).toBe(file);
    expect(text.photo.unused).not.toBe(photo);
    expect(text.file.unused).not.toBe(file);
  });
});
