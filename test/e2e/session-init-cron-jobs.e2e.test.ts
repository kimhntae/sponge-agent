/**
 * session.init 이 그 프로젝트의 사용자 예약 상태를 실어 보낸다 — 실제 조립으로 (T-185, run 20261026_status-bar-cron-activity §5 C-14').
 *
 * 연결 전에 등록·복원된 예약의 카운트다운은 `cronActivity` 를 놓친다. 그래서 응답이 그 순간의 목록을 싣는다.
 * 저장된 예약 파일을 심고 띄워 복원 경로로 등록한다. 외부 호출은 없다(API 키 없음).
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { storeSessionKey, CLI_MAIN_SESSION_REST } from "../../src/core/routing/session-key.js";
import { ProjectStore } from "../../src/platform/projects/store.js";
import { boot, connectClient, type Booted, type Frame } from "../helpers/gateway-boot.js";

const keyOf = (projectId: string) => storeSessionKey({ projectId, rest: CLI_MAIN_SESSION_REST });

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function launch(prepare: () => void): Promise<Booted> {
  const app = await boot({}, { prepare });
  cleanups.push(async () => {
    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
    app.cleanup();
  });
  return app;
}

/** 프로젝트를 만들고, 그 프로젝트에서 등록한 매일 예약 하나를 저장 파일에 심는다. */
function seedProjectWithJob(name: string, jobId: string): void {
  const dataDir = process.env["SPONGE_DATA_DIR"]!;
  const store = new ProjectStore({ dataDir });
  expect(store.createProject({ name, tone: "concise and natural." }).ok).toBe(true);
  const cronFile = dataLayout(dataDir).projectState(name).cronFile;
  fs.mkdirSync(path.dirname(cronFile), { recursive: true });
  const job = {
    id: jobId,
    name: `${name} 브리핑`,
    schedule: { kind: "every", everyMs: 5 * 60_000 },
    message: "브리핑",
    sessionKey: keyOf(name),
    origin: { channelType: "cli", sessionKey: keyOf(name) },
  };
  fs.writeFileSync(cronFile, `${JSON.stringify({ version: 2, jobs: [job] }, null, 2)}\n`);
}

type CronJobs = Array<{ jobId: string; running: boolean; nextRunAtMs?: number }>;

describe("session.init — 이 프로젝트의 사용자 예약 (T-185)", () => {
  it("C-14' 응답의 cronJobs 에는 연 프로젝트의 예약만, 다음 회차와 함께 실린다", async () => {
    const app = await launch(() => {
      seedProjectWithJob("alpha", "cron:alpha-job");
      seedProjectWithJob("beta", "cron:beta-job");
    });
    const client = await connectClient(app.port);
    cleanups.push(() => client.close());

    const jobsOf = async (projectId: string): Promise<CronJobs | undefined> => {
      const response = await client.request("session.init", { sessionKey: keyOf(projectId), cwd: "/tmp" });
      expect(response["ok"], JSON.stringify(response)).toBe(true);
      return (response["payload"] as Frame)["cronJobs"] as CronJobs | undefined;
    };

    const alpha = await jobsOf("alpha");
    expect(alpha?.map((j) => j.jobId)).toEqual(["cron:alpha-job"]);
    expect(alpha![0]!.running).toBe(false);
    expect(alpha![0]!.nextRunAtMs!).toBeGreaterThan(Date.now());

    const beta = await jobsOf("beta");
    expect(beta?.map((j) => j.jobId)).toEqual(["cron:beta-job"]);
  }, 30_000);
});
