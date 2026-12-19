/**
 * T-1229 9b — 조립(`assembleState`)이 기동 때 지난 종료로 남은 `.taken` 을 받은편지함 앞에 되돌린다.
 * 테스트가 `MissedInbox` 를 직접 만들면 `state.ts` 의 기동 복원 배선이 빠져도 통과한다.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assembleFoundationRecorded } from "../../../helpers/log-sink.js";
import { assembleState } from "../../../../src/entrypoints/gateway/assembly/state.js";
import { getDefaultConfigPath } from "../../../../src/platform/config/default-paths.js";
import { cleanupDirAsync, makeTempDirAsync } from "../../../helpers/temp-dir.js";
import { buildSessionInitHandler } from "../../../../src/adapters/gateway/handlers/session-init-handler.js";
import { createMissedDelivery } from "../../../../src/app/projects/missed-delivery.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { CommandLaneRegistry } from "../../../../src/core/concurrency/command-lane.js";

describe("assembleState — 끊긴 전달을 기동 때 되돌린다 (T-1229)", () => {
  const saved = { data: process.env["SPONGE_DATA_DIR"], cwd: process.env["SPONGE_WORKING_DIR"] };
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDirAsync("sponge-missed-inbox-wiring-");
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
    return assembleState({
      dataLayoutPaths: foundation.dataLayoutPaths,
      logger: foundation.logger,
      spongeConfig: foundation.spongeConfig,
      injectionScan: foundation.injectionScan,
      hookRegistry: foundation.hookRegistry,
      credentialMonitor: foundation.credentialMonitor,
      globalToolRules: foundation.globalToolRules,
      locale: foundation.locale,
      // Only a run calls the runtime's profile closures; this test runs none.
      profilesAccessor: {} as never,
      installRoot: undefined,
    });
  }

  it("MI-BOOT 남은 .taken 은 기동 뒤 원 파일 앞에 있고 .taken 은 없다 — 다른 프로젝트는 그대로", async () => {
    const first = await assemble();
    expect(first.projectStore.createProject({ name: "alpha", tone: "concise and natural." }).ok).toBe(true);
    expect(first.projectStore.createProject({ name: "beta", tone: "concise and natural." }).ok).toBe(true);
    const a = { kind: "notice", sessionKey: "project:alpha:cli:main", text: "a", ts: 1 };
    const b = { kind: "notice", sessionKey: "project:alpha:cli:main", text: "b", ts: 2 };
    writeFileSync(first.projectStore.missedInboxTakenFile("alpha"), JSON.stringify({ items: [a], dropped: 0 }));
    writeFileSync(first.projectStore.missedInboxFile("alpha"), JSON.stringify({ items: [b], dropped: 0 }));
    const betaInbox = first.projectStore.missedInboxFile("beta");
    writeFileSync(betaInbox, JSON.stringify({ items: [b], dropped: 0 }));
    const betaBefore = readFileSync(betaInbox, "utf-8");

    const restarted = await assemble();

    expect(existsSync(restarted.projectStore.missedInboxTakenFile("alpha"))).toBe(false);
    expect(JSON.parse(readFileSync(restarted.projectStore.missedInboxFile("alpha"), "utf-8"))).toEqual({
      items: [a, b],
      dropped: 0,
    });
    expect(readFileSync(betaInbox, "utf-8")).toBe(betaBefore);
    expect(restarted.missedInbox.take("alpha")).toEqual({ items: [a, b], dropped: 0 });
  });

  it("T-1566 projects.json 을 열 수 없어도 조립은 끝나고 남은 .taken 은 다음 기동까지 그대로다", async () => {
    const first = await assemble();
    expect(first.projectStore.createProject({ name: "alpha", tone: "concise and natural." }).ok).toBe(true);
    const taken = first.projectStore.missedInboxTakenFile("alpha");
    const content = JSON.stringify({ items: [], dropped: 1 });
    writeFileSync(taken, content);
    // 파일 자리에 폴더 — 읽기가 EISDIR 로 실패한다.
    const registry = path.join(dir, "data", "state", "projects.json");
    rmSync(registry);
    mkdirSync(registry);

    const restarted = await assemble();

    expect(restarted.projectStore.listProjectNames().ok).toBe(false);
    expect(readFileSync(taken, "utf-8")).toBe(content);
  });

  it("W2 CLI session.init 1회에 조립된 보관함의 전달 확인 1회 — 기록 뒤 .taken 이 남지 않는다 (T-1240)", async () => {
    const state = await assemble();
    expect(state.projectStore.createProject({ name: "alpha", tone: "concise and natural." }).ok).toBe(true);
    const a = { kind: "notice", sessionKey: "project:alpha:cli:main", text: "a", ts: 1 };
    writeFileSync(state.projectStore.missedInboxFile("alpha"), JSON.stringify({ items: [a], dropped: 0 }));
    const inbox = state.missedInbox;
    const confirms: string[] = [];
    const recorded: string[] = [];
    const handlers = buildSessionInitHandler({
      logger: new InMemoryStructuredLogger(),
      locale: "ko",
      resolveCliProject: () => ({ ok: true, projectId: "alpha" }),
      attachSession: () => ({ ok: true, trust: { reach: "owner-only", trust: "live-owner" } }),
      enterSeat: () => {},
      deliverMissed: createMissedDelivery(
        {
          take: (id) => inbox.take(id),
          putBack: (id, missed) => inbox.putBack(id, missed),
          confirmTaken: (id) => {
            confirms.push(id);
            inbox.confirmTaken(id);
          },
        },
        new CommandLaneRegistry(),
      ),
      recordInbox: (key) => recorded.push(key),
      loadRegistry: () => ({ ok: true, value: { projects: {}, lastProject: {} }, invalidEntries: [] }),
      workspaceDir: (key) => `/home/${key}`,
      systemJobs: () => [],
      bypassOn: () => false,
    });
    const result = (await handlers["session.init"]!({ cwd: "/tmp", sessionKey: "project:alpha:cli:main", wantsMissed: true }, {
      remoteTrusted: true,
    })) as Record<string, unknown>;
    expect(result["missed"]).toEqual({ items: [a], dropped: 0 });
    expect(recorded).toEqual(["project:alpha:cli:main"]);
    expect(confirms).toEqual(["alpha"]);
    expect(existsSync(state.projectStore.missedInboxTakenFile("alpha"))).toBe(false);
  });

  it("DM-E1 조립된 보관함이 깨져 있으면 첫 session.init 에 손상 표지 하나(사본 존재), 둘째에는 없다 (T-1317)", async () => {
    const state = await assemble();
    expect(state.projectStore.createProject({ name: "alpha", tone: "concise and natural." }).ok).toBe(true);
    writeFileSync(state.projectStore.missedInboxFile("alpha"), "{not json");
    const inbox = state.missedInbox;
    const handlers = buildSessionInitHandler({
      logger: new InMemoryStructuredLogger(),
      locale: "ko",
      resolveCliProject: () => ({ ok: true, projectId: "alpha" }),
      attachSession: () => ({ ok: true, trust: { reach: "owner-only", trust: "live-owner" } }),
      enterSeat: () => {},
      deliverMissed: createMissedDelivery(inbox, new CommandLaneRegistry()),
      recordInbox: () => {},
      loadRegistry: () => ({ ok: true, value: { projects: {}, lastProject: {} }, invalidEntries: [] }),
      workspaceDir: (key) => `/home/${key}`,
      systemJobs: () => [],
      bypassOn: () => false,
    });
    const init = async () =>
      (await handlers["session.init"]!({ cwd: "/tmp", sessionKey: "project:alpha:cli:main", wantsMissed: true }, {
        remoteTrusted: true,
      })) as Record<string, unknown>;
    const first = (await init())["missed"] as { damage?: Array<{ kind: string; backupPath?: string }> } | undefined;
    expect(first?.damage).toHaveLength(1);
    expect(first?.damage?.[0]?.kind).toBe("corrupt");
    expect(existsSync(first?.damage?.[0]?.backupPath ?? "")).toBe(true);
    expect(await init()).not.toHaveProperty("missed");
  });

  it("T-1823 MO-W1 조립된 전달 하나가 같은 프로젝트의 겹친 두 전달을 차례로 돌린다 — a 한 번, 끝난 뒤 .taken 없음", async () => {
    const state = await assemble();
    expect(state.projectStore.createProject({ name: "alpha", tone: "concise and natural." }).ok).toBe(true);
    const a = { kind: "notice" as const, sessionKey: "project:alpha:cli:main", text: "a", ts: 1 };
    writeFileSync(state.projectStore.missedInboxFile("alpha"), JSON.stringify({ items: [a], dropped: 0 }));
    const sent: string[] = [];
    let release: () => void = () => {};
    let entered: () => void = () => {};
    const started = new Promise<void>((resolve) => (entered = resolve));
    // Telegram 쪽 전달 흉내 — 보내는 중에 멈춰 있다.
    const first = state.deliverMissed("alpha", (missed) => {
      entered();
      return new Promise<boolean>((resolve) => {
        release = () => {
          sent.push(...missed.items.map((item) => item.text));
          resolve(true);
        };
      });
    });
    await started;
    // CLI 쪽 전달 흉내 — 앞이 끝나기 전에 온다.
    let secondCalls = 0;
    const second = state.deliverMissed("alpha", (missed) => {
      secondCalls += 1;
      sent.push(...missed.items.map((item) => item.text));
      return true;
    });
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(secondCalls).toBe(0);
    release();
    await Promise.all([first, second]);
    expect(sent).toEqual(["a"]);
    expect(existsSync(state.projectStore.missedInboxTakenFile("alpha"))).toBe(false);
  });
});
