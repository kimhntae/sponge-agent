/**
 * T-155 S01 — the real Gateway assembly lists the background model-list refresh among its shutdown resources, so
 * the hourly timer is stopped on shutdown. (Fake timers around a full boot are too heavy; the proof here is that
 * the resource is disposed by name. That a disposed timer stops firing is W02, on the timer itself.)
 */
import { describe, expect, it } from "vitest";
import { boot } from "../helpers/gateway-boot.js";

describe("Gateway 기동 — 모델 목록 백그라운드 갱신 자원", () => {
  it("T-155 S01 shutdown 이 model-list-refresh 를 이름으로 정리한다", async () => {
    const app = await boot();
    try {
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      const entries = app.logs() as Array<Record<string, unknown>>;
      const disposed = entries.filter((e) => e["event"] === "gateway.resource.disposed").map((e) => e["name"]);
      expect(disposed).toContain("model-list-refresh");
      expect(entries.filter((e) => e["event"] === "gateway.resource.dispose.failed")).toHaveLength(0);
    } finally {
      await app.running.dispose();
      app.cleanup();
    }
  });
});
