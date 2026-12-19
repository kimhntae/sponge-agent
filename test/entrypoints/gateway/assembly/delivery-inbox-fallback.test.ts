/**
 * T-857 — a security alert or a skill re-approval notice whose send fails is kept in the target project's inbox
 * instead of being dropped. T-1227: the fallback is inside the notice delivery itself (no wrapper), and when the
 * inbox cannot keep it either the delivery does not throw — it resolves to `lost` with a warning.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createOutOfBandDelivery } from "../../../../src/entrypoints/gateway/assembly/out-of-band.js";
import { chatIdToSessionKey, telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import type { ChannelAdapter } from "../../../../src/contracts/channels/adapter.js";
import type { MissedNotificationKind } from "../../../../src/contracts/gateway/missed-notifications.js";
import { MissedInbox } from "../../../../src/platform/projects/missed-inbox.js";
import { ProjectStore } from "../../../../src/platform/projects/store.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { withTelegramOrigin } from "../../../helpers/telegram-origin-fake.js";

const CHAT = 4242;
const ALERT = "🚨 보호 대상이 바뀌었습니다";
let dataDir: string;

beforeEach(() => {
  dataDir = makeTempDir("sponge-oob-fallback-");
});
afterEach(() => {
  cleanupDir(dataDir);
});

function assemble(project = "crawl") {
  const logger = new InMemoryStructuredLogger();
  const projectStore = new ProjectStore({ dataDir });
  projectStore.createProject({ name: "crawl", tone: "concise and natural." });
  projectStore.setBinding(telegramBindingKey(CHAT), "crawl");
  const missedInbox = new MissedInbox({
    projectDir: (id) => projectStore.projectDir(id),
    inboxFile: (id) => projectStore.missedInboxFile(id),
    takenFile: (id) => projectStore.missedInboxTakenFile(id),
    logger,
  });
  const channels = new Map<string, ChannelAdapter>();
  const deliverNotice = createOutOfBandDelivery(
    { logger, locale: "ko", projectStore, missedInbox, channels },
    { gateway: { get: () => undefined } } as unknown as Parameters<typeof createOutOfBandDelivery>[1],
  );
  const target = { channelType: "telegram" as const, sessionKey: chatIdToSessionKey(CHAT, project) };
  const deliver = (text: string, kind: MissedNotificationKind) => deliverNotice({ address: { kind: "origin", target }, text, kind });
  return { channels, missedInbox, logger, deliver, target };
}

describe("보안 경고·재승인 안내 전송 실패 → 보관함 (T-857)", () => {
  it("보안 경고 전송이 실패하면 그 프로젝트 보관함에 securityAlert 로 남는다", async () => {
    const h = assemble();
    await expect(h.deliver(ALERT, "securityAlert")).resolves.toEqual({ status: "held" });
    const items = h.missedInbox.take("crawl")?.items ?? [];
    expect(items.map((i) => [i.kind, i.text, i.sessionKey])).toEqual([["securityAlert", ALERT, h.target.sessionKey]]);
    expect(h.logger.snapshot().some((e) => e.event === "gateway.oob.delivery_failed")).toBe(true);
  });

  it("재승인 안내 전송이 실패하면 notice 종류로 남는다", async () => {
    const h = assemble();
    await h.deliver("스킬 재승인이 필요합니다", "notice");
    expect(h.missedInbox.take("crawl")?.items.map((i) => i.kind)).toEqual(["notice"]);
  });

  it("전송이 성공하면 보관함에 아무것도 남지 않는다", async () => {
    const h = assemble();
    h.channels.set("telegram", withTelegramOrigin({ start: async () => undefined, stop: async () => undefined, sendText: async () => undefined, sendTyping: async () => undefined }));
    await expect(h.deliver(ALERT, "securityAlert")).resolves.toEqual({ status: "delivered", landedKeys: [h.target.sessionKey] });
    expect(h.missedInbox.take("crawl")).toBeUndefined();
  });

  it("보관함에도 못 넣으면(없는 프로젝트) 던지지 않고 lost 와 warn 을 남긴다 (T-1227: 원래 오류를 던지던 것)", async () => {
    const h = assemble("ghost");
    await expect(h.deliver(ALERT, "securityAlert")).resolves.toEqual({ status: "lost", reason: expect.stringMatching(/absent/) });
    expect(h.logger.snapshot().some((e) => e.event === "gateway.oob.delivery_failed")).toBe(true);
    expect(h.logger.snapshot().filter((e) => e.event === "gateway.notice.lost")).toEqual([
      expect.objectContaining({ level: "warn", projectId: "ghost", kind: "securityAlert" }),
    ]);
  });

  // The start.ts wiring case reads start.ts as text: test/tooling/entrypoints/gateway/assembly/delivery-inbox-fallback.test.ts.
});
