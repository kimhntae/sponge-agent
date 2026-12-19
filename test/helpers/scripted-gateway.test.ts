import { describe, expect, it } from "vitest";
import type { Frame } from "./gateway-boot.js";
import { assertBashBackend, useScriptedGateway, type ScriptedClient } from "./scripted-gateway.js";

const unavailable = () => ({ kind: "unavailable" as const, reason: "linux sandbox: slirp4netns not found" });
const available = () => ({ kind: "available" as const, backend: "macos-seatbelt" as const });

describe("assertBashBackend (T-1456)", () => {
  it("fails with the backend reason when the script has bash and the backend is unavailable", () => {
    expect(() => assertBashBackend([{ name: "bash", input: {} }], unavailable)).toThrow(/slirp4netns not found/);
  });
  it("does not probe when the script has no bash call", () => {
    expect(() => assertBashBackend([{ name: "read", input: {} }], unavailable)).not.toThrow();
  });
  it("passes when the backend is available", () => {
    expect(() => assertBashBackend([{ name: "bash", input: {} }], available)).not.toThrow();
  });
});

describe("run() — message option (T-1805)", () => {
  const scripted = useScriptedGateway();
  /** A client that accepts every `agent` call and reports it completed; records the `agent` params it was sent. */
  const fakeClient = (): { client: ScriptedClient; sent: Frame[] } => {
    const sent: Frame[] = [];
    const client: ScriptedClient = {
      hello: {},
      frames: [],
      respond: () => undefined,
      close: () => undefined,
      request: async (method, params = {}) => {
        if (method === "agent") {
          sent.push(params);
          return { ok: true, payload: { runId: "run-1" } };
        }
        return { ok: true, payload: { runId: "run-1", status: "ok" } };
      },
    };
    return { client, sent };
  };

  it("sends \"hi\" when no message is given", async () => {
    const { client, sent } = fakeClient();
    await scripted.run(client, "project:alpha:cli:main");
    expect(sent.map((params) => params["message"])).toEqual(["hi"]);
  });

  it("sends the given message and still judges completion", async () => {
    const { client, sent } = fakeClient();
    await scripted.run(client, "project:alpha:cli:main", [], { message: "X" });
    expect(sent.map((params) => params["message"])).toEqual(["X"]);
  });
});
