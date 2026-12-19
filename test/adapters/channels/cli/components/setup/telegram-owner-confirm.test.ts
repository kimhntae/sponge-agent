/**
 * owner 확인 화면과 기다림 화면의 글 (T-1806, PM-31). 화면은 ANSI 를 지우기 전의 글자로 본다 — 이름에 든 제어 문자가
 * 그대로 나오면 여기서 보인다. 색은 끄고 그리므로 우리가 쓰는 제어 문자는 없다.
 */
import React from "react";
import { renderToString } from "ink";
import { describe, expect, it } from "vitest";
import { TelegramClaimStep, type ClaimView } from "../../../../../../src/adapters/channels/cli/components/setup/TelegramClaimStep.js";
import { TelegramOwnerConfirm } from "../../../../../../src/adapters/channels/cli/components/setup/TelegramOwnerConfirm.js";
import { setupText } from "../../../../../../src/adapters/channels/cli/components/setup/setup-text.js";
import { LOCALE_CODES } from "../../../../../../src/contracts/config/locale.js";
import { displayName, shownUsername } from "../../../../../../src/core/setup/owner-claim.js";
import { HANGUL } from "../../../../../helpers/copy-leaves.js";

const noop = () => {};
const ID = 7_123_456_789;

function confirmScreen(over: {
  locale?: (typeof LOCALE_CODES)[number];
  username?: string;
  name?: string;
  savedOwnerId?: number;
  stopFailed?: boolean;
}): string {
  const username = shownUsername(over.username);
  return renderToString(
    React.createElement(TelegramOwnerConfirm, {
      candidate: { id: ID, ...(username !== undefined ? { username } : {}), name: displayName(over.name ?? "Person", undefined) },
      ...(over.savedOwnerId !== undefined ? { savedOwnerId: over.savedOwnerId } : {}),
      stopFailed: over.stopFailed ?? false,
      onYes: noop,
      onNo: noop,
      onPrev: noop,
      text: setupText(over.locale ?? "ko"),
    }),
    { columns: 100 },
  );
}

describe.each(LOCALE_CODES)("확인 화면 (%s)", (locale) => {
  const text = setupText(locale).claim.confirm;

  it("F3 PM-31 ID, username, 이름을 이 순서로 한 줄씩 보인다", () => {
    const lines = confirmScreen({ locale, username: "minsu_example" }).split("\n");
    const at = lines.findIndex((line) => line.includes(text.idLabel));
    expect(lines[at]).toMatch(new RegExp(`^${text.idLabel} +${ID}$`));
    expect(lines[at + 1]).toMatch(new RegExp(`^${text.usernameLabel} +@minsu_example$`));
    expect(lines[at + 2]).toMatch(new RegExp(`^${text.nameLabel} +"Person"$`));
  });

  it.each([
    [undefined, false],
    ["a".repeat(64), true],
    ["a".repeat(65), false],
    ["a-b", false],
  ])("F3 PM-31 username %s 은 모양이 맞을 때만 보인다", (username, shown) => {
    const line = confirmScreen({ locale, ...(username !== undefined ? { username } : {}) })
      .split("\n")
      .find((l) => l.includes(text.usernameLabel));
    expect(line).toContain(shown ? `@${username}` : text.noUsername);
    if (!shown) expect(line).not.toContain("@");
  });

  it("F3 PM-31 이름의 숨은 글자는 화면에 나오지 않고, 바꿨다고 알린다", () => {
    const out = confirmScreen({ locale, name: "Min\u001B[2J\u202Eabc\u2066\u200B" });
    expect(out).not.toMatch(/[\u001B\u202E\u2066\u200B]/);
    expect(out).toContain('"Min�[2J�abc��"');
    expect(out).toContain(text.nameChanged);
    expect(confirmScreen({ locale })).not.toContain(text.nameChanged);
  });

  it("F3 PM-31 이름이 다른 줄을 흉내 내도 이름은 한 줄이고 ID 줄은 진짜 ID 하나다", () => {
    const lines = confirmScreen({ locale, name: `x\n${text.idLabel}  999` }).split("\n");
    expect(lines.filter((line) => line.startsWith(text.idLabel))).toEqual([expect.stringContaining(String(ID))]);
    expect(lines.filter((line) => line.includes("999"))).toEqual([expect.stringMatching(new RegExp(`^${text.nameLabel}`))]);
  });

  it("F3 PM-31 저장된 owner 가 있으면 같은 ID 인지, 바뀌는지 알린다", () => {
    expect(confirmScreen({ locale, savedOwnerId: ID })).toContain(text.sameOwner);
    const other = confirmScreen({ locale, savedOwnerId: 4242 });
    expect(other).toContain(text.ownerChanges(4242));
    expect(other).not.toContain(text.sameOwner);
    const none = confirmScreen({ locale });
    expect(none).not.toContain(text.sameOwner);
    expect(none).not.toContain("4242");
  });

  it("F3 PM-31 처음에는 아니요가 골라져 있고, 멈추지 못했을 때만 한 줄을 더 보인다", () => {
    const out = confirmScreen({ locale });
    expect(out).toContain(`> (●) ${text.no}`);
    expect(out).toContain(`  ( ) ${text.yes}`);
    expect(out).not.toContain(text.stopFailed);
    expect(confirmScreen({ locale, stopFailed: true }).replace(/\s+/g, " ")).toContain(text.stopFailed);
  });

  it("F3 PM-31 화면의 글은 고른 언어로 나온다", () => {
    const views: ClaimView[] = [
      { kind: "checking" },
      { kind: "backlog", count: 3 },
      { kind: "waiting", username: "my_sponge_bot", code: "K7QF2MSX" },
      { kind: "failed", message: "ERR" },
    ];
    const frames = [
      confirmScreen({ locale, name: "\u001B", savedOwnerId: 4242, stopFailed: true }),
      confirmScreen({ locale, savedOwnerId: ID }),
      ...views.flatMap((view) =>
        (["first", "rejected", "retried"] as const).map((round) =>
          renderToString(
            React.createElement(TelegramClaimStep, {
              view,
              round,
              gatewayPaused: true,
              onContinue: noop,
              onPrev: noop,
              text: setupText(locale),
            }),
            { columns: 100 },
          ),
        ),
      ),
    ];
    for (const frame of frames) expect(HANGUL.test(frame)).toBe(locale === "ko");
  });
});
