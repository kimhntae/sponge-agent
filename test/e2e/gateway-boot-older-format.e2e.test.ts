/**
 * Gateway 기동 — 옮기지 못한 옛 판 상태 파일 (T-1732).
 *
 * 실제 조립(`startGateway`)으로 본다: 기동 때 옮기기(`upgradeOlderFormatFiles`)가 상태를 읽기 전에 돌고, 옮기는 단계가 없는
 * 옛 판 파일(프로젝트 `cron.json` version 1)은 그대로 둔 채 까닭을 로그에 남기며, 기동은 계속된다. 스토어가 그 파일을
 * 깨진 파일로 옮기지 않는다(`.corrupt-` 없음). Telegram 으로 가는 알림은 통합 TC(TC-TG-60 7단계)의 몫이다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { boot } from "../helpers/gateway-boot.js";

const OLD_CRON = JSON.stringify({ version: 1, jobs: [] });

describe("Gateway 기동 — 옛 판 cron.json (T-1732)", () => {
  it("T-1732 GB-UP1 옮기지 못한 옛 판이 있어도 뜨고, 파일은 그대로, 까닭은 로그에", async () => {
    let cronFile = "";
    const app = await boot({}, {
      prepare: () => {
        const dataDir = process.env["SPONGE_DATA_DIR"];
        if (dataDir === undefined) throw new Error("SPONGE_DATA_DIR is not set");
        cronFile = dataLayout(dataDir).projectState("p").cronFile;
        fs.mkdirSync(path.dirname(cronFile), { recursive: true });
        fs.writeFileSync(cronFile, OLD_CRON);
      },
    });
    try {
      expect(fs.readFileSync(cronFile, "utf-8")).toBe(OLD_CRON);
      const siblings = fs.readdirSync(path.dirname(cronFile));
      expect(siblings.filter((name) => name.includes(".corrupt-") || name.endsWith(".bak"))).toEqual([]);
      const failed = app.logs().filter((entry) => entry.event === "persisted.upgrade.failed");
      expect(failed).toHaveLength(1);
      expect(JSON.stringify(failed[0])).toContain("cron.json");
    } finally {
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      app.cleanup();
    }
  });
});
