/**
 * 실제 조립 Gateway 의 빌드 식별 (T-1734·T-1744) — W-1~4·E-1.
 *
 * 기동 때 한 번 읽은 식별이 `status.build`·`hello-ok.server.version` 으로 나가는지, 못 읽어도 뜨는지,
 * 그리고 대역 없이 띄우면 이 체크아웃에서 테스트 프로세스(=CLI)가 읽은 값과 같은지 — 교체 직후 재판정이 "같다"가 되는 근거.
 * 기동 로그 `gateway.started` 도 같은 값을 `build` 로 남긴다(W-3·W-4).
 */
import { describe, expect, it } from "vitest";
import { SPONGE_VERSION } from "../../src/contracts/gateway/client-hello.js";
import { parseGatewayStatus } from "../../src/contracts/gateway/payloads.js";
import { packageRootOf, readBuildIdentity } from "../../src/platform/identity/build-identity.js";
import { boot, connectClient, failureOf, type Frame } from "../helpers/gateway-boot.js";

async function withGateway(
  options: Parameters<typeof boot>[1],
  body: (client: Awaited<ReturnType<typeof connectClient>>, app: Awaited<ReturnType<typeof boot>>) => Promise<void>,
): Promise<void> {
  const app = await boot({}, options);
  const client = await connectClient(app.port);
  try {
    await body(client, app);
  } finally {
    client.close();
    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
    app.cleanup();
  }
}

const serverVersion = (hello: Frame): unknown => ((hello["payload"] as Frame)["server"] as Frame)["version"];

describe("Gateway 기동 — 빌드 식별 (T-1734)", () => {
  it("W-1 식별은 기동 때 정확히 한 번 읽고, status 세 번이 같은 build 를 싣는다", async () => {
    let reads = 0;
    await withGateway(
      {
        readBuildIdentity: async () => {
          reads += 1;
          return "9.9.9+stand-in";
        },
      },
      async (client) => {
        expect(serverVersion(client.hello)).toBe("9.9.9+stand-in");
        const builds: unknown[] = [];
        for (let i = 0; i < 3; i += 1) {
          const response = await client.request("status");
          expect(failureOf(response), "status").toBeUndefined();
          builds.push(parseGatewayStatus(response["payload"])?.build);
        }
        expect(builds).toEqual(["9.9.9+stand-in", "9.9.9+stand-in", "9.9.9+stand-in"]);
        expect(reads).toBe(1);
      },
    );
  });

  it("W-2 식별을 못 읽어도(undefined) 뜨고, status 에 build 가 없으며 server.version 은 패키지 버전", async () => {
    await withGateway({ readBuildIdentity: async () => undefined }, async (client) => {
      const response = await client.request("status");
      expect(failureOf(response), "status").toBeUndefined();
      expect(response["payload"]).not.toHaveProperty("build");
      expect(serverVersion(client.hello)).toBe(SPONGE_VERSION);
    });
  });

  it("W-3 gateway.started 로그가 status.build 와 같은 값을 build 로 싣는다", async () => {
    let reads = 0;
    await withGateway(
      {
        readBuildIdentity: async () => {
          reads += 1;
          return "9.9.9+stand-in";
        },
      },
      async (client, app) => {
        const response = await client.request("status");
        expect(failureOf(response), "status").toBeUndefined();
        expect(parseGatewayStatus(response["payload"])?.build).toBe("9.9.9+stand-in");
        const started = app.logs().filter((entry) => entry.event === "gateway.started");
        expect(started).toHaveLength(1);
        expect(started[0]).toMatchObject({
          build: "9.9.9+stand-in",
          port: app.port,
        });
        expect(started[0]).not.toHaveProperty("dashboard");
        expect(reads).toBe(1);
      },
    );
  });

  it("W-4 식별을 모르면 gateway.started 에 build 필드가 아예 없다", async () => {
    await withGateway({ readBuildIdentity: async () => undefined }, async (_client, app) => {
      const started = app.logs().filter((entry) => entry.event === "gateway.started");
      expect(started).toHaveLength(1);
      expect(started[0]).not.toHaveProperty("build");
      expect(started[0]).toMatchObject({ port: app.port });
      expect(started[0]).not.toHaveProperty("dashboard");
    });
  });

  it("E-1 대역 없이 띄우면 status.build·server.version 이 이 체크아웃에서 CLI 가 읽는 값과 같다", async () => {
    const local = await readBuildIdentity({ packageRoot: packageRootOf(), version: SPONGE_VERSION });
    expect(local).toMatch(/^\d+\.\d+\.\d+\S*\+[0-9a-f]{12}(\.[0-9a-f]{12})?$/);
    await withGateway({}, async (client) => {
      const response = await client.request("status");
      expect(failureOf(response), "status").toBeUndefined();
      expect(parseGatewayStatus(response["payload"])?.build).toBe(local);
      expect(serverVersion(client.hello)).toBe(local);
    });
  });
});
