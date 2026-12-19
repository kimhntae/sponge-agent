/**
 * 예약 사전 점검 질문(T-079, `kind: "cron"`·`purpose: "skip-dry-run"`)의 승인 요청 — wire 왕복, 모르는 purpose 의 처리,
 * Telegram·CLI 창 본문. 화면에 실제로 읽히는지는 통합 TC-CRON-14·15 가 본다 — 여기는 문자열을 만드는 순수 함수까지다.
 */
import React from "react";
import { render } from "ink";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  buildPermissionChallengeParams,
  parsePermissionChallengeParams,
  type PermissionChallengeParams,
} from "../../../src/contracts/gateway/payloads.js";
import type { ApprovalRequest, CronApprovalDetail, CronApprovalRequest, RequestPathApproval } from "../../../src/contracts/security/approval.js";
import { formatApprovalMessage } from "../../../src/adapters/channels/telegram/approvals.js";
import { telegramText } from "../../../src/adapters/channels/telegram/telegram-text.js";
import { ConfirmDialog, buildConfirmOptions, buildCronLines } from "../../../src/adapters/channels/cli/components/ConfirmDialog.js";
import { cliText } from "../../../src/adapters/channels/cli/cli-text.js";

const cronOf = (p: PermissionChallengeParams) => (p.kind === "cron" ? p.cron : undefined);

const SKIP: CronApprovalRequest = {
  kind: "cron",
  toolName: "cron_create",
  mode: "write",
  cron: {
    project: "news",
    schedule: '반복 "0 9 * * *" · 다음 실행 2026-10-17 09:00 (Asia/Seoul)',
    watch: ["daily/out", "daily/notes"],
    prompt: "새 소식을 요약해서 shared/news 에 저장해줘",
    purpose: "skip-dry-run",
  },
  scopes: ["once"],
};

const wireOf = (req: ApprovalRequest) =>
  JSON.parse(JSON.stringify(buildPermissionChallengeParams(req))) as Record<string, unknown> & { cron: Record<string, unknown> };
const roundTrip = (req: ApprovalRequest) => parsePermissionChallengeParams(wireOf(req));

describe("승인 wire — kind: cron", () => {
  it("R-P1 skip-dry-run 은 직렬화 → 파싱 왕복 뒤에도 cron 상세와 purpose 가 같고, command 요약이 비지 않는다", () => {
    const params = buildPermissionChallengeParams(SKIP);
    expect(params.kind).toBe("cron");
    expect(params.command.trim()).not.toBe("");
    expect(params).not.toHaveProperty("paths");
    expect(params.scopes).toEqual(["once"]);
    const parsed = roundTrip(SKIP);
    expect(parsed.kind).toBe("cron");
    expect(cronOf(parsed)).toEqual(SKIP.cron);
  });

  it("P1 command 만 보여 주는 클라이언트의 한 줄은 영어 틀 안에 일정 줄을 그대로 싣는다", () => {
    const params = buildPermissionChallengeParams(SKIP);
    expect(params.command).toBe(`Register without the pre-check? (${SKIP.cron.schedule}): ${SKIP.cron.prompt}`);
  });

  it("watch 가 없는 요청은 cron.watch 키가 없다", () => {
    const { watch: _w, ...rest } = SKIP.cron;
    const params = buildPermissionChallengeParams({ ...SKIP, cron: rest });
    expect("watch" in cronOf(params)!).toBe(false);
  });

  it("R-P2 purpose 가 없는 cron 상세(옛 Gateway)는 버려지고 command 는 남는다", () => {
    const wire = wireOf(SKIP);
    delete wire.cron["purpose"];
    const parsed = parsePermissionChallengeParams(wire);
    expect(parsed.kind).toBeUndefined();
    expect(parsed.kind === undefined ? parsed.droppedKind : undefined).toBe("cron");
    expect(cronOf(parsed)).toBeUndefined();
    expect(parsed.command).toBe(wire["command"]);
  });

  it.each([["cross-project"], ["bogus"], ["SKIP-DRY-RUN"], [1], [null], [{}]])(
    "R-P3 purpose 가 %j 이면 cron 상세가 버려진다",
    (value) => {
      const wire = wireOf(SKIP);
      wire.cron["purpose"] = value;
      const parsed = parsePermissionChallengeParams(wire);
      expect(cronOf(parsed)).toBeUndefined();
      expect(parsed.command.trim()).not.toBe("");
    },
  );

  it.each([
    ["prompt 가 숫자", { project: "news", schedule: "s", prompt: 5, purpose: "skip-dry-run" }],
    ["cron 이 문자열", "x"],
    ["project 없음", { schedule: "s", prompt: "p", purpose: "skip-dry-run" }],
  ])("%s 면 cron 상세가 통과하지 않는다", (_label, cron) => {
    const parsed = parsePermissionChallengeParams({ command: "c", kind: "cron", cron });
    expect(cronOf(parsed)).toBeUndefined();
  });

  it("watch 에 문자열 아닌 값이 섞이면 cron 상세 전체가 빠진다 (T-555 D1)", () => {
    const parsed = parsePermissionChallengeParams({
      command: "c",
      kind: "cron",
      cron: { project: "news", schedule: "s", prompt: "p", watch: ["ok", 3, null], purpose: "skip-dry-run" },
    });
    expect(cronOf(parsed)).toBeUndefined();
    expect(parsed.command).toBe("c");
  });

  it("cron 이 아닌 종류에 붙은 cron 필드는 읽지 않는다", () => {
    const parsed = parsePermissionChallengeParams({ command: "c", kind: "path", cron: SKIP.cron });
    expect(cronOf(parsed)).toBeUndefined();
  });

  it("R-P4 purpose 없는 CronApprovalDetail 은 타입 오류다", () => {
    // @ts-expect-error — purpose 는 필수다
    const detail: CronApprovalDetail = { project: "news", schedule: "s", prompt: "p" };
    expect(detail.project).toBe("news");
  });

  it("경로 승인 함수에 kind: cron 은 타입 오류다 — grant 로 기록될 수 없다", () => {
    const request: RequestPathApproval = async () => ({ granted: true, scope: "once" });
    void request({
      // @ts-expect-error — cron 은 경로 승인 경로로 올 수 없다
      kind: "cron",
      toolName: "cron_create",
      accesses: [],
    });
  });
});

describe("CLI 다이얼로그 — kind: cron", () => {
  it("C1~C3 점검 질문: 첫 줄 deny=점검하고 등록, 둘째 once=점검 없이 등록, 본문에 일정·watch·지시 전문·안내", () => {
    const skip = roundTrip(SKIP);
    for (const text of [cliText("ko").confirm, cliText("en").confirm]) {
      expect(buildConfirmOptions(skip, text)).toEqual([
        { label: text.skipDryRunDeny, answer: "deny" },
        { label: text.skipDryRunOnce, answer: "once" },
      ]);
      const lines = buildCronLines(skip, text);
      expect(lines).toContain(text.cronSchedule(SKIP.cron.schedule));
      expect(lines).toContain(text.cronWatch("daily/out, daily/notes"));
      expect(lines).toContain(text.cronPrompt(SKIP.cron.prompt));
      expect(lines).toContain(text.skipDryRunNote);
    }
    expect(cliText("en").confirm.skipDryRunNote).not.toMatch(/[가-힣]/);
  });

  it("어떤 scopes 가 와도 선택지는 둘뿐이다", () => {
    const challenge = roundTrip(SKIP);
    const KO = cliText("ko").confirm;
    for (const scopes of [undefined, ["once"], ["once", "session", "persistent"]] as const) {
      const options = buildConfirmOptions({ ...challenge, ...(scopes ? { scopes: [...scopes] } : {}) }, KO);
      expect(options.map((o) => o.answer)).toEqual(["deny", "once"]);
    }
  });

  it("R-U1 cron 상세가 없는 kind: cron 은 본문 줄 없이 command 와 기본 선택지(한 번·거부)만 남는다", () => {
    const wire = wireOf(SKIP);
    wire.cron["purpose"] = "cross-project";
    const challenge = parsePermissionChallengeParams(wire);
    for (const text of [cliText("ko").confirm, cliText("en").confirm]) {
      expect(buildCronLines(challenge, text)).toEqual([]);
      expect(buildConfirmOptions(challenge, text).map((o) => o.label)).toEqual([text.scope.once, text.deny]);
    }
    expect(challenge.command.trim()).not.toBe("");
  });

  it("cron 이 아닌 요청에는 본문 줄이 없다", () => {
    expect(buildCronLines(parsePermissionChallengeParams({ command: "ls", kind: "bash" }), cliText("ko").confirm)).toEqual([]);
  });
});

describe("Telegram 창 — kind: cron", () => {
  it("T1~T3 점검 질문: 제목·일정·watch·지시 전문·안내, 닫힌 뒤 결과 줄", () => {
    for (const lang of ["ko", "en"] as const) {
      const text = telegramText(lang).approval;
      const open = formatApprovalMessage(SKIP, text);
      expect(open).toContain(text.skipDryRunTitle("news"));
      expect(open).toContain(SKIP.cron.schedule);
      expect(open).toContain("daily/out, daily/notes");
      expect(open).toContain(SKIP.cron.prompt);
      expect(open).toContain(text.skipDryRunNote);
      expect(open).toContain(text.skipDryRunHowToAnswer);
      expect(formatApprovalMessage(SKIP, text, "once")).toContain(text.skipDryRunClosed.once);
      expect(formatApprovalMessage(SKIP, text, "deny")).toContain(text.skipDryRunClosed.deny);
      expect(formatApprovalMessage(SKIP, text, "deny")).not.toContain(text.skipDryRunHowToAnswer);
    }
  });

  it("R-U2 cron 상세가 없는 kind: cron 은 타입에서 거부된다 — 점검 질문 문구 없이 command 만 보이는 요청은 만들 수 없다", () => {
    // @ts-expect-error — a cron request must carry its cron detail
    const noDetail: ApprovalRequest = { kind: "cron", toolName: "cron_create", mode: "write", scopes: ["once"] };
    void noDetail;
  });
});

// T-1178: 예약 실행 셸이 두 백엔드 모두에서 네트워크에 닿게 되며 점검 생략 창의 "예약 셸에는 외부 네트워크가 없다" 줄(T-228)을
// 거뒀다. 창 본문은 점검 설명(skipDryRunNote)으로 끝나고, 선택지는 그대로다.
describe("점검 생략 창 — 예약 셸 네트워크 안내 없음 (T-1178)", () => {
  it.each(["ko", "en"] as const)("W1 Telegram 열린 창(%s): 점검 설명 다음은 빈 줄과 답하는 법이다", (lang) => {
    const text = telegramText(lang).approval;
    const lines = formatApprovalMessage(SKIP, text).split("\n");
    const noteAt = lines.indexOf(text.skipDryRunNote);
    expect(noteAt).toBeGreaterThan(-1);
    expect(lines.slice(noteAt + 1)).toEqual(["", text.skipDryRunHowToAnswer]);
  });

  it.each(["ko", "en"] as const)("W2 Telegram 닫힌 창(%s): 점검 설명 다음은 빈 줄과 결과 줄이다", (lang) => {
    const text = telegramText(lang).approval;
    const once = formatApprovalMessage(SKIP, text, "once").split("\n");
    const deny = formatApprovalMessage(SKIP, text, "deny").split("\n");
    expect(once.slice(once.indexOf(text.skipDryRunNote) + 1)).toEqual(["", text.skipDryRunClosed.once]);
    expect(deny.slice(deny.indexOf(text.skipDryRunNote) + 1)).toEqual(["", text.skipDryRunClosed.deny]);
  });

  it.each(["ko", "en"] as const)("W4 CLI buildCronLines(%s): 점검 설명이 마지막 원소다", (lang) => {
    const text = cliText(lang).confirm;
    const lines = buildCronLines(roundTrip(SKIP), text);
    expect(lines.at(-1)).toBe(text.skipDryRunNote);
    expect(lines.filter((line) => line === text.skipDryRunNote)).toHaveLength(1);
  });

  it.each(["ko", "en"] as const)("W5 안내 줄은 선택지를 바꾸지 않는다(%s)", (lang) => {
    const text = cliText(lang).confirm;
    expect(buildConfirmOptions(roundTrip(SKIP), text)).toEqual([
      { label: text.skipDryRunDeny, answer: "deny" },
      { label: text.skipDryRunOnce, answer: "once" },
    ]);
  });

  it("W6 cron 상세가 없거나 cron 이 아닌 요청의 CLI 본문은 여전히 비어 있다", () => {
    const wire = wireOf(SKIP);
    wire.cron["purpose"] = "cross-project";
    const challenge = parsePermissionChallengeParams(wire);
    for (const lang of ["ko", "en"] as const) {
      expect(buildCronLines(challenge, cliText(lang).confirm)).toEqual([]);
      expect(buildCronLines(parsePermissionChallengeParams({ command: "ls", kind: "bash" }), cliText(lang).confirm)).toEqual([]);
    }
  });

});

// T-308: 사전 점검 질문이 "고치는" 예약에 대한 것일 때 — 제목만 다르고 질문의 뜻(purpose·선택지)은 같다.
describe("T-308 A 점검 생략 창 — 예약을 고칠 때 (action: update)", () => {
  const UPDATE: CronApprovalRequest = { ...SKIP, toolName: "cron_update", cron: { ...SKIP.cron, action: "update" } };

  /** 실제 CLI 창을 그려 제목 줄을 읽는다. */
  async function dialogTitle(request: ApprovalRequest, lang: "ko" | "en"): Promise<string> {
    const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
    stdout.columns = 120;
    stdout.rows = 40;
    stdout.isTTY = true;
    const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (mode: boolean) => void; ref: () => void; unref: () => void };
    stdin.isTTY = true;
    stdin.setRawMode = () => {};
    stdin.ref = () => {};
    stdin.unref = () => {};
    let out = "";
    stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    const app = render(
      React.createElement(ConfirmDialog, { challenge: roundTrip(request), onSelect: () => {}, text: cliText(lang).confirm }),
      { stdout: stdout as never, stdin: stdin as never, patchConsole: false, debug: true },
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    app.unmount();
    // eslint-disable-next-line no-control-regex
    return out.replace(/\x1B\[[0-9;?]*[A-Za-z]/g, "");
  }

  it.each(["ko", "en"] as const)("T-308 A1 action 이 없는 상세는 CLI·Telegram 모두 기존 등록 제목 그대로(%s)", async (lang) => {
    const cli = cliText(lang).confirm;
    const shown = await dialogTitle(SKIP, lang);
    expect(shown).toContain(cli.skipDryRunTitle("news"));
    expect(shown).not.toContain(cli.skipDryRunUpdateTitle("news"));
    const tg = telegramText(lang).approval;
    const body = formatApprovalMessage(SKIP, tg);
    expect(body).toContain(tg.skipDryRunTitle("news"));
    expect(body).not.toContain(tg.skipDryRunUpdateTitle("news"));
    // 옛 Gateway 가 보낸 것(action 칸 없음)은 파서를 거친 뒤에도 action 이 없다
    expect(cronOf(roundTrip(SKIP))).not.toHaveProperty("action");
  });

  it.each(["ko", "en"] as const)("T-308 A2 action: update 면 '고칠까요' 제목 — CLI·Telegram(%s)", async (lang) => {
    const cli = cliText(lang).confirm;
    const shown = await dialogTitle(UPDATE, lang);
    expect(shown).toContain(cli.skipDryRunUpdateTitle("news"));
    expect(shown).not.toContain(cli.skipDryRunTitle("news"));
    const tg = telegramText(lang).approval;
    const body = formatApprovalMessage(UPDATE, tg);
    expect(body).toContain(tg.skipDryRunUpdateTitle("news"));
    expect(body).not.toContain(tg.skipDryRunTitle("news"));
    if (lang === "ko") {
      expect(cli.skipDryRunUpdateTitle("news")).toContain("고칩니다");
      expect(tg.skipDryRunUpdateTitle("news")).toContain("고칠까요");
    } else {
      expect(cli.skipDryRunUpdateTitle("news")).not.toMatch(/[가-힣]/);
      expect(tg.skipDryRunUpdateTitle("news")).not.toMatch(/[가-힣]/);
    }
  });

  it("T-308 A3 게이트웨이 페이로드가 action 을 직렬화·파싱 왕복 뒤에도 보존하고, 알 수 없는 값이면 상세를 버린다", () => {
    expect(cronOf(buildPermissionChallengeParams(UPDATE))).toMatchObject({ action: "update", purpose: "skip-dry-run" });
    const parsed = roundTrip(UPDATE);
    expect(cronOf(parsed)).toEqual(UPDATE.cron);
    expect(cronOf(parsed)?.action).toBe("update");
    // command 요약 한 줄도 고치는 질문임을 말한다 (command 만 보여 주는 클라이언트)
    expect(buildPermissionChallengeParams(UPDATE).command).toContain("Change the schedule without the pre-check?");
    // T-555 D1: 모르는 action 이면 cron 상세 전체가 빠지고 일반 command 창이 된다
    const wire = wireOf(UPDATE);
    wire.cron["action"] = "bogus";
    const odd = parsePermissionChallengeParams(wire);
    expect(cronOf(odd)).toBeUndefined();
    expect(odd.command).toContain("Change the schedule without the pre-check?");
  });

  it("T-308 A4 purpose 는 skip-dry-run 그대로, 답의 순서와 본문도 그대로이고 선택지 이름만 고치기 말이다", () => {
    const parsed = roundTrip(UPDATE);
    expect(cronOf(parsed)?.purpose).toBe("skip-dry-run");
    for (const lang of ["ko", "en"] as const) {
      const text = cliText(lang).confirm;
      expect(buildConfirmOptions(parsed, text).map((o) => o.answer)).toEqual(buildConfirmOptions(roundTrip(SKIP), text).map((o) => o.answer));
      expect(buildConfirmOptions(parsed, text)).toEqual([
        { label: text.skipDryRunUpdateDeny, answer: "deny" },
        { label: text.skipDryRunUpdateOnce, answer: "once" },
      ]);
      expect(buildCronLines(parsed, text)).toEqual(buildCronLines(roundTrip(SKIP), text));
    }
  });
});
