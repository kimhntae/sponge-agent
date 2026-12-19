import { describe, expect, it } from "vitest";
import { createSpongeApp, type CreateSpongeAppOptions } from "../helpers/create-app.js";

describe("createSpongeApp", () => {
  it("기본적으로 runtime·service·gateway·client·logger 연결", async () => {
    const app = createSpongeApp({
      async attemptExecutor() {
        return { assistantText: "done from app" };
      },
    });

    const result = await app.client.request(
      "agent",
      {
        message: "hello",
        sessionKey: "project:main:app",
      },
      {
        expectFinal: true,
      },
    );

    expect(app.agentService.runtime).toBe(app.runtime);
    expect(app.gateway.runtime).toBe(app.runtime);
    expect(app.client.gateway).toBe(app.gateway);
    expect((result as Record<string, unknown>)["status"]).toBe("ok");
    expect(((result as Record<string, unknown>)["result"] as Record<string, unknown[]>)["payloads"] as Record<string, unknown>[]).toEqual(
      expect.arrayContaining([expect.objectContaining({ text: "done from app" })]),
    );
    expect(
      (app.logger as import("../../src/platform/observability/structured-logger.js").InMemoryStructuredLogger)
        .snapshot()
        .some((entry) => entry.event === "agent.run.completed"),
    ).toBe(true);
  });

  it("명시적으로 제공된 runtime·agent service·gateway·client 재사용", () => {
    const runtime = { name: "runtime" } as unknown as CreateSpongeAppOptions["runtime"];
    const agentService = { name: "service" } as unknown as CreateSpongeAppOptions["agentService"];
    const gateway = { name: "gateway" } as unknown as CreateSpongeAppOptions["gateway"];
    const client = { name: "client" } as unknown as CreateSpongeAppOptions["client"];

    const app = createSpongeApp({
      runtime,
      agentService,
      gateway,
      client,
    });

    expect(app.runtime).toBe(runtime);
    expect(app.agentService).toBe(agentService);
    expect(app.gateway).toBe(gateway);
    expect(app.client).toBe(client);
  });
});
