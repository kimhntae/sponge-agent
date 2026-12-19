import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALL_CHANNEL_DESCRIPTORS } from "../../../src/adapters/channels/descriptors.js";
import { channelLabel, createDailyLogRecorder } from "../../../src/app/projects/daily-log-recorder.js";
import { ProjectStore } from "../../../src/platform/projects/store.js";
import { PersonalLayerWriter } from "../../../src/platform/projects/personal-layer-writer.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { HookContext, RunEndHookContext } from "../../../src/contracts/hooks/hook-types.js";
import { dailyLogFileName, withoutChannelEntries } from "../../../src/core/projects/daily-log.js";
import { LOCAL_CHANNEL_TYPE } from "../../../src/contracts/channels/local-channel.js";
import { claimedByAnyChannel, inferDeliveryTarget } from "../../../src/core/routing/channel-ownership.js";
import { projectIdOfSessionKey } from "../../../src/core/routing/session-key.js";
import { telegramDescriptor } from "../../../src/adapters/channels/telegram/session-key.js";
import { TELEGRAM_KEY_TABLE } from "../../fixtures/telegram-session-key-table.js";

let dataDir: string;
let store: ProjectStore;
let writer: PersonalLayerWriter;

const NOW = new Date(2026, 6, 6, 10, 30);

function afterRun(payload: Partial<HookContext["payload"]> & { sessionKey: string }): HookContext {
  return {
    point: "after_run",
    payload: {
      runId: "run-1",
      message: "질문 원문",
      requestSummary: "질문 원문",
      responseSummary: "응답 요지",
      status: "completed",
      ...payload,
    },
  } as HookContext;
}

function readTodayLog(project: string): string {
  return readFileSync(
    path.join(store.projectDir(project), "memory", "logs", dailyLogFileName(NOW)),
    "utf-8",
  );
}

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "sponge-recorder-"));
  store = new ProjectStore({ dataDir });
  writer = new PersonalLayerWriter(store);
  store.createProject({ name: "stocks", tone: "concise and natural." });
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe("DailyLogRecorder (D17 [대화] 자동 기록)", () => {
  it("main 세션 completed run → 형식에 맞는 한 줄 append", async () => {
    const recorder = createDailyLogRecorder({
      store,
      writer,
      getSessionTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channels: ALL_CHANNEL_DESCRIPTORS,
      logger: new InMemoryStructuredLogger(),
      now: () => NOW,
    });
    await recorder(afterRun({ sessionKey: "project:stocks:cli:main" }));

    const log = readTodayLog("stocks");
    expect(log).toContain('- 10:30 [cli] chat: "질문 원문" → 응답 요지');
  });

  it("aborted·error 종단 경로도 기록된다", async () => {
    const recorder = createDailyLogRecorder({
      store,
      writer,
      getSessionTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channels: ALL_CHANNEL_DESCRIPTORS,
      logger: new InMemoryStructuredLogger(),
      now: () => NOW,
    });
    await recorder(
      afterRun({ sessionKey: "project:stocks:cli:main", status: "aborted", responseSummary: "[중단됨: timeout]" }),
    );
    await recorder(
      afterRun({ sessionKey: "project:stocks:cli:main", status: "error", responseSummary: "[오류: boom]" }),
    );
    const log = readTodayLog("stocks");
    expect(log).toContain("[중단됨: timeout]");
    expect(log).toContain("[오류: boom]");
  });

  it("shared 세션은 기록하지 않는다 (D16 쓰기 격리)", async () => {
    const recorder = createDailyLogRecorder({
      store,
      writer,
      getSessionTrust: () => ({ reach: "third-party", trust: "third-party" }),
      channels: ALL_CHANNEL_DESCRIPTORS,
      logger: new InMemoryStructuredLogger(),
      now: () => NOW,
    });
    await recorder(afterRun({ sessionKey: "project:stocks:tg:999" }));
    expect(() => readTodayLog("stocks")).toThrow(); // 파일 자체가 없어야 함
  });

  it("audience 미판정 → shared 취급 (fail-closed)", async () => {
    const recorder = createDailyLogRecorder({
      store,
      writer,
      getSessionTrust: () => undefined,
      channels: ALL_CHANNEL_DESCRIPTORS,
      logger: new InMemoryStructuredLogger(),
      now: () => NOW,
    });
    await recorder(afterRun({ sessionKey: "project:stocks:cli:main" }));
    expect(() => readTodayLog("stocks")).toThrow();
  });

  it("미등록 프로젝트는 파일을 만들지 않는다", async () => {
    const recorder = createDailyLogRecorder({
      store,
      writer,
      getSessionTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channels: ALL_CHANNEL_DESCRIPTORS,
      logger: new InMemoryStructuredLogger(),
      now: () => NOW,
    });
    await recorder(afterRun({ sessionKey: "project:ghost:cli:main" }));
    expect(() => readTodayLog("ghost")).toThrow();
  });

  it("telegram 세션은 [telegram] 라벨", async () => {
    const recorder = createDailyLogRecorder({
      store,
      writer,
      getSessionTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channels: ALL_CHANNEL_DESCRIPTORS,
      logger: new InMemoryStructuredLogger(),
      now: () => NOW,
    });
    await recorder(afterRun({ sessionKey: "project:stocks:tg:12345" }));
    expect(readTodayLog("stocks")).toContain("[telegram]");
  });

  it("append 실패는 run에 영향 없이 오류 로그만 남긴다 (침묵 금지)", async () => {
    const errorSpy = vi.fn();
    const logger = {
      info: vi.fn(), warn: vi.fn(), error: errorSpy, debug: vi.fn(),
      child: vi.fn().mockReturnThis(),
    } as never;
    vi.spyOn(writer, "appendDailyLog").mockImplementation(() => {
      throw new Error("disk full");
    });
    const recorder = createDailyLogRecorder({
      store,
      writer,
      getSessionTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channels: ALL_CHANNEL_DESCRIPTORS,
      logger,
      now: () => NOW,
    });
    await expect(recorder(afterRun({ sessionKey: "project:stocks:cli:main" }))).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith(
      "project.dailylog.append_failed",
      expect.objectContaining({ projectId: "stocks" }),
    );
  });

  it("등록한 채널의 세션은 그 채널의 라벨, 빼면 rest 첫 조각 그대로", async () => {
    const fixture = {
      channelType: "telegram" as const,
      label: "fixture",
      conversationLabel: "Fixture",
      drawsTables: false,
      ownerCommands: [],
      ownsSessionKey: (key: string) => key === "project:stocks:fx:1",
      isBindingKey: () => false,
      classifySeat: () => undefined,
    };
    const record = (channels: readonly (typeof fixture)[]) =>
      createDailyLogRecorder({
        store,
        writer,
        getSessionTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
        channels,
        logger: new InMemoryStructuredLogger(),
        now: () => NOW,
      })(afterRun({ sessionKey: "project:stocks:fx:1" }));

    await record([fixture]);
    expect(readTodayLog("stocks")).toContain("[fixture]");
    await record([]);
    expect(readTodayLog("stocks")).toContain("[fx]");
  });
});

// T-065 — 라벨은 소유 판정(ownsSessionKey)에서 나온다. 소유·라벨·받는 곳 추정 세 곳이 같은 표에 같은 답을 낸다.
describe("T-065 판정 표 — 소유·로그 라벨·받는 곳 추정이 같은 답", () => {
  const lastLabel = (project: string): string | undefined => {
    const lines = readTodayLog(project).trim().split("\n");
    return /\[([^\]]+)\]/.exec(lines[lines.length - 1] ?? "")?.[1];
  };

  it("표의 각 키 — 라벨은 표대로, 세 판정의 텔레그램 여부가 일치한다", async () => {
    store.createProject({ name: "daily", tone: "concise and natural." });
    store.createProject({ name: "tg", tone: "concise and natural." });
    const recorder = createDailyLogRecorder({
      store,
      writer,
      getSessionTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channels: ALL_CHANNEL_DESCRIPTORS,
      logger: new InMemoryStructuredLogger(),
      now: () => NOW,
    });
    for (const row of TELEGRAM_KEY_TABLE) {
      await recorder(afterRun({ sessionKey: row.key }));
      const label = lastLabel(projectIdOfSessionKey(row.key));
      expect(label, row.id).toBe(row.label);

      const owned = claimedByAnyChannel(ALL_CHANNEL_DESCRIPTORS, row.key);
      const inferredTelegram = inferDeliveryTarget(ALL_CHANNEL_DESCRIPTORS, row.key).channelType === "telegram";
      const labelledTelegram = label === telegramDescriptor.label;
      expect([owned, inferredTelegram, labelledTelegram], row.id).toEqual([owned, owned, owned]);
      expect(owned, row.id).toBe(row.target !== undefined);
    }
  });

  it("텔레그램 기술자를 빼면 텔레그램 키도 텔레그램 라벨이 아니다 — 라벨의 원본은 기술자다", async () => {
    store.createProject({ name: "daily", tone: "concise and natural." });
    const recorder = createDailyLogRecorder({
      store,
      writer,
      getSessionTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channels: [],
      logger: new InMemoryStructuredLogger(),
      now: () => NOW,
    });
    await recorder(afterRun({ sessionKey: "project:daily:tg:123" }));
    expect(lastLabel("daily")).not.toBe(telegramDescriptor.label);
  });
});

// T-1151: 맥락 조립이 "이 대화의 항목"을 거를 때 쓰는 라벨은 기록자가 쓴 라벨과 같은 함수에서 나온다.
describe("DLR-LBL-1 기록 라벨과 거르는 라벨이 같다 (T-1151)", () => {
  it("표의 각 키와 CLI 키 — 기록된 줄의 라벨이 channelLabel 과 같다", async () => {
    store.createProject({ name: "daily", tone: "concise and natural." });
    store.createProject({ name: "tg", tone: "concise and natural." });
    const recorder = createDailyLogRecorder({
      store,
      writer,
      getSessionTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channels: ALL_CHANNEL_DESCRIPTORS,
      logger: new InMemoryStructuredLogger(),
      now: () => NOW,
    });
    for (const key of ["project:daily:cli:main", "agent:local:1", ...TELEGRAM_KEY_TABLE.map((row) => row.key)]) {
      await recorder(afterRun({ sessionKey: key }));
      const lines = readTodayLog(projectIdOfSessionKey(key)).trim().split("\n");
      const written = /\[([^\]]+)\]/.exec(lines[lines.length - 1] ?? "")?.[1];
      expect(written, key).toBe(channelLabel(key, ALL_CHANNEL_DESCRIPTORS));
    }
  });
});

// T-1610: 채널도 프로젝트 키도 아닌 세션은 로컬 채널 이름 cli 로 적힌다(옛 ws 가 아니다).
describe("T-1610 로컬 폴백 라벨은 cli", () => {
  it("프로젝트 키가 아닌 세션 키의 라벨은 cli 이고, cli: 키도 cli 다", () => {
    expect(channelLabel("agent:local:1", ALL_CHANNEL_DESCRIPTORS)).toBe(LOCAL_CHANNEL_TYPE);
    expect(channelLabel("agent:local:1", [])).toBe("cli");
    expect(channelLabel("project:stocks:cli:main", ALL_CHANNEL_DESCRIPTORS)).toBe("cli");
    expect(channelLabel("project:stocks:fx:1", [])).toBe("fx");
  });

  it("기록된 줄이 [cli] 이고, 그 라벨로 거르면 방금 기록한 줄이 빠진다", async () => {
    const key = "agent:local:1";
    const project = projectIdOfSessionKey(key);
    if (!store.loadManifest(project).ok) store.createProject({ name: project, tone: "concise and natural." });
    await createDailyLogRecorder({
      store,
      writer,
      getSessionTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channels: ALL_CHANNEL_DESCRIPTORS,
      logger: new InMemoryStructuredLogger(),
      now: () => NOW,
    })(afterRun({ sessionKey: key }));
    const log = readTodayLog(project);
    expect(log).toContain("[cli] chat:");
    expect(log).not.toContain("[ws]");
    expect(withoutChannelEntries(log, channelLabel(key, ALL_CHANNEL_DESCRIPTORS))).not.toContain("질문 원문");
  });
});

describe("T-1826 EQ-DL 신뢰 등급별 일일 기록 — 능력 표를 읽어도 지금과 같다", () => {
  it.each([
    ["live-owner", true],
    ["deferred-owner", false],
    ["third-party", false],
  ] as const)("PM-25 T-1826 EQ-DL %s → 기록 %s", async (trust, recorded) => {
    const recorder = createDailyLogRecorder({
      store,
      writer,
      getSessionTrust: () => ({ reach: trust === "third-party" ? "third-party" : "owner-only", trust }),
      channels: ALL_CHANNEL_DESCRIPTORS,
      logger: new InMemoryStructuredLogger(),
      now: () => NOW,
    });
    await recorder(afterRun({ sessionKey: "project:stocks:cli:main" }));
    if (recorded) expect(readTodayLog("stocks")).toContain('"질문 원문"');
    else expect(() => readTodayLog("stocks")).toThrow();
  });
});

describe("DailyLogRecorder — 발췌는 마지막 글에서 (T-2002)", () => {
  const record = async (payload: Partial<RunEndHookContext>) => {
    const recorder = createDailyLogRecorder({
      store,
      writer,
      getSessionTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channels: ALL_CHANNEL_DESCRIPTORS,
      logger: new InMemoryStructuredLogger(),
      now: () => NOW,
    });
    await recorder(afterRun({ sessionKey: "project:stocks:cli:main", ...payload }));
    return readTodayLog("stocks").trimEnd().split("\n").at(-1)!.split(" → ")[1];
  };

  it("D1 도구 앞에서 한 말 대신 결론을 남긴다", async () => {
    expect(await record({ responseSummary: "확인해 보겠습니다.\n\n결론", lastTextStart: 12 })).toBe("결론");
  });

  it("D2 자리가 없으면 앞에서부터다", async () => {
    expect(await record({ responseSummary: "확인해 보겠습니다.\n\n결론" })).toBe("확인해 보겠습니다. 결론");
  });

  it("D3 마지막 글만 1,000자로 자른다", async () => {
    const kept = await record({ responseSummary: `${"앞".repeat(1500)}\n\n${"끝".repeat(1200)}`, lastTextStart: 1502 });
    expect(kept).toBe(`${"끝".repeat(999)}…`);
  });

  it.each(["[error: boom]", "[aborted: timeout]"])("D4 %s 는 그대로다", async (responseSummary) => {
    expect(await record({ responseSummary })).toBe(responseSummary);
  });
});
