/**
 * T-1550 — Telegram 수신이 failed 로 굳으면 Telegram 없이 읽을 자리에 알린다(`createReceiveFailedNotice`).
 *
 * 열린 CLI 창의 프로젝트마다 한 번, 창이 없으면 기본 프로젝트 하나 — 소유자 알림 한 경로(`notifyOwnerEverywhere`)로,
 * Telegram 자리는 건너뛴다(받지 못하는 채널을 "읽음"으로 세지 않는다). 받은 자리가 없으면 그 경로가 보관함에 둔다.
 */
import { describe, expect, it, vi } from "vitest";
import { createReceiveFailedNotice } from "../../../../src/entrypoints/gateway/assembly/telegram.js";
import { notifyOwnerEverywhere } from "../../../../src/entrypoints/gateway/assembly/out-of-band.js";
import { gatewayText } from "../../../../src/entrypoints/gateway/gateway-text.js";
import type { DeliveryOutcome, NoticeDelivery } from "../../../../src/contracts/cron/delivery.js";
import { DEFAULT_PROJECT_ID } from "../../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";

const LOG = "/home/u/.sponge/logs/daemon.log";
const flush = () => new Promise((r) => setTimeout(r, 0));

function rig(open: string[], outcome: DeliveryOutcome = { status: "held" }) {
  const deliverNotice = vi.fn<NoticeDelivery>(async () => outcome);
  const recordOutOfBand = { record: vi.fn(), recordInbox: vi.fn() };
  const logger = new InMemoryStructuredLogger();
  const notify = createReceiveFailedNotice({
    logger,
    locale: "ko",
    deliverNotice,
    recordOutOfBand,
    openProjects: () => new Set(open),
    logPath: LOG,
  });
  return { notify, deliverNotice, recordOutOfBand, logger };
}

describe("createReceiveFailedNotice (T-1550)", () => {
  it("RFN-02 열린 창이 없으면 기본 프로젝트 하나에, Telegram 을 건너뛰고 — 문구는 channelReceiveFailed", async () => {
    const r = rig([]);
    r.notify("409: Conflict");
    await flush();
    expect(r.deliverNotice).toHaveBeenCalledExactlyOnceWith({
      address: { kind: "owner", projectId: DEFAULT_PROJECT_ID, skipSurfaces: ["telegram"] },
      text: gatewayText("ko").channelReceiveFailed("Telegram", LOG),
      kind: "notice",
    });
  });

  it("RFN-03 창 P·Q 가 열려 있으면 P·Q 에 한 번씩, 기본 프로젝트에는 가지 않는다", async () => {
    const r = rig(["p", "q"], { status: "delivered", landedKeys: [] });
    r.notify("401: Unauthorized");
    await flush();
    const projects = r.deliverNotice.mock.calls.map(([n]) => (n.address.kind === "owner" ? n.address.projectId : "?"));
    expect(projects.sort()).toEqual(["p", "q"]);
    for (const [n] of r.deliverNotice.mock.calls) {
      expect(n.address).toMatchObject({ skipSurfaces: ["telegram"] });
    }
  });

  it("SKS-04 notifyOwnerEverywhere — 새 인자가 없으면 주소에 칸이 없고, 주면 그대로 넘긴다", async () => {
    const deliverNotice = vi.fn<NoticeDelivery>(async () => ({ status: "held" }));
    const deps = { logger: new InMemoryStructuredLogger(), deliverNotice, recordOutOfBand: { record: vi.fn(), recordInbox: vi.fn() } };
    await notifyOwnerEverywhere(deps, "daily", "줄", "x.failed");
    expect(deliverNotice.mock.calls[0]![0].address).toEqual({ kind: "owner", projectId: "daily" });
    await notifyOwnerEverywhere(deps, "daily", "줄", "x.failed", ["telegram"]);
    expect(deliverNotice.mock.calls[1]![0].address).toEqual({ kind: "owner", projectId: "daily", skipSurfaces: ["telegram"] });
  });
});
