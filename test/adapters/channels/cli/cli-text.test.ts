import { describe, expect, it } from "vitest";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";
import { copyLeaves, HANGUL } from "../../../helpers/copy-leaves.js";

describe("CLI 대화 화면 문구 — ko·en 두 벌", () => {
  const ko = copyLeaves(cliText("ko"));
  const en = copyLeaves(cliText("en"));

  it("L-01 두 언어의 키가 같다", () => {
    expect(en.map(([path]) => path).sort()).toEqual(ko.map(([path]) => path).sort());
    expect(ko.length).toBeGreaterThan(60);
  });

  it("L-02 빈 문구가 없다", () => {
    for (const [path, value] of [...ko, ...en]) expect(value.trim(), path).not.toBe("");
  });

  it("L-03 영어 문구에 한글이 없고, 한국어 문구는 실제로 한글이다", () => {
    expect(en.filter(([, value]) => HANGUL.test(value)).map(([path]) => path)).toEqual([]);
    expect(ko.filter(([, value]) => HANGUL.test(value)).length).toBeGreaterThan(50);
    expect(cliText("ko")).not.toBe(cliText("en"));
  });

  it("CT1 긴 초안의 안내는 가린 줄 수를 위·아래로 말한다 (T-2183)", () => {
    expect(cliText("ko").input.more(5, 12)).toBe("… 위 5줄 · 아래 12줄");
    expect(cliText("en").input.more(5, 12)).toBe("… 5 above · 12 below");
  });

  it("값이 들어가는 문구는 두 언어 모두 그 값을 담는다", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = cliText(locale);
      expect(text.workspaceDir("~/work")).toContain("~/work");
      expect(text.logWriteFailed("/tmp/sponge-t525/logs/cli.log")).toContain("/tmp/sponge-t525/logs/cli.log");
      expect(text.logWriteFailed("/tmp/sponge-t525/logs/cli.log")).not.toContain("{{");
      expect(text.status.cronIn(7)).toContain("7m");
      expect(text.repl.savedModelUnavailable("cc-x")).toContain("cc-x");
      expect(text.repl.compactFailed("boom")).toContain("boom");
      expect(text.repl.compactSkipped("why")).toContain("why");
      expect(text.repl.sessionResetFailed("why")).toContain("(why)");
      expect(text.repl.sessionResetFailed(undefined)).not.toContain("(");
      expect(text.connection.connectTimeout("ws://x")).toContain("ws://x");
      expect(text.connection.requestNotSent("models.list")).toContain("models.list");
      expect(text.missed.header(3, 2)).toContain("3");
      expect(text.missed.header(3, 2)).toContain("2");
      expect(text.missed.header(3, 0)).not.toContain("(");
    }
  });

  // T-005 D4 — 응답이 없을 때는 서버에서 압축이 끝났을 수 있으므로 실패를 단정하지 않는다.
  it("CX-1 결과 불명 줄은 사유를 담고, 실패 줄과 다르며 실패를 단정하지 않는다", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = cliText(locale);
      const line = text.repl.compactUnresolved("why");
      expect(line).toContain("why");
      expect(line.startsWith("[compact] ")).toBe(true);
      expect(line).not.toBe(text.repl.compactFailed("why"));
      const failedFixed = text.repl.compactFailed("why").replace("why", "").replace("[compact] ", "").trim();
      expect(line).not.toContain(failedFixed);
    }
    expect(cliText("ko").repl.compactUnresolved("why")).not.toContain("실패");
    expect(cliText("en").repl.compactUnresolved("why").toLowerCase()).not.toContain("fail");
  });

  it("CL-20 T-188 연결 끊김으로 닫은 턴의 문구는 실패를 단정하지 않고, run 이 끝났다고도 하지 않는다", () => {
    for (const locale of ["ko", "en"] as const) {
      const { repl } = cliText(locale);
      expect(repl.runConnectionLost.trim()).not.toBe("");
      expect(repl.toolResultConnectionLost.trim()).not.toBe("");
      expect(repl.toolResultConnectionLost).not.toBe(repl.toolResultMissing);
      expect(repl.runConnectionLost).not.toBe(cliText(locale).connection.lost);
    }
    expect(cliText("ko").repl.runConnectionLost).not.toContain("실패");
    expect(cliText("en").repl.runConnectionLost.toLowerCase()).not.toContain("fail");
    expect(HANGUL.test(cliText("en").repl.runConnectionLost)).toBe(false);
  });

  it("CX-2 결과 불명 사유 두 건은 비어 있지 않고, 시한 숫자를 담지 않으며, 서로 다르다", () => {
    for (const locale of ["ko", "en"] as const) {
      const { responseTimedOut, responseConnectionLost } = cliText(locale).connection;
      for (const reason of [responseTimedOut, responseConnectionLost]) {
        expect(reason.trim()).not.toBe("");
        expect(reason).not.toMatch(/\d/);
      }
      expect(responseTimedOut).not.toBe(responseConnectionLost);
    }
  });

  it("L-15 기호와 머리표는 두 언어가 같다", () => {
    const ko = cliText("ko");
    const en = cliText("en");
    const lead = (s: string) => [...s][0];
    for (const pick of [
      (t: typeof ko) => t.repl.compactDone,
      (t: typeof ko) => t.repl.compactFailed("x"),
      (t: typeof ko) => t.repl.compactFailed(undefined),
      (t: typeof ko) => t.repl.compactSkipped("x"),
      (t: typeof ko) => t.repl.compactUnresolved("x"),
    ]) {
      expect(pick(ko).startsWith("[compact] ")).toBe(true);
      expect(pick(en).startsWith("[compact] ")).toBe(true);
    }
    expect(lead(en.missed.header(1, 0))).toBe(lead(ko.missed.header(1, 0)));
    expect(lead(en.status.cronRunning)).toBe(lead(ko.status.cronRunning));
    expect(lead(en.status.cronIn(3))).toBe(lead(ko.status.cronIn(3)));
    expect(lead(en.skillPicker.pendingMark)).toBe(lead(ko.skillPicker.pendingMark));
    expect(lead(en.skillPicker.approvalMark)).toBe(lead(ko.skillPicker.approvalMark));
    expect(lead(ko.skillPicker.approvalMark)).toBe("⚠");
    expect(en.connection.gaveUpStderr.startsWith("[sponge] ")).toBe(true);
    expect(ko.connection.gaveUpStderr.startsWith("[sponge] ")).toBe(true);
  });

  it("/help 의 단축키 줄은 두 언어에서 설명 열이 같은 자리에서 시작한다", () => {
    for (const locale of ["ko", "en"] as const) {
      const { shortcutEnter, shortcutShell } = cliText(locale).slash;
      expect(shortcutEnter.indexOf("—")).toBe(16);
      // 한국어 줄은 폭 넓은 글자가 섞여 글자 수 기준 위치가 다르다 — 영어만 글자 수로 맞춘다.
      if (locale === "en") expect(shortcutShell.indexOf("—")).toBe(16);
    }
  });

  it("F-T1 T-1158 잘린 본문의 'N줄 더' 는 숫자를 담고 복수형을 따른다", () => {
    for (const locale of ["ko", "en"] as const) {
      const { moreLines } = cliText(locale).confirm;
      expect(moreLines(1)).toContain("1");
      expect(moreLines(5)).toContain("5");
      expect(moreLines(5)).not.toContain("{{");
      expect(moreLines(1)).not.toBe(moreLines(5));
    }
    expect(cliText("en").confirm.moreLines(1)).toBe("… 1 more line");
    expect(cliText("en").confirm.moreLines(5)).toBe("… 5 more lines");
    expect(cliText("ko").confirm.moreLines(5)).toBe("… 5줄 더");
  });

  it("T1 T-1163 피커 '위·아래 N개' 줄은 두 수를 담고, 세 피커가 같은 문구다", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = cliText(locale);
      const lines = [text.skillPicker.more(3, 12), text.sessionPicker.more(3, 12), text.modelPicker.more(3, 12)];
      for (const line of lines) {
        expect(line).toContain("3");
        expect(line).toContain("12");
        expect(line).not.toContain("{{");
      }
      expect(new Set(lines).size).toBe(1);
    }
  });

  it("T1945-C1 점검 창 시간 초과 줄", () => {
    expect(cliText("ko").repl.skipDryRunTimedOut).toBe("⌛ 답이 없어 사전 점검을 하고 진행합니다.");
    expect(cliText("en").repl.skipDryRunTimedOut).toBe("⌛ No answer in time — running the pre-check and going ahead.");
  });

  it("T2 T-1163 영어 피커 '위·아래' 줄에 한글이 없다", () => {
    expect(cliText("en").skillPicker.more(3, 12)).not.toMatch(HANGUL);
  });

  it("T-1752 NL-24 더 새 줄 안내 — 수가 채워지고 ko·en 이 다르며 영어는 단복수, 0 이면 줄 없음", () => {
    const ko = cliText("ko").restoredNewerLines;
    const en = cliText("en").restoredNewerLines;
    expect(ko(1)).toBe("새 버전 sponge 에서 쓴 줄 1개는 이 버전에서 보이지 않습니다 — 새 버전으로 올리면 다시 보입니다. 이 버전에서 대화가 압축되면 그 줄은 새 버전에서도 대화에 돌아오지 않습니다.");
    expect(ko(5)).toBe("새 버전 sponge 에서 쓴 줄 5개는 이 버전에서 보이지 않습니다 — 새 버전으로 올리면 다시 보입니다. 이 버전에서 대화가 압축되면 그 줄은 새 버전에서도 대화에 돌아오지 않습니다.");
    expect(en(1)).toBe("1 line written by a newer sponge is not shown in this version — upgrade sponge to see it again. If this version compacts the conversation, it will not come back even after upgrading.");
    expect(en(5)).toBe("5 lines written by a newer sponge are not shown in this version — upgrade sponge to see them again. If this version compacts the conversation, they will not come back even after upgrading.");
    for (const line of [ko(5), en(5)]) expect(line).not.toContain("{{");
    expect(en(5)).not.toMatch(HANGUL);
    expect(ko(0)).toBeUndefined();
    expect(en(0)).toBeUndefined();
  });
});
