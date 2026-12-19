import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SPONGE_VERSION, buildConnectParams } from "../../../src/contracts/gateway/client-hello.js";
import { CLIENT_MODE_PROBE, parseConnectParams } from "../../../src/contracts/gateway/params.js";
import { DEFAULT_PROTOCOL_VERSION } from "../../../src/contracts/gateway/frames.js";

describe("contracts/gateway/client-hello — 클라이언트가 자기를 소개하는 한 곳", () => {
  it("H1 만든 connect 파라미터는 서버 검증을 통과하고 이 빌드의 프로토콜·버전·node 를 싣는다", () => {
    for (const mode of ["repl", "cli", CLIENT_MODE_PROBE]) {
      const params = buildConnectParams({ id: "sponge-cli", mode });
      expect(parseConnectParams(params)).toEqual({ ok: true, value: params });
      expect(params).toEqual({
        minProtocol: DEFAULT_PROTOCOL_VERSION,
        maxProtocol: DEFAULT_PROTOCOL_VERSION,
        client: { id: "sponge-cli", version: SPONGE_VERSION, platform: "node", mode },
      });
    }
  });

  it("H1 테스트 클라이언트가 넘긴 필드는 기본값을 덮는다", () => {
    expect(buildConnectParams({ id: "x", mode: "cli", version: "9.9.9" }).client.version).toBe("9.9.9");
  });

  it("버전 상수는 package.json 의 version 과 같다", () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../../../package.json"), "utf8")) as {
      version: string;
    };
    expect(SPONGE_VERSION).toBe(pkg.version);
  });
});
