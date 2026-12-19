/**
 * 동시에 띄워도 Gateway 는 하나다 — **실제 진입점(`bin/sponge.js`) `sponge gateway start` 두 개를 같은 순간에 띄워** 실제 포트와
 * 실제 pid 파일에서 판정·기동이 경쟁하게 한다. 사람이 돌리던 통합 TC(TC-DAEMON-45)를 같은 기대값으로 옮겨 10회 되풀이한다(T-1336).
 *
 * 왕복·정리 누수 시나리오(`gateway-session-lifecycle.e2e.test.ts`)와 따로 둔다 — 한 파일의 테스트는 차례로 돌아서, 가장 긴 이
 * 시나리오가 같은 파일에 있으면 e2e 전체가 그 파일 하나를 기다렸다(T-1813).
 * 샌드박스·실행·판정 헬퍼와 격리 규칙은 `test/helpers/gateway-lifecycle-sandbox.ts` 머리 주석에 있다.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { canConnect } from "../helpers/gateway-boot.js";
import {
  BODY_CHECK_MARGIN_MS,
  COMMAND_TIMEOUT_MS,
  bootLogTail,
  expectServing,
  isAlive,
  sponge,
  useLifecycleSandbox,
} from "../helpers/gateway-lifecycle-sandbox.js";

const sandboxes = useLifecycleSandbox();

/** Rounds of the concurrent start race. The old manual TC repeated it 10 times because the loss was rare (1 in 22). */
const SL3_ROUNDS = 10;
const SL3_TIMEOUT_MS = SL3_ROUNDS * (2 * COMMAND_TIMEOUT_MS) + BODY_CHECK_MARGIN_MS;

describe("동시에 띄워도 Gateway 는 하나다", () => {
  it(
    "SL-3 TC-DAEMON-45 `sponge gateway start` 두 개를 동시에 — 매 회 둘 다 성공하고 포트를 잡은 Gateway 는 pid 파일의 하나뿐이다",
    async () => {
      const box = await sandboxes.make();
      const gatewayLog = path.join(box.dataDir, "logs", "gateway.log");
      for (let round = 1; round <= SL3_ROUNDS; round++) {
        const label = `${String(round)}회차`;
        // Both start in the same tick: the judgement and the spawn race on the real port and the real pid file.
        const [a, b] = await Promise.all([sponge(box, "gateway", "start"), sponge(box, "gateway", "start")]);
        for (const result of [a, b]) {
          expect(result.status, `${label}\n${result.stderr}\n${bootLogTail(box)}`).toBe(0);
          expect(result.stdout, label).not.toContain("다른 Gateway");
          expect(result.stdout, label).toMatch(/Gateway를 시작했습니다|이미 실행 중입니다/);
        }
        // Exactly one process answers on the port and it is the one named in the pid file.
        const pid = await expectServing(box);
        // The losing side's child exits on the port conflict and leaves at most one start_failed entry.
        const failed = fs.existsSync(gatewayLog)
          ? fs.readFileSync(gatewayLog, "utf-8").split("\n").filter((line) => line.includes("gateway.start_failed")).length
          : 0;
        expect(failed, label).toBeLessThanOrEqual(1);

        const stop = await sponge(box, "gateway", "stop");
        expect(stop.status, label).toBe(0);
        expect(isAlive(pid), label).toBe(false);
        expect(await canConnect(box.port), label).toBe(false);
        // A fresh log per round so the count above is about this round only.
        fs.rmSync(gatewayLog, { force: true });
      }
    },
    SL3_TIMEOUT_MS,
  );
});
