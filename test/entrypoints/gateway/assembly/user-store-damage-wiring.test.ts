/**
 * T-1318 — 조립(`assembleState`)된 세 저장소(되돌리기 후보·대화 목록·구조 리뷰)의 손상이 소유자 알림 한 경로
 * (`notifyOwnerEverywhere` — notice delivery 의 owner 주소)로 나간다. 테스트가 스토어를 직접 만들면 `state.ts` 의
 * 주입이 빠져도 통과하므로 조립된 것을 쓴다. 좌석 파일(`sessions.json`)은 알리지 않는다.
 * T-1345 — 대화 목록에서 스키마에 안 맞아 빠진 대화도 사본을 만든 그 한 번 같은 경로로 알린다(좌석 파일은 여전히 알리지 않는다).
 */
import { chmodSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assembleFoundationRecorded } from "../../../helpers/log-sink.js";
import { assembleState } from "../../../../src/entrypoints/gateway/assembly/state.js";
import {
  notifyOwnerEverywhere,
  wireUserStoreDamageNotice,
} from "../../../../src/entrypoints/gateway/assembly/out-of-band.js";
import { getDefaultConfigPath } from "../../../../src/platform/config/default-paths.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";
import type { DeliveryOutcome, NoticeDelivery } from "../../../../src/contracts/cron/delivery.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { cleanupDirAsync, makeTempDirAsync } from "../../../helpers/temp-dir.js";
import { userStoreDamageLine } from "../../../../src/entrypoints/gateway/gateway-text.js";

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

const saved = { data: process.env["SPONGE_DATA_DIR"], cwd: process.env["SPONGE_WORKING_DIR"] };
let dir: string;

beforeEach(async () => {
  dir = await makeTempDirAsync("sponge-user-store-damage-");
  process.env["SPONGE_DATA_DIR"] = path.join(dir, "data");
  process.env["SPONGE_WORKING_DIR"] = path.join(dir, "work");
  await mkdir(path.dirname(getDefaultConfigPath()), { recursive: true });
});
afterEach(async () => {
  if (saved.data === undefined) delete process.env["SPONGE_DATA_DIR"];
  else process.env["SPONGE_DATA_DIR"] = saved.data;
  if (saved.cwd === undefined) delete process.env["SPONGE_WORKING_DIR"];
  else process.env["SPONGE_WORKING_DIR"] = saved.cwd;
  await cleanupDirAsync(dir);
});

async function assemble() {
  const foundation = await assembleFoundationRecorded({ exit: () => undefined, stderr: () => undefined, osLocale: { env: {}, platform: "linux" } });
  const state = await assembleState({
    dataLayoutPaths: foundation.dataLayoutPaths,
    logger: foundation.logger,
    spongeConfig: foundation.spongeConfig,
    injectionScan: foundation.injectionScan,
    hookRegistry: foundation.hookRegistry,
    credentialMonitor: foundation.credentialMonitor,
    globalToolRules: foundation.globalToolRules,
    locale: "ko",
    // Only a run calls the runtime's profile closures; this test runs none.
    profilesAccessor: {} as never,
    installRoot: undefined,
  });
  expect(state.projectStore.createProject({ name: "alpha", tone: "concise and natural." }).ok).toBe(true);
  const layout = dataLayout(foundation.dataLayoutPaths.root);
  const notices: Parameters<NoticeDelivery>[0][] = [];
  const deliverNotice: NoticeDelivery = async (notice) => {
    notices.push(notice);
    return { status: "held" };
  };
  const connect = () =>
    wireUserStoreDamageNotice({
      logger: foundation.logger,
      userStoreDamage: state.userStoreDamage,
      deliverNotice,
      recordOutOfBand: { record: () => undefined } as never,
    });
  return { state, layout, notices, connect };
}

function put(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

type Harness = Awaited<ReturnType<typeof assemble>>;
const CASES: { store: string; fileOf: (h: Harness) => string; trigger: (h: Harness) => Promise<void> }[] = [
  {
    store: "rollbackCandidates",
    fileOf: (h) => h.state.projectStore.rollbackCandidatesFile("alpha"),
    trigger: async (h) => {
      h.state.rollbackCandidates.save("alpha", []);
    },
  },
  {
    store: "conversationList",
    fileOf: (h) => h.layout.projectState("alpha").conversationListFile,
    trigger: async (h) => {
      h.state.sessionStore.getOrCreateSession("project:alpha:cli:main");
      await h.state.sessionStore.settleAll();
    },
  },
  {
    store: "structureReview",
    fileOf: (h) => h.layout.projectStructureReview("alpha").stateFile,
    trigger: async (h) => {
      h.state.structureReviewStore.writeState("alpha", { version: 1 });
    },
  },
];

describe("사용자 데이터 저장소 손상 알림 배선 (T-1318)", () => {
  it.each(CASES)("USD-W-1·2 $store — 조립된 스토어의 손상이 owner 주소 알림 1건, 문구에 옮긴 경로", async (c) => {
    const h = await assemble();
    const file = c.fileOf(h);
    put(file, "{not json");
    h.connect();
    await c.trigger(h);
    await vi.waitFor(() => expect(h.notices).toHaveLength(1));
    const [notice] = h.notices;
    expect(notice!.address).toEqual({ kind: "owner", projectId: "alpha" });
    expect(notice!.kind).toBe("notice");
    expect(notice!.text).toContain(`${file}.corrupt-`);
    expect(notice!.text).toContain("alpha");
  });

  it("USD-W-3 연결 전에 일어난 손상은 연결 뒤 정확히 1건", async () => {
    const h = await assemble();
    put(CASES[0]!.fileOf(h), "{not json");
    await CASES[0]!.trigger(h);
    expect(h.notices).toEqual([]);
    h.connect();
    await vi.waitFor(() => expect(h.notices).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 10));
    expect(h.notices).toHaveLength(1);
  });

  it("USD-W-4 좌석 파일(sessions.json)만 깨지면 소유자 알림이 없다", async () => {
    const h = await assemble();
    put(h.layout.projectState("alpha").sessionStoreFile, "{not json");
    h.connect();
    h.state.sessionStore.getOrCreateSession("project:alpha:cli:main");
    await h.state.sessionStore.settleAll();
    expect(h.notices).toEqual([]);
  });

  it("USD-W-4 좌석 파일(sessions.json)에 거부 항목만 있어도 소유자 알림이 없다 (T-1345)", async () => {
    const h = await assemble();
    put(
      h.layout.projectState("alpha").sessionStoreFile,
      JSON.stringify({ "project:alpha:cli:main": { sessionId: "seat-a", updatedAt: 1 }, "project:alpha:cli:x": { sessionId: 5 } }),
    );
    h.connect();
    h.state.sessionStore.getOrCreateSession("project:alpha:cli:main");
    await h.state.sessionStore.settleAll();
    await new Promise((r) => setTimeout(r, 10));
    expect(h.notices).toEqual([]);
  });

  it("USD-W-7 조립된 대화 목록의 거부 항목 → 소유자 알림 정확히 1건, 문구에 빠진 수와 그 파일 경로 — 항목은 파일에 남는다 (T-1345 → T-1627)", async () => {
    const h = await assemble();
    const file = h.layout.projectState("alpha").conversationListFile;
    put(file, JSON.stringify({ version: 1, conversations: { bad0: { foo: 0 }, bad1: { foo: 1 } } }));
    for (let i = 0; i < 2; i++) {
      h.state.sessionStore.getOrCreateSession("project:alpha:cli:main");
      await h.state.sessionStore.settleAll();
    }
    h.connect();
    await vi.waitFor(() => expect(h.notices).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 10));
    expect(h.notices).toHaveLength(1);
    const [notice] = h.notices;
    expect(notice!.address).toEqual({ kind: "owner", projectId: "alpha" });
    expect(notice!.text).toContain(file);
    expect(notice!.text).not.toContain(".corrupt-");
    expect(notice!.text).toContain("2");
    const onDisk = JSON.parse(readFileSync(file, "utf-8")) as { conversations: Record<string, unknown> };
    expect(onDisk.conversations["bad0"]).toStrictEqual({ foo: 0 });
    expect(onDisk.conversations["bad1"]).toStrictEqual({ foo: 1 });
  });

  it.skipIf(isRoot)("USD-W-6 옮기지 못하는 깨진 대화 목록 — quarantine_failed 문구가 원래 경로로 기동당 1건 (T-1344)", async () => {
    const h = await assemble();
    const file = h.layout.projectState("alpha").conversationListFile;
    put(file, "{not json");
    const folder = path.dirname(file);
    chmodSync(folder, 0o555);
    try {
      h.connect();
      for (let i = 0; i < 2; i++) {
        expect(() => h.state.sessionStore.getOrCreateSession("project:alpha:cli:main")).toThrow();
      }
      await vi.waitFor(() => expect(h.notices).toHaveLength(1));
      await new Promise((r) => setTimeout(r, 10));
      expect(h.notices).toHaveLength(1);
      expect(h.notices[0]!.address).toEqual({ kind: "owner", projectId: "alpha" });
      expect(h.notices[0]!.text).toBe(
        userStoreDamageLine("ko", { store: "conversationList", kind: "quarantine_failed", projectId: "alpha", path: file }),
      );
      expect(readFileSync(file, "utf-8")).toBe("{not json");
    } finally {
      chmodSync(folder, 0o700);
    }
  });

  // USD-W-5 (the wiring sits after assembleTelegram in start.ts) reads start.ts as text:
  // test/tooling/entrypoints/gateway/assembly/user-store-damage-wiring.test.ts.
});

describe("notifyOwnerEverywhere — 코드가 소유자에게 알리는 한 경로 (T-1318 로 out-of-band 로 옮김)", () => {
  function harness(outcome: DeliveryOutcome) {
    const logger = new InMemoryStructuredLogger();
    const deliverNotice = vi.fn<NoticeDelivery>(async () => outcome);
    const record = vi.fn((_key: string, _kind: string, _text: string) => undefined);
    return { logger, deliverNotice, record, deps: { logger, deliverNotice, recordOutOfBand: { record } as never } };
  }

  it("USD-OOB-1 owner 주소·notice 종류로 한 번 보내고, 놓인 대화마다 한 번 기록한다", async () => {
    const h = harness({ status: "delivered", landedKeys: ["k1", "k2", "k1"] });
    await notifyOwnerEverywhere(h.deps, "alpha", "line", "x.failed");
    expect(h.deliverNotice.mock.calls).toEqual([[{ address: { kind: "owner", projectId: "alpha" }, text: "line", kind: "notice" }]]);
    expect(h.record.mock.calls).toEqual([
      ["k1", "notice", "line"],
      ["k2", "notice", "line"],
    ]);
  });

  it("USD-OOB-2 전달되지 않으면 기록하지 않고 던지지 않는다 — 잃으면 failedEvent 로그", async () => {
    const held = harness({ status: "held" });
    await expect(notifyOwnerEverywhere(held.deps, "alpha", "line", "x.failed")).resolves.toBeUndefined();
    expect(held.record).not.toHaveBeenCalled();
    const lost = harness({ status: "lost", reason: "nowhere" });
    await notifyOwnerEverywhere(lost.deps, "alpha", "line", "x.failed");
    expect(lost.record).not.toHaveBeenCalled();
    expect(lost.logger.snapshot().filter((e) => e.event === "x.failed")).toHaveLength(1);
  });
});
