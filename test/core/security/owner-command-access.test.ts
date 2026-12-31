/**
 * 소유자 명령 판정 표 — 명령 통합 D2·D3. 호출자 셋(TG live-owner · TG 그 외 · RPC 연결) × 대상 기록 채널.
 * 칸마다 it 하나. 기대값은 설계 §5 판정 표에서 왔다.
 */
import { describe, expect, it } from "vitest";
import type {
  OwnerCommandCaller,
  OwnerCommandName,
  OwnerCommandTarget,
} from "../../../src/contracts/commands/owner-commands.js";
import type { ChannelType } from "../../../src/contracts/channels/chat-type.js";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";
import { resolveSessionTrust } from "../../../src/core/routing/session-trust.js";
import { authorizeOwnerCommand } from "../../../src/core/security/owner-command-access.js";

const ALL: OwnerCommandName[] = [
  "grants.list",
  "grants.revoke",
  "bypass.get",
  "bypass.on",
  "bypass.off",
  "structure",
  "project.list",
  "project.use",
  "project.create",
  "project.delete",
];

const TG_DM_KEY = "project:alpha:telegram:dm:42";
const CLI_KEY = "project:alpha:cli:main";
const CRON_KEY = "project:alpha:cron:job-1";
const SUBAGENT_KEY = "project:alpha:subagent:child";
const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };

const tg = (ownerVerified: boolean, isDirect: boolean): OwnerCommandCaller => ({
  source: "channel-message",
  trust: resolveSessionTrust({ ownerVerified, isDirect, sessionKey: TG_DM_KEY, isRegisteredCron: false }),
});
const TG_OWNER_DM = tg(true, true);
const TG_OTHERS: Array<[string, OwnerCommandCaller]> = [
  ["그룹의 소유자", tg(true, false)],
  ["타인 DM", tg(false, true)],
  ["그룹 참여자", tg(false, false)],
];
const RPC: OwnerCommandCaller = { source: "gateway-connection" };

const allowed = (command: OwnerCommandName, caller: OwnerCommandCaller, target: OwnerCommandTarget) =>
  authorizeOwnerCommand(command, caller, target).ok;

describe("ⓐ 호출자 — TG", () => {
  for (const [name, caller] of TG_OTHERS) {
    for (const command of ALL) {
      it(`${command} · TG ${name} · 자기 키 → 거부`, () => {
        expect(authorizeOwnerCommand(command, caller, { sessionKey: TG_DM_KEY, bindingKey: "telegram:dm:42" })).toEqual({
          ok: false,
          denial: "caller",
        });
      });
    }
  }

  for (const command of ALL) {
    it(`${command} · TG live-owner · 자기 DM 키 → 통과`, () => {
      expect(allowed(command, TG_OWNER_DM, { sessionKey: TG_DM_KEY, bindingKey: "telegram:dm:42" })).toBe(true);
    });
  }

  it("PM-14 그룹 대화의 소유자는 bypass 를 켜지 못한다", () => {
    expect(allowed("bypass.on", tg(true, false), { sessionKey: TG_DM_KEY })).toBe(false);
  });

  it("PM-14 소유자 DM·CLI 세션에서는 켜진다", () => {
    expect(allowed("bypass.on", TG_OWNER_DM, { sessionKey: TG_DM_KEY })).toBe(true);
    expect(allowed("bypass.on", RPC, { sessionKey: CLI_KEY, recordedChannel: "cli", recordedTrust: OWNER })).toBe(true);
  });
});

describe("ⓑ 대상 — RPC 연결", () => {
  const recorded: Array<[string, ChannelType | undefined]> = [
    ["cli", "cli"],
    ["telegram", "telegram"],
    ["기록 없음", undefined],
  ];

  for (const command of ["grants.list", "grants.revoke"] as const) {
    for (const [name, channel] of recorded) {
      it(`${command} · RPC · ${name} 기록 → 허용 (세션 단위 확인 없음 유지)`, () => {
        expect(allowed(command, RPC, { sessionKey: TG_DM_KEY, recordedChannel: channel })).toBe(true);
      });
    }
  }

  for (const channel of ["cli"] as const) {
    it(`bypass.on · RPC · ${channel} 기록 + 소유자 trust → 허용`, () => {
      expect(allowed("bypass.on", RPC, { sessionKey: CLI_KEY, recordedChannel: channel, recordedTrust: OWNER })).toBe(true);
    });
    it(`bypass.on · RPC · ${channel} 기록이지만 trust 가 소유자 아님 → 거부`, () => {
      expect(authorizeOwnerCommand("bypass.on", RPC, { sessionKey: CLI_KEY, recordedChannel: channel, recordedTrust: THIRD })).toEqual({
        ok: false,
        denial: "target-trust",
      });
      expect(allowed("bypass.on", RPC, { sessionKey: CLI_KEY, recordedChannel: channel })).toBe(false);
    });
  }

  it("PM-14 CLI 가 telegram 세션 키로 bypass 를 켜지 못한다 (결정 B)", () => {
    expect(authorizeOwnerCommand("bypass.on", RPC, { sessionKey: TG_DM_KEY, recordedChannel: "telegram", recordedTrust: OWNER })).toEqual({
      ok: false,
      denial: "target-channel",
    });
  });

  it("PM-14 cron 세션 키로는 bypass.set on 이 거부된다", () => {
    expect(allowed("bypass.on", RPC, { sessionKey: CRON_KEY, recordedChannel: "cli", recordedTrust: { reach: "owner-only", trust: "deferred-owner" } })).toBe(false);
    expect(allowed("bypass.on", RPC, { sessionKey: CRON_KEY, recordedChannel: "cli", recordedTrust: OWNER })).toBe(false);
  });

  it("bypass.on · RPC · subagent 키 → 거부", () => {
    expect(allowed("bypass.on", RPC, { sessionKey: SUBAGENT_KEY, recordedChannel: "cli", recordedTrust: OWNER })).toBe(false);
  });

  it("bypass.on · RPC · 기록 없음 → 거부 (fail-closed)", () => {
    expect(authorizeOwnerCommand("bypass.on", RPC, { sessionKey: CLI_KEY, recordedTrust: OWNER })).toEqual({ ok: false, denial: "target-channel" });
  });

  for (const command of ["bypass.get", "bypass.off"] as const) {
    for (const [name, channel] of recorded) {
      it(`${command} · RPC · ${name} 기록 → 허용 (대상 조건 없음)`, () => {
        expect(allowed(command, RPC, { sessionKey: TG_DM_KEY, recordedChannel: channel })).toBe(true);
      });
    }
  }

  for (const channel of ["cli"] as const) {
    it(`structure · RPC · 프로젝트 세션 키 + ${channel} 기록 → 허용`, () => {
      expect(allowed("structure", RPC, { sessionKey: CLI_KEY, recordedChannel: channel })).toBe(true);
    });
  }

  it.each<[string, OwnerCommandTarget, string]>([
    ["telegram 기록", { sessionKey: TG_DM_KEY, recordedChannel: "telegram" }, "target-channel"],
    ["기록 없음", { sessionKey: CLI_KEY }, "target-channel"],
    ["cron", { sessionKey: CRON_KEY, recordedChannel: "cli" }, "target-kind"],
    ["subagent", { sessionKey: SUBAGENT_KEY, recordedChannel: "cli" }, "target-kind"],
    ["프로젝트 키 아님", { sessionKey: "agent:main:main", recordedChannel: "cli" }, "not-project-session"],
  ])("structure · RPC · %s → 거부", (_name, target, denial) => {
    expect(authorizeOwnerCommand("structure", RPC, target)).toEqual({ ok: false, denial });
  });

  it("WM-04 소유자가 아닌 호출자는 구조 계획을 적용하지 못한다", () => {
    for (const [, caller] of TG_OTHERS) expect(allowed("structure", caller, { sessionKey: TG_DM_KEY })).toBe(false);
    expect(allowed("structure", RPC, { sessionKey: TG_DM_KEY, recordedChannel: "telegram" })).toBe(false);
  });

  for (const command of ["project.use", "project.create"] as const) {
    it(`${command} · RPC · 호출자 채널(cli:default) 바인딩 → 허용`, () => {
      expect(allowed(command, RPC, { bindingKey: "cli:default" })).toBe(true);
    });
    it(`${command} · RPC · 다른 채널(telegram:dm:1) 바인딩 → 거부`, () => {
      expect(authorizeOwnerCommand(command, RPC, { bindingKey: "telegram:dm:1" })).toEqual({ ok: false, denial: "target-channel" });
    });
  }

  for (const command of ["project.list", "project.delete"] as const) {
    it(`${command} · RPC · 바인딩 키 무관 → 허용`, () => {
      expect(allowed(command, RPC, { bindingKey: "cli:default" })).toBe(true);
    });
  }
});

describe("/browser — structure 와 같은 줄 (T-1471, R-12)", () => {
  // H-04 (T-1501): `browser.history` runs every row below exactly like login and clear.
  const BROWSER = ["browser.login", "browser.clear", "browser.history"] as const;

  for (const command of BROWSER) {
    for (const channel of ["cli"] as const) {
      it(`${command} · RPC · 프로젝트 세션 키 + ${channel} 기록 → 허용`, () => {
        expect(allowed(command, RPC, { sessionKey: CLI_KEY, recordedChannel: channel })).toBe(true);
      });
    }

    it.each<[string, OwnerCommandTarget, string]>([
      ["telegram 기록", { sessionKey: TG_DM_KEY, recordedChannel: "telegram" }, "target-channel"],
      ["기록 없음", { sessionKey: CLI_KEY }, "target-channel"],
      ["cron", { sessionKey: CRON_KEY, recordedChannel: "cli" }, "target-kind"],
      ["subagent", { sessionKey: SUBAGENT_KEY, recordedChannel: "cli" }, "target-kind"],
      ["프로젝트 키 아님", { sessionKey: "agent:main:main", recordedChannel: "cli" }, "not-project-session"],
      ["세션 키 없음", { recordedChannel: "cli" }, "not-project-session"],
    ])(`${command} · RPC · %s → 거부`, (_name, target, denial) => {
      expect(authorizeOwnerCommand(command, RPC, target)).toEqual({ ok: false, denial });
    });

    it(`${command} · TG 소유자 1:1 → 통과, 그 외 호출자 → 거부`, () => {
      expect(allowed(command, TG_OWNER_DM, { sessionKey: TG_DM_KEY, bindingKey: "telegram:dm:42" })).toBe(true);
      for (const [, caller] of TG_OTHERS) {
        expect(authorizeOwnerCommand(command, caller, { sessionKey: TG_DM_KEY })).toEqual({ ok: false, denial: "caller" });
      }
    });
  }
});

describe("/skills — 소유자 1:1 대화에서만 (T-067)", () => {
  const SKILLS: OwnerCommandName[] = ["skills.list", "skills.show", "skills.approve", "skills.switch"];
  const target = { sessionKey: TG_DM_KEY, bindingKey: "telegram:dm:42" };

  for (const command of SKILLS) {
    it(`SKC-03 ${command} · TG 그룹의 소유자 → 거부`, () => {
      expect(authorizeOwnerCommand(command, tg(true, false), target)).toEqual({ ok: false, denial: "caller" });
    });
    it(`SKC-04 ${command} · TG 타인 DM·그룹 참여자 → 거부`, () => {
      expect(authorizeOwnerCommand(command, tg(false, true), target)).toEqual({ ok: false, denial: "caller" });
      expect(authorizeOwnerCommand(command, tg(false, false), target)).toEqual({ ok: false, denial: "caller" });
    });
    it(`SKC-05 ${command} · TG live-owner · 자기 DM 키 → 통과`, () => {
      expect(allowed(command, TG_OWNER_DM, target)).toBe(true);
    });
    it(`SKC-06 ${command} · RPC 연결 → 어떤 대상으로도 거부 (CLI 는 skill.* RPC 로 간다)`, () => {
      for (const t of [
        {},
        { sessionKey: CLI_KEY, recordedChannel: "cli" as ChannelType, recordedTrust: OWNER },
        { sessionKey: TG_DM_KEY, recordedChannel: "telegram" as ChannelType, recordedTrust: OWNER },
      ]) {
        expect(authorizeOwnerCommand(command, RPC, t)).toEqual({ ok: false, denial: "unknown" });
      }
    });
  }
});

describe("표 밖은 기본 거부", () => {
  it("알 수 없는 명령 · 알 수 없는 호출자 출처 → 거부", () => {
    const unknownCommand = "grants.create" as OwnerCommandName;
    expect(authorizeOwnerCommand(unknownCommand, RPC, {})).toEqual({ ok: false, denial: "unknown" });
    expect(authorizeOwnerCommand(unknownCommand, TG_OWNER_DM, {})).toEqual({ ok: false, denial: "unknown" });
    const unknownCaller = { source: "webhook" } as unknown as OwnerCommandCaller;
    expect(authorizeOwnerCommand("grants.list", unknownCaller, {})).toEqual({ ok: false, denial: "unknown" });
  });
});

describe("T1532 대화 명령 — /stop·/resume·기본 모델 변경도 같은 표", () => {
  /** `verified` feeds the trust rules; `flag` is the caller's `ownerVerified` (undefined = left out). */
  const tgWith = (flag: boolean | undefined, isDirect: boolean, verified: boolean): OwnerCommandCaller => ({
    source: "channel-message",
    trust: resolveSessionTrust({ ownerVerified: verified, isDirect, sessionKey: TG_DM_KEY, isRegisteredCron: false }),
    ...(flag !== undefined ? { ownerVerified: flag } : {}),
  });

  it("A1·A2 stop·model.default — 그룹의 소유자(ownerVerified)도 통과한다", () => {
    for (const command of ["stop", "model.default"] as const) {
      expect(authorizeOwnerCommand(command, tgWith(true, false, true), {})).toEqual({ ok: true });
      expect(authorizeOwnerCommand(command, tgWith(true, true, true), {})).toEqual({ ok: true });
    }
  });

  it("A3·A4 stop·model.default — ownerVerified 가 없거나 false 면 trust 가 live-owner 여도 caller 거절", () => {
    for (const command of ["stop", "model.default"] as const) {
      expect(authorizeOwnerCommand(command, tgWith(undefined, true, true), {})).toEqual({ ok: false, denial: "caller" });
      expect(authorizeOwnerCommand(command, tgWith(false, true, true), {})).toEqual({ ok: false, denial: "caller" });
      expect(authorizeOwnerCommand(command, tgWith(false, false, false), {})).toEqual({ ok: false, denial: "caller" });
    }
  });

  it("A5 resume — 소유자라도 1:1 이 아니면, 1:1 이라도 소유자가 아니면 caller 거절", () => {
    expect(authorizeOwnerCommand("resume", tgWith(true, false, true), {})).toEqual({ ok: false, denial: "caller" });
    expect(authorizeOwnerCommand("resume", tgWith(false, true, false), {})).toEqual({ ok: false, denial: "caller" });
  });

  it("A6 resume — 소유자 1:1 의 포럼 토픽이면 target-topic 거절", () => {
    expect(authorizeOwnerCommand("resume", tgWith(true, true, true), { forumTopic: true })).toEqual({
      ok: false,
      denial: "target-topic",
    });
  });

  it("A7 resume — 소유자 1:1 이고 토픽이 아니면 통과", () => {
    expect(authorizeOwnerCommand("resume", tgWith(true, true, true), {})).toEqual({ ok: true });
    expect(authorizeOwnerCommand("resume", tgWith(true, true, true), { forumTopic: false })).toEqual({ ok: true });
  });

  it("A8 gateway 연결은 세 명령 모두 통과 — 연결 게이트가 전부다", () => {
    for (const command of ["stop", "resume", "model.default"] as const) {
      expect(authorizeOwnerCommand(command, RPC, {})).toEqual({ ok: true });
      expect(authorizeOwnerCommand(command, RPC, { sessionKey: TG_DM_KEY, forumTopic: true })).toEqual({ ok: true });
    }
  });

  it("A9 기존 소유자 명령의 판정은 ownerVerified 를 싣든 빼든 같다", () => {
    const existing: OwnerCommandName[] = [
      ...ALL,
      "skills.list",
      "skills.show",
      "skills.approve",
      "skills.switch",
      "browser.login",
      "browser.clear",
      "browser.history",
    ];
    const target: OwnerCommandTarget = { sessionKey: TG_DM_KEY, bindingKey: "telegram:dm:42" };
    for (const command of existing) {
      for (const [isDirect, verified] of [
        [true, true],
        [false, true],
        [true, false],
        [false, false],
      ] as const) {
        const without = authorizeOwnerCommand(command, tgWith(undefined, isDirect, verified), target);
        const withFlag = authorizeOwnerCommand(command, tgWith(verified, isDirect, verified), target);
        expect(withFlag, `${command} direct=${isDirect} owner=${verified}`).toEqual(without);
      }
    }
  });

  // A10 (the table header comment lists the three commands) reads the source as text:
  // test/tooling/core/security/owner-command-access.test.ts.
});

describe("T1588 승인 답 — approval.answer 도 같은 표", () => {
  const tgWith = (flag: boolean | undefined, isDirect: boolean, verified: boolean): OwnerCommandCaller => ({
    source: "channel-message",
    trust: resolveSessionTrust({ ownerVerified: verified, isDirect, sessionKey: TG_DM_KEY, isRegisteredCron: false }),
    ...(flag !== undefined ? { ownerVerified: flag } : {}),
  });

  it("B1 그룹의 소유자(ownerVerified)는 승인에 답할 수 있다", () => {
    expect(authorizeOwnerCommand("approval.answer", tgWith(true, false, true), {})).toEqual({ ok: true });
  });

  it("B2 소유자 1:1 도 통과한다", () => {
    expect(authorizeOwnerCommand("approval.answer", tgWith(true, true, true), {})).toEqual({ ok: true });
  });

  it("B3 ownerVerified 가 false 거나 없으면 trust 가 live-owner 여도 caller 거절", () => {
    for (const isDirect of [true, false]) {
      expect(authorizeOwnerCommand("approval.answer", tgWith(undefined, isDirect, true), {})).toEqual({ ok: false, denial: "caller" });
      expect(authorizeOwnerCommand("approval.answer", tgWith(false, isDirect, true), {})).toEqual({ ok: false, denial: "caller" });
      expect(authorizeOwnerCommand("approval.answer", tgWith(false, isDirect, false), {})).toEqual({ ok: false, denial: "caller" });
    }
  });

  it("B4 대상 조건은 없다 — 포럼 토픽에서도 소유자는 통과한다", () => {
    expect(authorizeOwnerCommand("approval.answer", tgWith(true, true, true), {})).toEqual({ ok: true });
    expect(authorizeOwnerCommand("approval.answer", tgWith(true, true, true), { forumTopic: true })).toEqual({ ok: true });
    expect(authorizeOwnerCommand("approval.answer", tgWith(true, false, true), { forumTopic: true })).toEqual({ ok: true });
  });

  it("B5 gateway 연결은 통과 — 연결 게이트가 전부다", () => {
    expect(authorizeOwnerCommand("approval.answer", RPC, {})).toEqual({ ok: true });
    expect(authorizeOwnerCommand("approval.answer", RPC, { sessionKey: TG_DM_KEY, forumTopic: true })).toEqual({ ok: true });
  });

  // B6 (the table header comment has the approval.answer row) reads the source as text:
  // test/tooling/core/security/owner-command-access.test.ts.
});

describe("T-1683 보관함 표시 — inbox.show 는 검증된 소유자의 1:1 에서만 (그룹에서는 띄우지 않는다)", () => {
  const tgWith = (flag: boolean | undefined, isDirect: boolean, verified: boolean): OwnerCommandCaller => ({
    source: "channel-message",
    trust: resolveSessionTrust({ ownerVerified: verified, isDirect, sessionKey: TG_DM_KEY, isRegisteredCron: false }),
    ...(flag !== undefined ? { ownerVerified: flag } : {}),
  });

  it("T-1683 B14-A1 Telegram 소유자 1:1 은 통과한다", () => {
    expect(authorizeOwnerCommand("inbox.show", tgWith(true, true, true), {})).toEqual({ ok: true });
  });

  it("T-1683 B14-A2 그룹의 소유자(ownerVerified, 1:1 아님)는 caller 거절 — stop 은 여전히 어느 채팅이든 통과", () => {
    expect(authorizeOwnerCommand("inbox.show", tgWith(true, false, true), {})).toEqual({ ok: false, denial: "caller" });
    expect(authorizeOwnerCommand("stop", tgWith(true, false, true), {})).toEqual({ ok: true });
  });

  it("T-1683 B14-A3 두 조건을 모두 요구한다 — ownerVerified 가 없거나 false 거나, trust 가 live-owner 가 아니면 caller 거절", () => {
    expect(authorizeOwnerCommand("inbox.show", tgWith(undefined, true, true), {})).toEqual({ ok: false, denial: "caller" });
    expect(authorizeOwnerCommand("inbox.show", tgWith(false, true, true), {})).toEqual({ ok: false, denial: "caller" });
    expect(authorizeOwnerCommand("inbox.show", tgWith(true, true, false), {})).toEqual({ ok: false, denial: "caller" });
    expect(authorizeOwnerCommand("inbox.show", tgWith(true, false, false), {})).toEqual({ ok: false, denial: "caller" });
    expect(authorizeOwnerCommand("inbox.show", tgWith(false, false, false), {})).toEqual({ ok: false, denial: "caller" });
  });

  it("T-1683 B14-A4 gateway 연결은 어떤 대상이든 거절한다", () => {
    for (const target of [{}, { sessionKey: CLI_KEY, recordedChannel: "cli" as ChannelType }, { bindingKey: "cli:default" }]) {
      expect(authorizeOwnerCommand("inbox.show", RPC, target).ok).toBe(false);
    }
  });

  it("T-1683 B14-A6 채널 메시지의 대상 조건은 없다 — 대상 모양과 무관하게 소유자 1:1 은 통과", () => {
    for (const target of [{}, { sessionKey: TG_DM_KEY, recordedChannel: "telegram" as ChannelType }, { bindingKey: "telegram:42" }, { forumTopic: true }]) {
      expect(authorizeOwnerCommand("inbox.show", tgWith(true, true, true), target)).toEqual({ ok: true });
    }
  });
});

describe("T-2400 `/model` 열기 — model.choose 는 소유자 1:1", () => {
  it("P1·P2 소유자 1:1 은 토픽이어도 통과한다", () => {
    expect(authorizeOwnerCommand("model.choose", TG_OWNER_DM, {})).toEqual({ ok: true });
    expect(authorizeOwnerCommand("model.choose", TG_OWNER_DM, { forumTopic: true })).toEqual({ ok: true });
  });

  it.each(TG_OTHERS)("P3 %s 는 caller 거절", (_name, caller) => {
    expect(authorizeOwnerCommand("model.choose", caller, {})).toEqual({ ok: false, denial: "caller" });
  });

  it("P4 gateway 연결은 받지 않는다 — CLI 는 model.default 다", () => {
    expect(authorizeOwnerCommand("model.choose", RPC, {}).ok).toBe(false);
  });
});
