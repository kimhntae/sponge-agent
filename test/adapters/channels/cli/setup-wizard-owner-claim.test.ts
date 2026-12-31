/**
 * 설치 화면의 owner 확인 — 실제 `WizardApp` 과 grammy 를 루프백 가짜 서버에 붙여, 화면과 설정 파일로 본다 (PM-31, T-1806).
 *
 * "확인 화면이 없다" 에는 짝이 있다. 안 되는 글의 처리가 끝난 것(`handled`)을 본 뒤, 같은 시도에 맞는 글을 1:1 로 보내
 * 확인 화면이 나오는 것까지 본다. 그래서 받는 길이 막혀서 통과하는 일이 없다. 파일에는 다른 owner 를 미리 저장해 둔다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { TelegramClaimBot } from "../../../../src/adapters/channels/cli/telegram-claim.js";
import { createClaimGatewayHold } from "../../../../src/adapters/channels/cli/claim-gateway-hold.js";
import type { OwnerClaimPause } from "../../../../src/core/setup/run-mode.js";
import { FAKE_TOKEN, TELEGRAM_ERRORS, type FakeUser } from "../../../helpers/fake-telegram-api.js";
import { HANGUL } from "../../../helpers/copy-leaves.js";
import {
  CTRL_C,
  DOWN,
  ENTER,
  ENTER_TWICE,
  ESC,
  SAVED_OWNER,
  UP,
  nthCode,
  startClaimWizard,
  type ClaimWizard,
} from "../../../helpers/owner-claim-wizard.js";

const ME: FakeUser = { chatId: 7_123_456_789 };
const STRANGER: FakeUser = { chatId: 5151 };

/** 안 되는 글이 처리된 뒤에도 확인 화면이 없다. 이어서 같은 시도에 맞는 글을 보내면 확인 화면이 나온다. */
async function expectIgnoredThenAccepted(wizard: ClaimWizard, ignored: readonly number[], code: string, before: string) {
  for (const updateId of ignored) await wizard.api.handled(updateId);
  expect(wizard.onConfirmScreen()).toBe(false);
  expect(wizard.api.isPolling()).toBe(true);
  expect(wizard.file()).toBe(before);
  wizard.api.say(ME, code);
  await wizard.see(wizard.text.claim.confirm.question);
  expect(wizard.frame()).toContain(String(ME.chatId));
  expect(wizard.file()).toBe(before);
}

/** 확인 화면에서 "네" 를 고른다. */
async function chooseYes(wizard: ClaimWizard) {
  await wizard.see(`> (●) ${wizard.text.claim.confirm.no}`);
  wizard.press(DOWN);
  await wizard.see(`> (●) ${wizard.text.claim.confirm.yes}`);
  wizard.press(ENTER);
  await wizard.see(wizard.text.runMode.title);
}

async function toReview(wizard: ClaimWizard) {
  wizard.press(ENTER);
  await wizard.see(wizard.text.secretPlace.title);
  wizard.press(ENTER);
  await wizard.see(wizard.text.review.hint);
}

describe("PM-31 설치 화면은 확인한 사람만 Telegram 소유자로 정한다", () => {
  it("PM-31 P1 설치 전에 쌓인 글은 쓰지 않는다 — 코드 없는 글, 이번 코드를 넣은 그룹 글, 예전 코드", async () => {
    const queued: number[] = [];
    const wizard = await startClaimWizard({
      before: (api) => {
        queued.push(api.say(STRANGER, "안녕하세요").updateId);
        queued.push(api.say({ chatId: -100, fromId: STRANGER.chatId, chatType: "supergroup" }, nthCode(1)).updateId);
        queued.push(api.say(STRANGER, nthCode(200)).updateId);
      },
    });
    const before = wizard.file();
    const code = await wizard.toFirstCode();
    await expectIgnoredThenAccepted(wizard, queued, code, before);
    // 밀린 글을 지우지 않는다 — 버리라고 하지 않고 보통의 폴링으로 지나간다.
    expect(wizard.api.payloads("deleteWebhook").every((p) => p["drop_pending_updates"] !== true)).toBe(true);
  });

  it("PM-31 P2 기다리는 중에 온 코드 없는 1:1 글은 쓰지 않는다", async () => {
    const wizard = await startClaimWizard();
    const before = wizard.file();
    const code = await wizard.toFirstCode();
    await expectIgnoredThenAccepted(wizard, [wizard.api.say(STRANGER, "안녕하세요").updateId], code, before);
  });

  it("PM-31 P3 예전 코드는 쓰지 않는다 — 아니요, 오류 뒤 다시 시도, Esc 로 다시 들어온 뒤", async () => {
    const wizard = await startClaimWizard();
    const before = wizard.file();
    // 아니요
    wizard.api.say(STRANGER, await wizard.toFirstCode());
    await wizard.see(wizard.text.claim.confirm.question);
    wizard.press(ENTER);
    const second = await wizard.waitForCode(2);
    expect(wizard.frame()).toContain(wizard.text.claim.rejected);
    await wizard.api.handled(wizard.api.say(STRANGER, nthCode(1)).updateId);
    expect(wizard.onConfirmScreen()).toBe(false);
    // 오류 뒤 다시 시도
    wizard.api.fail("getUpdates", { with: TELEGRAM_ERRORS.conflict, times: 1 });
    wizard.api.endPoll();
    await wizard.see(wizard.text.claim.retryHint);
    expect(wizard.frame()).not.toContain(wizard.text.claim.rejected);
    wizard.press(ENTER);
    await wizard.waitForCode(3);
    expect(wizard.frame()).toContain(wizard.text.claim.waitingAgain);
    await wizard.api.handled(wizard.api.say(STRANGER, second).updateId);
    expect(wizard.onConfirmScreen()).toBe(false);
    // Esc 로 나갔다 다시 들어옴
    wizard.press(ESC);
    await wizard.see(wizard.text.channel.title);
    wizard.press(ENTER);
    const fourth = await wizard.waitForCode(4);
    await expectIgnoredThenAccepted(wizard, [wizard.api.say(STRANGER, nthCode(3)).updateId], fourth, before);
  });

  it("PM-31 P4 그룹에 보낸 새 코드, 고친 글, 전달한 글은 쓰지 않는다", async () => {
    const wizard = await startClaimWizard();
    const before = wizard.file();
    const code = await wizard.toFirstCode();
    const ignored = [
      wizard.api.say({ chatId: -10, fromId: STRANGER.chatId, chatType: "group" }, code),
      wizard.api.say({ chatId: -100, fromId: STRANGER.chatId, chatType: "supergroup" }, code),
      wizard.api.editFromUser(STRANGER, code),
      wizard.api.sendFromUser(STRANGER, { text: code, forward_origin: { type: "hidden_user", date: 1, sender_user_name: "x" } }),
    ].map((sent) => sent.updateId);
    await expectIgnoredThenAccepted(wizard, ignored, code, before);
  });

  it("PM-31 P5 새 코드를 보낸 뒤 아니요를 고르면 소유자가 그대로다", async () => {
    const wizard = await startClaimWizard();
    const before = wizard.file();
    wizard.api.say(ME, await wizard.toFirstCode());
    await wizard.see(wizard.text.claim.confirm.question);
    wizard.press(ENTER);
    await wizard.waitForCode(2);
    wizard.press(CTRL_C);
    await vi.waitFor(() => expect(wizard.onAbort).toHaveBeenCalled());
    await wizard.leave();
    expect(wizard.file()).toBe(before);
    expect(wizard.apply).not.toHaveBeenCalled();
  });

  it("PM-31 P6 아니요 뒤 다음 코드로 네를 고르고 검토 화면에서 저장해야 소유자가 바뀐다", async () => {
    for (const save of [false, true]) {
      const wizard = await startClaimWizard();
      const before = wizard.file();
      wizard.api.say(STRANGER, await wizard.toFirstCode());
      await wizard.see(wizard.text.claim.confirm.question);
      wizard.press(ENTER);
      const code = await wizard.waitForCode(2);
      wizard.api.sendFromUser(ME, {
        text: `/start ${code}`,
        from: { id: ME.chatId, is_bot: false, first_name: "Zebra", username: "zebra_user" },
      });
      await wizard.see("@zebra_user");
      await chooseYes(wizard);
      expect(wizard.file()).toBe(before);
      await toReview(wizard);
      expect(wizard.frame()).toContain(`(owner ID ${ME.chatId})`);
      expect(wizard.file()).toBe(before);
      if (!save) {
        wizard.press(CTRL_C);
        await wizard.leave();
        expect(wizard.file()).toBe(before);
        continue;
      }
      wizard.press(ENTER);
      await vi.waitFor(() => expect(wizard.apply).toHaveBeenCalledTimes(1));
      expect(wizard.savedTelegram()).toEqual({ enabled: true, ownerId: ME.chatId });
    expect(await wizard.stored.read("telegram.bot-token")).toEqual({ kind: "found", value: FAKE_TOKEN });
      for (const trace of ["Zebra", "zebra_user", code, nthCode(1), String(STRANGER.chatId), "ownerConfirmed"]) {
        expect(wizard.file()).not.toContain(trace);
      }
    }
  });

  it("P7 PM-31 확인하지 않은 사람·이름·코드는 데이터 폴더의 파일에도 콘솔에도 남지 않는다", async () => {
    const printed: string[] = [];
    const spies = [process.stdout, process.stderr].map((stream) =>
      vi.spyOn(stream, "write").mockImplementation((chunk) => {
        printed.push(String(chunk));
        return true;
      }),
    );
    let collected: string;
    let dir: string;
    try {
      process.stderr.write("capture-marker\n");
      const wizard = await startClaimWizard();
      dir = wizard.dir;
      const code = await wizard.toFirstCode();
      wizard.api.sendFromUser(STRANGER, {
        text: code,
        from: { id: STRANGER.chatId, is_bot: false, first_name: "Quokka", username: "quokka_user" },
      });
      await wizard.see("@quokka_user");
      wizard.press(ENTER);
      wizard.api.sendFromUser(STRANGER, {
        text: await wizard.waitForCode(2),
        from: { id: STRANGER.chatId, is_bot: false, first_name: "Quokka", username: "quokka_user" },
      });
      await wizard.see("@quokka_user");
      await chooseYes(wizard);
      wizard.press(CTRL_C);
      await wizard.leave();
      collected = printed.join("");
      for (const name of fs.readdirSync(dir, { recursive: true, encoding: "utf8" })) {
        const file = path.join(dir, name);
        if (fs.statSync(file).isFile()) collected += `\n[${name}]\n${fs.readFileSync(file, "utf8")}`;
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    // 모은 것이 비어 있어서 통과하지 않는다.
    expect(collected).toContain("capture-marker");
    expect(collected).toContain("[sponge.config.json]");
    expect(collected).toContain(String(SAVED_OWNER));
    for (const trace of ["Quokka", "quokka_user", String(STRANGER.chatId), nthCode(1), nthCode(2), FAKE_TOKEN]) {
      expect(collected, trace).not.toContain(trace);
    }
  });
});

describe("확인 화면 (T-1806)", () => {
  it("F1 PM-31 바로 누른 Enter 는 아니요이고, 다음 후보에서도 다시 아니요에서 시작한다", async () => {
    const wizard = await startClaimWizard();
    const before = wizard.file();
    wizard.api.say(ME, await wizard.toFirstCode());
    await wizard.see(`> (●) ${wizard.text.claim.confirm.no}`);
    wizard.press(DOWN);
    await wizard.see(`> (●) ${wizard.text.claim.confirm.yes}`);
    wizard.press(UP);
    await wizard.see(`> (●) ${wizard.text.claim.confirm.no}`);
    wizard.press(ENTER);
    wizard.api.say(ME, await wizard.waitForCode(2));
    await wizard.see(`> (●) ${wizard.text.claim.confirm.no}`);
    wizard.press(ENTER);
    await wizard.waitForCode(3);
    expect(wizard.file()).toBe(before);
  });

  it("F2 PM-31 아니요·오류에서 Enter 를 두 번 눌러도 새 시도는 하나이고, 난수는 시도마다 5바이트씩 한 번 읽는다", async () => {
    const wizard = await startClaimWizard();
    wizard.api.say(ME, await wizard.toFirstCode());
    await wizard.see(wizard.text.claim.confirm.question);
    wizard.press(ENTER_TWICE);
    await wizard.waitForCode(2);
    expect(wizard.random.sizes).toEqual([5, 5]);
    wizard.api.fail("getUpdates", { with: TELEGRAM_ERRORS.conflict, times: 1 });
    wizard.api.endPoll();
    await wizard.see(wizard.text.claim.retryHint);
    wizard.press(ENTER_TWICE);
    await wizard.waitForCode(3);
    expect(wizard.random.sizes).toEqual([5, 5, 5]);
    expect(wizard.createClaimBot).toHaveBeenCalledTimes(3);
  });

  it("F4 PM-31 확인한 뒤 실행 방식에서 Esc 를 누르면 확인을 버리고 새 코드로 다시 확인한다", async () => {
    const wizard = await startClaimWizard({ telegram: { enabled: true, botToken: FAKE_TOKEN } });
    const before = wizard.file();
    await wizard.toChannel();
    wizard.press(ENTER);
    wizard.api.say(STRANGER, await wizard.waitForCode(1));
    await wizard.see(wizard.text.claim.confirm.question);
    await chooseYes(wizard);
    wizard.press(ESC);
    await wizard.waitForCode(2);
    // 토큰을 그대로 두고 채널 단계를 다시 지나도 버린 사람으로 건너뛰지 않는다.
    wizard.press(ESC);
    await wizard.see(wizard.text.channel.title);
    wizard.press(ENTER);
    wizard.api.say(ME, await wizard.waitForCode(3));
    await wizard.see(wizard.text.claim.confirm.question);
    expect(wizard.file()).toBe(before);
    await chooseYes(wizard);
    await toReview(wizard);
    expect(wizard.frame()).toContain(`(owner ID ${ME.chatId})`);
    wizard.press(ENTER);
    await vi.waitFor(() => expect(wizard.apply).toHaveBeenCalledTimes(1));
    expect(wizard.savedTelegram()).toEqual({ enabled: true, ownerId: ME.chatId });
    expect(await wizard.stored.read("telegram.bot-token")).toEqual({ kind: "found", value: FAKE_TOKEN });
  });

  it("F5 PM-31 T-1847 W7 기다리는 화면의 링크와 코드는 같은 코드이고, 확인 동안 Gateway 를 멈췄을 때만 그 안내가 있다", async () => {
    for (const stopped of [false, true]) {
      const wizard = await startClaimWizard({
        gatewayRunning: stopped,
        claimPort: { pauseForOwnerClaim: async () => (stopped ? { status: "stopped", pid: 77 } : { status: "not-running" }) },
      });
      const code = await wizard.toFirstCode();
      expect(wizard.frame()).toContain(`https://t.me/my_sponge_bot?start=${code}`);
      expect(wizard.frame()).toContain(`${code.slice(0, 4)}-${code.slice(4)}`);
      expect(wizard.frame().includes(wizard.text.claim.gatewayPaused)).toBe(stopped);
      expect(wizard.frame()).not.toContain("gateway stop");
      await wizard.leave();
    }
  });

  it("C6 PM-31 저장된 토큰을 두고 owner 만 확인해도, 떠 있는 Gateway 는 묻지 않고 재시작한다", async () => {
    const wizard = await startClaimWizard({ telegram: { enabled: true, botToken: FAKE_TOKEN }, gatewayRunning: true });
    await wizard.toChannel();
    wizard.press(ENTER);
    wizard.api.say(ME, await wizard.waitForCode(1));
    await wizard.see(wizard.text.claim.confirm.question);
    await chooseYes(wizard);
    // 세션 방식을 고르면 떠 있는 Gateway 의 재시작을 물을 조건이 된다.
    wizard.press(UP);
    await wizard.see(`(●) ${wizard.text.runMode.session.label}`);
    await toReview(wizard);
    wizard.press(ENTER);
    await vi.waitFor(() => expect(wizard.apply).toHaveBeenCalledWith({ mode: "session", restart: "restart" }));
  });
});

/** 붙잡아 두었다가 놓는 promise. */
function gate() {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open: () => open() };
}

describe("앞 시도가 끝난 다음에만 새로 시작한다 (T-1806)", () => {
  /** 첫 봇의 `stop()` 완료를 붙잡는다. 부르는 것은 바로 한다. */
  const holdFirstStop = (held: ReturnType<typeof gate>) => (bot: TelegramClaimBot, index: number) => {
    if (index !== 1) return bot;
    const stop = bot.stop.bind(bot);
    bot.stop = async () => {
      await Promise.all([stop(), held.opened]);
    };
    return bot;
  };

  it("E6 PM-31 아니요 뒤에는 앞의 stop() 이 끝날 때까지 새 봇도 요청도 없다", async () => {
    const held = gate();
    const wizard = await startClaimWizard({ wrapBot: holdFirstStop(held) });
    wizard.api.say(ME, await wizard.toFirstCode());
    await wizard.see(wizard.text.claim.confirm.question);
    wizard.press(ENTER);
    await wizard.see(wizard.text.claim.checkingBot);
    await wizard.api.until("앞 봇의 요청", () => !wizard.api.requests.some((r) => r.outcome === "pending"));
    const count = wizard.api.requests.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(wizard.api.requests).toHaveLength(count);
    expect(wizard.createClaimBot).toHaveBeenCalledTimes(1);
    held.open();
    await wizard.waitForCode(2);
    expect(wizard.createClaimBot).toHaveBeenCalledTimes(2);
  });

  it("E6 PM-31 오류 뒤 Esc 로 나갔다 다시 들어와도 기다리고, 기다리다 떠난 단계는 시작하지 않는다", async () => {
    const held = gate();
    const wizard = await startClaimWizard({ wrapBot: holdFirstStop(held) });
    await wizard.toFirstCode();
    wizard.api.fail("getUpdates", { with: "drop", times: 1 });
    wizard.api.endPoll();
    await wizard.see(wizard.text.claim.retryHint);
    for (let i = 0; i < 2; i += 1) {
      wizard.press(ESC);
      await wizard.see(wizard.text.channel.title);
      wizard.press(ENTER);
      await wizard.see(wizard.text.claim.checkingBot);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(wizard.createClaimBot).toHaveBeenCalledTimes(1);
    held.open();
    // 두 번 들어갔지만 화면에 남은 단계 하나만 시작한다.
    await wizard.waitForCode(2);
    expect(wizard.createClaimBot).toHaveBeenCalledTimes(2);
    expect(wizard.random.sizes).toEqual([5, 5]);
  });

  it("E6 PM-31 기다리는 중에 떠나면 앞의 것이 끝나도 아무것도 시작하지 않는다", async () => {
    const held = gate();
    const wizard = await startClaimWizard({ wrapBot: holdFirstStop(held) });
    wizard.api.say(ME, await wizard.toFirstCode());
    await wizard.see(wizard.text.claim.confirm.question);
    wizard.press(ENTER);
    await wizard.see(wizard.text.claim.checkingBot);
    wizard.press(ESC);
    await wizard.see(wizard.text.channel.title);
    held.open();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(wizard.createClaimBot).toHaveBeenCalledTimes(1);
    expect(wizard.random.sizes).toEqual([5]);
  });

  it("E3 PM-31 앞 시도에서 늦게 온 콜백은 새 시도의 화면을 바꾸지 않고 저장하지 않는다", async () => {
    type Handler = Parameters<TelegramClaimBot["on"]>[1];
    let lateMessage: Handler = () => {};
    let lateFailure: (message: string) => void = () => {};
    const wizard = await startClaimWizard({
      wrapBot: (bot, index) => {
        if (index !== 1) return bot;
        const on = bot.on.bind(bot);
        bot.on = (event, handler) => {
          lateMessage = handler;
          on(event, handler);
        };
        const onFailure = bot.onPollingFailure.bind(bot);
        bot.onPollingFailure = (listener) => {
          lateFailure = listener;
          onFailure(listener);
        };
        return bot;
      },
    });
    const before = wizard.file();
    const first = await wizard.toFirstCode();
    wizard.press(ESC);
    await wizard.see(wizard.text.channel.title);
    const late = { message: { from: { id: 5151, is_bot: false, first_name: "Late" }, chat: { id: 5151, type: "private" }, text: first } };
    // 떠난 단계에 온 것
    lateMessage(late);
    lateFailure("LATE-FAILURE");
    wizard.press(ENTER);
    const second = await wizard.waitForCode(2);
    // 새 시도 중에 온 것
    lateMessage(late);
    lateFailure("LATE-FAILURE");
    wizard.api.say(ME, second);
    await wizard.see(wizard.text.claim.confirm.question);
    expect(wizard.raw()).not.toContain("LATE-FAILURE");
    expect(wizard.raw()).not.toContain('"Late"');
    expect(wizard.file()).toBe(before);
  });
});

describe("저장값은 비교와 안내에만 쓴다 — 밀린 글 (T-1806)", () => {
  const polled = (wizard: ClaimWizard) => wizard.api.calls("deleteWebhook").length + wizard.api.calls("getUpdates").length;
  const backlog = (api: { say: (user: FakeUser, text: string) => unknown }) => {
    for (const text of ["하나", "둘", "셋"]) api.say(STRANGER, text);
  };

  describe.each([
    ["켠", true],
    ["끈", false],
  ])("%s 설정에 같은 토큰을 다시 넣음", (_name, enabled) => {
    const telegram = { enabled, botToken: ` ${FAKE_TOKEN} `, ownerId: SAVED_OWNER };

    it("G3 PM-31 밀린 글이 있으면 개수를 보이고, Enter 를 누른 뒤에만 폴링한다", async () => {
      const wizard = await startClaimWizard({ telegram, before: backlog });
      const before = wizard.file();
      await wizard.toChannel();
      if (!enabled) expect(wizard.frame()).toContain("[ ] Telegram");
      await wizard.enterToken();
      await wizard.see(wizard.text.claim.backlog(3));
      expect(polled(wizard)).toBe(0);
      expect(wizard.random.sizes).toEqual([]);
      wizard.press(ENTER);
      const code = await wizard.waitForCode(1);
      expect(wizard.frame()).toContain(wizard.text.claim.waiting);
      // 코드와 확인 없이는 저장되지 않고, 확인 화면은 지금 소유자를 알려 준다.
      wizard.api.say(ME, code);
      await wizard.see(wizard.text.claim.confirm.ownerChanges(SAVED_OWNER));
      expect(wizard.file()).toBe(before);
    });

    it("G3 PM-31 밀린 글이 0개면 묻지 않고, 본인이면 같은 ID 라고 알려 준다", async () => {
      const wizard = await startClaimWizard({ telegram });
      const before = wizard.file();
      await wizard.toChannel();
      await wizard.enterToken();
      wizard.api.say({ chatId: SAVED_OWNER }, await wizard.waitForCode(1));
      await wizard.see(wizard.text.claim.confirm.sameOwner);
      expect(wizard.api.calls("getWebhookInfo")).toHaveLength(1);
      expect(wizard.file()).toBe(before);
    });

    it("G5 PM-31 조회가 실패하면 폴링하지 않고, 다시 시도하면 다시 조회한다", async () => {
      const wizard = await startClaimWizard({
        telegram,
        before: (api) => {
          backlog(api);
          api.fail("getWebhookInfo", { with: "drop", times: 1 });
          api.fail("getWebhookInfo", { with: TELEGRAM_ERRORS.unauthorized, times: 1 });
        },
      });
      const before = wizard.file();
      await wizard.toChannel();
      await wizard.enterToken();
      await wizard.see("Network request for 'getWebhookInfo' failed!");
      wizard.press(ENTER);
      await wizard.see("Call to 'getWebhookInfo' failed! (401: Unauthorized)");
      expect(polled(wizard)).toBe(0);
      wizard.press(ENTER);
      await wizard.see(wizard.text.claim.backlog(3));
      expect(polled(wizard)).toBe(0);
      expect(wizard.api.calls("getWebhookInfo")).toHaveLength(3);
      expect(wizard.file()).toBe(before);
      expect(wizard.raw()).not.toContain(`bot${FAKE_TOKEN}`);
    });
  });

  it.each([[{}], [{ pending_update_count: "3" }], [{ pending_update_count: -1 }], [null]])(
    "G5 PM-31 개수의 모양이 틀린 답 %j 은 0개가 아니라 실패다",
    async (result) => {
      const wizard = await startClaimWizard({
        telegram: { enabled: true, botToken: FAKE_TOKEN, ownerId: SAVED_OWNER },
        before: (api) => api.setWebhookInfo(result),
      });
      await wizard.toChannel();
      await wizard.enterToken();
      await wizard.see(wizard.text.claim.retryHint);
      expect(polled(wizard)).toBe(0);
    },
  );

  it.each<[string, Record<string, unknown>]>([
    ["다른 토큰", { enabled: true, botToken: "1:OTHER-FAKE", ownerId: SAVED_OWNER }],
    ["끈 설정의 다른 토큰", { enabled: false, botToken: "1:OTHER-FAKE", ownerId: SAVED_OWNER }],
    ["저장된 토큰 없음", { enabled: false, ownerId: SAVED_OWNER }],
    ["모양이 틀린 토큰", { enabled: false, botToken: 7, ownerId: SAVED_OWNER }],
    ["저장된 owner 없음", { enabled: true, botToken: FAKE_TOKEN }],
    ["모양이 틀린 owner", { enabled: true, botToken: FAKE_TOKEN, ownerId: "4242" }],
  ])("G4 PM-31 %s 이면 밀린 글을 조회하지 않고, 저장된 owner 가 있을 때만 지금 소유자를 알려 준다", async (_name, telegram) => {
    const wizard = await startClaimWizard({ telegram, before: backlog });
    const before = wizard.file();
    await wizard.toChannel();
    await wizard.enterToken();
    wizard.api.say(ME, await wizard.waitForCode(1));
    await wizard.see(wizard.text.claim.confirm.question);
    expect(wizard.api.calls("getWebhookInfo")).toEqual([]);
    expect(wizard.frame().includes(wizard.text.claim.confirm.ownerChanges(SAVED_OWNER))).toBe(telegram["ownerId"] === SAVED_OWNER);
    expect(wizard.file()).toBe(before);
  });

  it("G2 PM-31 끈 설정은 화면을 채우지 않고, 확인하지 않고 나가면 그대로이며, 다시 열어 확인한 사람만 저장한다", async () => {
    const first = await startClaimWizard({ telegram: { enabled: false, botToken: FAKE_TOKEN, ownerId: SAVED_OWNER } });
    const before = first.file();
    await first.toChannel();
    expect(first.frame()).toContain("[ ] Telegram");
    await first.enterToken();
    await first.waitForCode(1);
    first.press(CTRL_C);
    await first.leave();
    expect(first.file()).toBe(before);

    const second = await startClaimWizard({ reuse: { api: first.api, dir: first.dir } });
    await second.toChannel();
    await second.enterToken();
    second.api.say(ME, await second.waitForCode(1));
    await second.see(second.text.claim.confirm.ownerChanges(SAVED_OWNER));
    await chooseYes(second);
    await toReview(second);
    second.press(ENTER);
    await vi.waitFor(() => expect(second.apply).toHaveBeenCalledTimes(1));
    expect(second.savedTelegram()).toEqual({ enabled: true, ownerId: ME.chatId });
    expect(await second.stored.read("telegram.bot-token")).toEqual({ kind: "found", value: FAKE_TOKEN });
    await second.leave();
  });

  it("G6 PM-31 같은 진입에서는 다시 조회하지 않고, 다시 들어오면 조회하며, 안내에서 나가면 폴링하지 않는다", async () => {
    const telegram = { enabled: true, botToken: FAKE_TOKEN, ownerId: SAVED_OWNER };
    for (const queued of [false, true]) {
      const wizard = await startClaimWizard({ telegram, before: (api) => (queued ? backlog(api) : undefined) });
      const queries = () => wizard.api.calls("getWebhookInfo").length;
      await wizard.toChannel();
      await wizard.enterToken();
      if (queued) {
        // 안내에서 나갔다 다시 들어오면 다시 묻는다. Enter 를 두 번 눌러도 시도는 하나다.
        await wizard.see(wizard.text.claim.backlog(3));
        wizard.press(ESC);
        await wizard.see(wizard.text.channel.title);
        expect(polled(wizard)).toBe(0);
        wizard.press(ENTER);
        await wizard.see(wizard.text.claim.backlog(3));
        wizard.press(ENTER_TWICE);
      }
      const once = queued ? 2 : 1;
      wizard.api.say(ME, await wizard.waitForCode(1));
      await wizard.see(wizard.text.claim.confirm.question);
      wizard.press(ENTER);
      await wizard.waitForCode(2);
      wizard.api.fail("getUpdates", { with: "drop", times: 1 });
      wizard.api.endPoll();
      await wizard.see(wizard.text.claim.retryHint);
      wizard.press(ENTER);
      await wizard.waitForCode(3);
      expect(queries()).toBe(once);
      expect(wizard.random.sizes).toEqual([5, 5, 5]);
      wizard.press(ESC);
      await wizard.see(wizard.text.channel.title);
      wizard.press(ENTER);
      await wizard.waitForCode(4);
      expect(queries()).toBe(once + 1);
      await wizard.leave();
    }
  });
});

describe("owner 확인 동안 떠 있는 Gateway 를 내리고, 끝나면 다시 켠다 (T-1847)", () => {
  /** 포트의 owner 확인 쪽 가짜 — 호출을 순서대로 적는다. pause 는 `held` 가 열릴 때까지 붙잡을 수 있다. */
  function claimPort(results: OwnerClaimPause[] = [{ status: "stopped", pid: 77 }], held?: ReturnType<typeof gate>) {
    const log: string[] = [];
    let index = 0;
    const pauseForOwnerClaim = vi.fn(async (): Promise<OwnerClaimPause> => {
      log.push("pause");
      if (held) await held.opened;
      const result = results[Math.min(index, results.length - 1)] ?? { status: "not-running" };
      index += 1;
      return result;
    });
    const resumeAfterOwnerClaim = vi.fn(async () => {
      log.push("resume");
    });
    return { log, port: { pauseForOwnerClaim, resumeAfterOwnerClaim } };
  }
  /** 봇의 `stop()` 이 끝난 것을 로그에 적는다. */
  const logStops = (log: string[]) => (bot: TelegramClaimBot) => {
    const stop = bot.stop.bind(bot);
    bot.stop = async () => {
      await stop();
      log.push("bot-stopped");
    };
    return bot;
  };

  it("W1 T-1847 Gateway 를 내리기 전에는 봇도 밀린 글 조회도 폴링도 없다", async () => {
    const held = gate();
    const c = claimPort([{ status: "stopped", pid: 77 }], held);
    const wizard = await startClaimWizard({
      telegram: { enabled: true, botToken: FAKE_TOKEN, ownerId: SAVED_OWNER },
      claimPort: c.port,
    });
    await wizard.toChannel();
    await wizard.enterToken();
    await vi.waitFor(() => expect(c.port.pauseForOwnerClaim).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(wizard.createClaimBot).not.toHaveBeenCalled();
    expect(wizard.api.calls("getWebhookInfo")).toHaveLength(0);
    expect(wizard.api.calls("getUpdates")).toHaveLength(0);
    held.open();
    await wizard.waitForCode(1);
    expect(wizard.api.calls("getWebhookInfo")).toHaveLength(1);
  });

  it("W2 T-1847 T-1855 Gateway 가 멈추지 않으면 연결 실패가 아니라 그 머리와 이유를 보이고 폴링하지 않으며, 다시 시도하면 다시 내린다", async () => {
    const c = claimPort([{ status: "stuck", pid: 77, detail: "멈추지 않는 Gateway" }, { status: "stopped", pid: 77 }]);
    const wizard = await startClaimWizard({ claimPort: c.port });
    await wizard.toChannel();
    await wizard.enterToken();
    await wizard.see(wizard.text.claim.gatewayStuck("멈추지 않는 Gateway"));
    await wizard.see(wizard.text.claim.retryHint);
    expect(wizard.frame()).not.toContain(wizard.text.claim.failed(""));
    expect(wizard.createClaimBot).not.toHaveBeenCalled();
    wizard.press(ENTER);
    await wizard.waitForCode(1);
    expect(c.port.pauseForOwnerClaim).toHaveBeenCalledTimes(2);
  });

  it("W2b T-1855 Gateway 가 멈추지 않은 화면에서 Esc 는 이전 단계로 가고, 봇도 폴링도 없다", async () => {
    const c = claimPort([{ status: "stuck", pid: 77, detail: "멈추지 않는 Gateway" }]);
    const wizard = await startClaimWizard({ claimPort: c.port });
    await wizard.toChannel();
    await wizard.enterToken();
    await wizard.see(wizard.text.claim.gatewayStuck("멈추지 않는 Gateway"));
    wizard.press(ESC);
    await wizard.see(wizard.text.channel.title);
    expect(wizard.createClaimBot).not.toHaveBeenCalled();
    expect(wizard.api.calls("getUpdates")).toHaveLength(0);
  });

  it("W2c T-1855 영어 화면도 Gateway 를 멈추지 못한 머리를 단다", async () => {
    const c = claimPort([{ status: "stuck", pid: 77, detail: "Gateway (pid 77) did not exit" }]);
    const wizard = await startClaimWizard({ claimPort: c.port, language: "en" });
    await wizard.toChannel();
    await wizard.enterToken();
    await wizard.see("Could not stop the Gateway: Gateway (pid 77) did not exit");
    expect(wizard.frame()).not.toContain(wizard.text.claim.failed(""));
    expect(wizard.frame()).not.toMatch(HANGUL);
  });

  it("W2d T-1855 claim 폴링 자체가 실패하면 머리는 지금처럼 연결 실패다", async () => {
    const wizard = await startClaimWizard();
    await wizard.toFirstCode();
    wizard.api.fail("getUpdates", { with: TELEGRAM_ERRORS.conflict, times: 1 });
    wizard.api.endPoll();
    await wizard.see(wizard.text.claim.retryHint);
    expect(wizard.frame()).toContain(wizard.text.claim.failed(""));
    expect(wizard.frame()).not.toContain(wizard.text.claim.gatewayStuck(""));
  });

  it("W3 T-1847 Esc 로 단계를 떠나면 claim 봇이 멈춘 뒤에 Gateway 를 한 번 다시 켠다", async () => {
    const c = claimPort();
    const wizard = await startClaimWizard({ claimPort: c.port, wrapBot: logStops(c.log) });
    await wizard.toFirstCode();
    wizard.press(ESC);
    await wizard.see(wizard.text.channel.title);
    await vi.waitFor(() => expect(c.port.resumeAfterOwnerClaim).toHaveBeenCalledTimes(1));
    expect(c.log).toEqual(["pause", "bot-stopped", "resume"]);
  });

  it("W4 T-1847 Ctrl+C 로 끝내도 Gateway 를 다시 켜고, 끝내는 쪽은 그것이 끝난 뒤에 끝난다", async () => {
    const c = claimPort();
    const resumed = gate();
    c.port.resumeAfterOwnerClaim.mockImplementation(async () => {
      c.log.push("resume");
      await resumed.opened;
      c.log.push("resume-done");
    });
    const hold = createClaimGatewayHold(c.port);
    const wizard = await startClaimWizard({ claimPort: c.port, claimHold: hold });
    await wizard.toFirstCode();
    wizard.press(CTRL_C);
    await vi.waitFor(() => expect(wizard.onAbort).toHaveBeenCalledTimes(1));
    // Like runSetupWizard: take the screen down, then end only once the hold has settled.
    const ended = (async () => {
      await wizard.leave();
      await hold.settled();
      c.log.push("ended");
    })();
    await vi.waitFor(() => expect(c.log).toContain("resume"));
    expect(c.log).not.toContain("ended");
    resumed.open();
    await ended;
    expect(c.log).toEqual(["pause", "resume", "resume-done", "ended"]);
  });

  it("W5 T-1847 아니요·다음 코드·오류 뒤 다시 시도까지 Gateway 는 한 번만 내린다", async () => {
    const c = claimPort();
    const wizard = await startClaimWizard({ claimPort: c.port });
    wizard.api.say(ME, await wizard.toFirstCode());
    await wizard.see(wizard.text.claim.confirm.question);
    wizard.press(ENTER);
    await wizard.waitForCode(2);
    wizard.api.fail("getUpdates", { with: "drop", times: 1 });
    wizard.api.endPoll();
    await wizard.see(wizard.text.claim.retryHint);
    wizard.press(ENTER);
    await wizard.waitForCode(3);
    expect(c.port.pauseForOwnerClaim).toHaveBeenCalledTimes(1);
    expect(c.port.resumeAfterOwnerClaim).not.toHaveBeenCalled();
  });

  it("W6 T-1847 네를 고르고 저장하면 Gateway 를 다시 켠 뒤에 실행 방식을 적용하고, 묻지 않고 재시작한다", async () => {
    const c = claimPort();
    const wizard = await startClaimWizard({
      telegram: { enabled: true, botToken: FAKE_TOKEN },
      gatewayRunning: true,
      claimPort: c.port,
    });
    await wizard.toChannel();
    wizard.press(ENTER);
    wizard.api.say(ME, await wizard.waitForCode(1));
    await wizard.see(wizard.text.claim.confirm.question);
    await chooseYes(wizard);
    wizard.press(UP);
    await wizard.see(`(●) ${wizard.text.runMode.session.label}`);
    await toReview(wizard);
    wizard.press(ENTER);
    await vi.waitFor(() => expect(wizard.apply).toHaveBeenCalledWith({ mode: "session", restart: "restart" }));
    expect(c.port.resumeAfterOwnerClaim).toHaveBeenCalledTimes(1);
    const resumedAt = c.port.resumeAfterOwnerClaim.mock.invocationCallOrder[0] ?? Infinity;
    const appliedAt = wizard.apply.mock.invocationCallOrder[0] ?? -Infinity;
    expect(resumedAt).toBeLessThan(appliedAt);
  });

  it("W8 T-1847 Gateway 를 내린 뒤의 밀린 글 경고는 Esc 로 나가면 그 Gateway 가 답한다고 알린다", async () => {
    const c = claimPort();
    const wizard = await startClaimWizard({
      telegram: { enabled: true, botToken: FAKE_TOKEN, ownerId: SAVED_OWNER },
      claimPort: c.port,
      before: (api) => {
        for (const text of ["하나", "둘", "셋"]) api.say(STRANGER, text);
      },
    });
    await wizard.toChannel();
    await wizard.enterToken();
    await wizard.see(wizard.text.claim.backlog(3));
    // The line wraps on the fake terminal: compare with the whitespace folded.
    const fold = (text: string) => text.replace(/\s+/g, " ");
    expect(fold(wizard.frame())).toContain(fold(wizard.text.claim.backlogWarningPaused));
    expect(fold(wizard.frame())).not.toContain(fold(wizard.text.claim.backlogWarning));
  });

  it("W9 T-1847 떠 있는 Gateway 가 없으면 단계를 떠나도 다시 켜지 않고 위자드는 끝난다", async () => {
    const c = claimPort([{ status: "not-running" }]);
    const hold = createClaimGatewayHold(c.port);
    const wizard = await startClaimWizard({ claimPort: c.port, claimHold: hold });
    wizard.api.say(ME, await wizard.toFirstCode());
    await wizard.see(wizard.text.claim.confirm.question);
    await chooseYes(wizard);
    await toReview(wizard);
    wizard.press(ENTER);
    await vi.waitFor(() => expect(wizard.apply).toHaveBeenCalledTimes(1));
    await hold.settled();
    expect(c.port.resumeAfterOwnerClaim).not.toHaveBeenCalled();
  });
});
