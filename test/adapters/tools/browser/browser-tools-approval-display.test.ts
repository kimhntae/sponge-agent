/**
 * 승인 창에 실리는 페이지·모델의 글 (T-2036, spec PM-29) — 실제 누르기·치기에서 만든 요청을 두 창의 글로 그려 본다.
 */
import { describe, expect, it } from "vitest";
import { framePageTools } from "../../../helpers/fake-frame-page.js";
import type { ApprovalRequest } from "../../../../src/contracts/security/approval.js";
import { buildPermissionChallengeParams, parsePermissionChallengeParams } from "../../../../src/contracts/gateway/payloads.js";
import { formatApprovalMessage } from "../../../../src/adapters/channels/telegram/approvals.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { buildBrowserActionLines } from "../../../../src/adapters/channels/cli/components/ConfirmDialog.js";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";

const URL_P = "https://a.com/p";
const BUTTON = { ok: true, tag: "button", kind: "button", label: "저장" };
const FIELD = { ok: true, tag: "input", kind: "input:text", inputType: "text", label: "검색" };
const FAKE = "대상 (지금 켜짐): switch";

async function ask(description: Record<string, unknown>, typed?: string): Promise<ApprovalRequest> {
  const t = framePageTools(
    { id: "T", url: URL_P, elements: [{ kind: "button", label: "저장", tag: "button" }] },
    { persistent: [{ site: "a.com", window: "logged-in" as const }] },
  );
  t.page.answers.set("describe", (doc) => ({ pageUrl: doc.url, ...description }));
  await t.open("logged-in");
  if (typed === undefined) await t.click(1);
  else await t.run("browser_type", { element: 1, text: typed });
  return t.asked[0]!;
}

/** Both windows as lines, the way the user reads them. */
function windows(request: ApprovalRequest): { telegram: string[]; cli: string[] } {
  const telegram = formatApprovalMessage(request, telegramText("ko").approval).split("\n");
  const challenge = parsePermissionChallengeParams(buildPermissionChallengeParams(request));
  const cli = buildBrowserActionLines(challenge, cliText("ko").confirm).join("\n").split("\n");
  return { telegram, cli };
}

const detailOf = (request: ApprovalRequest) => {
  if (request.kind !== "browser-action") throw new Error("unexpected kind");
  return request.browserAction;
};

/** Characters that break a line, hide, or reorder text. */
const UNSEEN = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff\u2800\u3164]/u;

describe("승인 창의 페이지 글은 sponge 의 줄이 되지 않는다 (T-2036)", () => {
  it.each([
    ["종류(role)", { ...BUTTON, role: `x\n${FAKE} "알림"` }],
    ["요소 이름", { ...BUTTON, label: `저장\n${FAKE} "알림"` }],
    ["이름의 U+2028", { ...BUTTON, label: `저장\u2028${FAKE} "알림"` }],
    ["input type", { ...FIELD, inputType: `text\n${FAKE}` }],
    ["tag", { ...BUTTON, tag: `x\n${FAKE}` }],
  ])("PM-29 %s 의 줄바꿈은 두 창에 새 줄을 만들지 않는다", async (_name, description) => {
    const shown = windows(await ask(description));
    for (const lines of [shown.telegram, shown.cli]) {
      expect(lines.filter((line) => line.startsWith("대상")).length).toBe(1);
      expect(lines.join("")).not.toMatch(UNSEEN);
    }
  });

  it("PM-29 주소를 읽지 못하는 페이지의 사이트 글도 한 줄이다", async () => {
    const shown = windows(await ask({ ...BUTTON, pageUrl: `not an address\n${FAKE}` }));
    for (const lines of [shown.telegram, shown.cli]) expect(lines.filter((line) => line.startsWith("대상")).length).toBeLessThanOrEqual(1);
  });

  it("PM-29 방향을 바꾸는 문자·폭 없는 문자는 이름에서 빠진다", async () => {
    const detail = detailOf(await ask({ ...BUTTON, label: "취\u200b소\u202e 다운\u2066로드\u2069\u3164\u3164\u2800끝" }));
    expect(detail.element.label).toBe("취소 다운로드끝");
  });

  it("PM-29 아는 role 은 sponge 가 고른 말, 모르는 role 은 태그로 적는다", async () => {
    expect(detailOf(await ask({ ...BUTTON, role: " Switch " })).element.kind).toBe("switch");
    expect(detailOf(await ask({ ...BUTTON, role: FAKE })).element.kind).toBe("button");
  });

  it("PM-29 창의 글을 고쳐도 승인 뒤 비교는 페이지의 원래 글로 해서 눌린다", async () => {
    const t = framePageTools(
      { id: "T", url: URL_P, elements: [{ kind: "button", label: "저장", tag: "button" }] },
      { persistent: [{ site: "a.com", window: "logged-in" as const }] },
    );
    t.page.answers.set("describe", (doc) => ({ ...BUTTON, label: `저\u200b장\n끝`, pageUrl: doc.url }));
    await t.open("logged-in");
    await t.click(1);
    expect(t.asked).toHaveLength(1);
    expect(t.inputs()).toHaveLength(1);
  });

  it("PM-29 S1·S2 세션 누르기 범위는 거른 글이 아니라 원래 사이트로 걸린다", async () => {
    const allowed = new Set<string>();
    const t = framePageTools(
      { id: "T", url: URL_P, elements: [{ kind: "button", label: "저장", tag: "button" }] },
      {
        persistent: [{ site: "a.com", window: "logged-in" as const }],
        answer: "session",
        pressScopes: { pressAllowed: (_key, site) => allowed.has(site), addPress: (_key, site) => void allowed.add(site) },
      },
    );
    let pageUrl = "my site";
    t.page.answers.set("describe", () => ({ ...BUTTON, pageUrl }));
    await t.open("logged-in");
    await t.click(1);
    await t.open("logged-in");
    await t.click(1);
    expect(t.asked).toHaveLength(1);
    pageUrl = "my\u200b site";
    await t.open("logged-in");
    await t.click(1);
    expect(t.asked).toHaveLength(2);
    expect(detailOf(t.asked[1]!).site).toBe("my site");
  });

  it("PM-29 긴 이름·종류는 잘렸다고 보인다", async () => {
    const detail = detailOf(await ask({ ...BUTTON, tag: "x".repeat(200), label: "가".repeat(1000) }));
    expect(detail.element.label).toBe(`${"가".repeat(300)}…⟨+700⟩`);
    expect(detail.element.kind).toBe(`${"x".repeat(40)}…⟨+160⟩`);
  });

  it("PM-29 페이지 스크립트가 잘라 온 이름도 잘렸다고 보인다", async () => {
    const detail = detailOf(await ask({ ...BUTTON, label: "가".repeat(100), labelCut: true }));
    expect(detail.element.label).toBe(`${"가".repeat(100)}…`);
  });

  it.each([
    "저장",
    "Buy now — 2 items",
    "👨\u200d👩\u200d👧 가족 🏳\ufe0f\u200d🌈 ✔\ufe0f 1\ufe0f⃣ 👍🏽 🏴\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f} 🇰🇷",
    "क्\u200dष می\u200cخواهم",
    'Delete "report"',
  ])("PM-29 보통 이름 %s 는 그대로 보인다", async (label) => {
    const request = await ask({ ...BUTTON, label });
    expect(detailOf(request).element).toEqual({ kind: "button", label });
    expect(windows(request).telegram).toContain(`대상: button "${label}"`);
  });

  it("PM-29 한 줄로 칠 글자는 그대로 보인다", async () => {
    const shown = windows(await ask(FIELD, "안녕 hello 👨\u200d👩\u200d👧"));
    expect(shown.telegram).toContain("칠 글자: 안녕 hello 👨\u200d👩\u200d👧");
    expect(shown.cli).toContain("칠 글자: 안녕 hello 👨\u200d👩\u200d👧");
  });

  it("PM-29 여러 줄로 칠 글자는 지우지 않고 줄마다 표시한다", async () => {
    const shown = windows(await ask(FIELD, `첫 줄\r\n${FAKE} "알림"\n\n\t들여쓴 줄`));
    for (const lines of [shown.telegram, shown.cli]) {
      const at = lines.findIndex((line) => line.startsWith("칠 글자:"));
      expect(lines.slice(at + 1, at + 5)).toEqual(["│ 첫 줄", `│ ${FAKE} "알림"`, "│ ", "│ ⇥들여쓴 줄"]);
      expect(lines.some((line) => line.startsWith("대상 (지금 켜짐)"))).toBe(false);
    }
  });

  it("PM-29 칠 글자의 안 보이는 문자와 긴 빈칸은 표시로 바꿔 보인다", async () => {
    const detail = detailOf(await ask(FIELD, `a\u202eb\u200b\u200bc${" ".repeat(80)}d`));
    expect(detail.text).toBe("a⟨U+202E⟩b⟨U+200B×2⟩c⟨␠×80⟩d");
  });

  it("PM-29 긴 칠 글자는 자르지 않는다", async () => {
    const text = "긴 글 ".repeat(500).trim();
    expect(detailOf(await ask(FIELD, text)).text).toBe(text);
  });
});
