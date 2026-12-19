import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dataLayout, type DataLayout } from "../../../../src/core/config/data-layout.js";
import { announceNewerFormatFiles } from "../../../../src/entrypoints/gateway/assembly/newer-format-notice.js";
import { gatewayText } from "../../../../src/entrypoints/gateway/gateway-text.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";

let dataDir: string;
let layout: DataLayout;
let logger: InMemoryStructuredLogger;

beforeEach(() => {
  dataDir = makeTempDir("newer-notice-");
  layout = dataLayout(dataDir);
  logger = new InMemoryStructuredLogger();
});
afterEach(() => cleanupDir(dataDir));

const write = (file: string, value: unknown): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};

describe("기동 때 더 새 모양 파일 알림 (T-1542)", () => {
  it("T-1542 더 새 모양 파일이 있으면 소유자에게 한 번, 파일 경로를 담아 보낸다", async () => {
    const cron = layout.projectState("secretproj").cronFile;
    const last = layout.projectState("secretproj").cronLastRunFile;
    write(cron, { version: 3, jobs: [] });
    write(last, { version: 2, runs: {} });
    const sent: string[] = [];
    await announceNewerFormatFiles({ layout, locale: "ko", logger, notifyOwner: async (text) => void sent.push(text) });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(cron);
    expect(sent[0]).toContain(last);
    const events = logger.snapshot().filter((e) => e.event === "persisted.newer_format");
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0])).not.toContain("secretproj");
  });

  it("T-1542 정상 상태면 보내지 않는다", async () => {
    write(layout.projectState("p").cronFile, { version: 2, jobs: [] });
    const sent: string[] = [];
    await announceNewerFormatFiles({ layout, locale: "ko", logger, notifyOwner: async (text) => void sent.push(text) });
    expect(sent).toEqual([]);
    expect(logger.snapshot()).toEqual([]);
  });

  it("T-1542 보내기·훑기가 실패해도 던지지 않고 로그만 남는다", async () => {
    write(layout.systemJobsFile, { version: 2, jobs: {} });
    await expect(
      announceNewerFormatFiles({ layout, locale: "en", logger, notifyOwner: () => Promise.reject(new Error("down")) }),
    ).resolves.toBeUndefined();
    await expect(
      announceNewerFormatFiles({ layout, locale: "en", logger, notifyOwner: async () => {}, find: () => { throw new Error("x"); } }),
    ).resolves.toBeUndefined();
    const names = logger.snapshot().map((e) => e.event);
    expect(names).toContain("persisted.newer_format.notice_failed");
    expect(names).toContain("persisted.newer_format.scan_failed");
  });

  it("T-1542 문구는 두 언어에 있고 파일마다 한 줄", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = gatewayText(locale).newerFormatFiles(["/a/cron.json", "/b/project.json"]);
      expect(text).toContain("- /a/cron.json");
      expect(text).toContain("- /b/project.json");
      expect(text).toContain("2");
    }
  });
});

describe("기동 알림에 설정 파일 (T-1615)", () => {
  const configPath = (): string => path.join(dataDir, "config", "sponge.config.json");
  const collect = async (config: { path: string; raw: Record<string, unknown> } | undefined): Promise<string[]> => {
    const sent: string[] = [];
    await announceNewerFormatFiles({
      layout,
      locale: "ko",
      logger,
      notifyOwner: async (text) => void sent.push(text),
      ...(config !== undefined ? { config } : {}),
    });
    return sent;
  };

  it("T-1615 NN1·NN5 설정만 더 새 판이면 한 번 보내고, 로그에는 basename 만", async () => {
    const sent = await collect({ path: configPath(), raw: { version: 2, secretKey: "sk-xyz" } });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBe(gatewayText("ko").newerFormatFiles([configPath()]));
    const events = logger.snapshot().filter((e) => e.event === "persisted.newer_format");
    expect(events).toHaveLength(1);
    expect(events[0]?.["files"]).toEqual(["sponge.config.json"]);
    expect(JSON.stringify(events[0])).not.toContain(dataDir);
    expect(JSON.stringify(events[0])).not.toContain("sk-xyz");
  });

  it("T-1615 NN2 상태 파일과 함께면 한 번, 첫 줄이 설정 파일", async () => {
    const cron = layout.projectState("p").cronFile;
    write(cron, { version: 3, jobs: [] });
    const sent = await collect({ path: configPath(), raw: { version: 2 } });
    expect(sent).toEqual([gatewayText("ko").newerFormatFiles([configPath(), cron])]);
  });

  it("T-1615 NN3 설정 version 1 이고 상태가 정상이면 보내지 않는다", async () => {
    expect(await collect({ path: configPath(), raw: { version: 1 } })).toEqual([]);
    expect(logger.snapshot()).toEqual([]);
  });

  it("T-1615 NN4 설정을 안 넘기거나 빈 설정(파일 없음)이면 보내지 않는다", async () => {
    expect(await collect(undefined)).toEqual([]);
    expect(await collect({ path: configPath(), raw: {} })).toEqual([]);
  });

  it("T-1615 훑기가 실패해도 더 새 판 설정은 알린다", async () => {
    const sent: string[] = [];
    await announceNewerFormatFiles({
      layout,
      locale: "en",
      logger,
      notifyOwner: async (text) => void sent.push(text),
      find: () => {
        throw new Error("x");
      },
      config: { path: configPath(), raw: { version: 2 } },
    });
    expect(sent).toEqual([gatewayText("en").newerFormatFiles([configPath()])]);
  });
});

describe("기동 알림의 옛 판 묶음 (T-1732)", () => {
  const send = async (find: () => ReturnType<typeof gatewayFiles>): Promise<string[]> => {
    const sent: string[] = [];
    await announceNewerFormatFiles({ layout, locale: "ko", logger, notifyOwner: async (text) => void sent.push(text), find });
    return sent;
  };
  const gatewayFiles = () => [
    { path: "/s/version.json", name: "version.json", newer: { kind: "version", found: 2, known: 1 } as const },
    { path: "/s/fields.json", name: "fields.json", newer: { kind: "fields", paths: ["/x"] } as const },
    { path: "/s/older.json", name: "older.json", newer: { kind: "older", found: 1, known: 2 } as const },
  ];

  it("T-1732 NO-1 판·칸·옛 판이 섞이면 한 번, 세 묶음", async () => {
    expect(await send(gatewayFiles)).toEqual([gatewayText("ko").newerFormatFiles(gatewayFiles())]);
  });

  it("T-1732 NO-2 옛 판만이면 한 번, 첫 묶음이 옛 판", async () => {
    const sent = await send(() => gatewayFiles().slice(2));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.split("\n")[0]).toContain("옛 판인데 옮기지 못한 파일 1개");
    expect(sent[0]).not.toContain("더 새 sponge");
  });

  // NO-3 (nothing found → nothing sent) is the T-1542 row above.
  it("T-1732 NO-4 실제 훑기: 프로젝트 cron.json version 1 이 옛 판 묶음으로 간다", async () => {
    write(layout.projectState("p").cronFile, { version: 1, jobs: [] });
    const sent: string[] = [];
    await announceNewerFormatFiles({ layout, locale: "ko", logger, notifyOwner: async (text) => void sent.push(text) });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("옛 판인데 옮기지 못한 파일 1개");
    expect(sent[0]).toContain(layout.projectState("p").cronFile);
  });
});

// The start.ts wiring cases (T-1542 · T-1615 NN6) read start.ts as text:
// test/tooling/entrypoints/gateway/assembly/newer-format-notice-wiring.test.ts.
