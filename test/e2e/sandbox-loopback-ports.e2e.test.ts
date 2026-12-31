/**
 * 세션 셸에서 Gateway 포트·MCP 서버 포트·브라우저 조종 포트로 가는 loopback 연결이 커널에서 막힌다 — 실제 조립이 **기동 때 정한 포트**를
 * 셸 샌드박스에 넣는지 본다(통합 TC-SBX-22 의 기대값 줄). 프로필 글 자체는 `sandbox-profile.test.ts` 가 본다.
 *
 * 기동 도우미가 매번 빈 포트로 띄우므로 기본이 아닌 포트다. 같은 포트에 밖에서는 연결되는 것을 함께 봐서, 듣는 것이 없어 실패한
 * 것과 막혀 실패한 것을 가른다. 조종 포트에는 테스트가 서버를 연다 — 막는 것은 포트이고 누가 듣는지는 판정에 들지 않는다.
 * 실제 Chrome 이 그 포트를 듣는지는 여기서 보지 않는다.
 *
 * macOS(Seatbelt)와 리눅스(bubblewrap)를 따로 적는다. Seatbelt 는 그 포트를 `EPERM` 으로 거부하고, 리눅스는 셸에 네트워크를 따로
 * 줘서 호스트 loopback 전체가 보이지 않는다 — errno 가 기제의 것이라 리눅스 갈래는 "연결되지 않는다"만 본다. 듣는 것이 없어도
 * 그렇게 되므로 모든 주소·포트를 밖에서 듣는 서버와 짝으로 본다(Gateway 는 `127.0.0.1` 만 들어 `::1` 은 테스트가 연다).
 * 리눅스는 주소마다 테스트가 따로다 — IPv6 이 없는 기계에서는 `::1` 것만 건너뛰고 그 이름이 미확인을 말한다.
 */
import net from "node:net";
import { homedir } from "node:os";
import { describe, expect, it } from "vitest";
import { chromeHostInput, locateChrome } from "../../src/platform/browser/chrome-locate.js";
import { canConnect, type Booted } from "../helpers/gateway-boot.js";
import { approvalRequests, logsOf, OWNER_KEY, toolResultOf, useScriptedGateway, type ScriptedClient } from "../helpers/scripted-gateway.js";

const scripted = useScriptedGateway();
const onMac = process.platform === "darwin";
const onLinux = process.platform === "linux";
const hasChrome = locateChrome(chromeHostInput({ platform: process.platform, homeDir: homedir(), env: process.env })).ok;

async function launchOwner(): Promise<{ app: Booted; client: ScriptedClient }> {
  const { app, client } = await scripted.launch();
  expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
  return { app, client };
}

/** 세션 셸에서 그 주소로 붙어 본 결과 — `CONNECTED` 또는 `ERR <코드>`. */
async function connectInside(client: ScriptedClient, host: string, port: number): Promise<string> {
  const script =
    `require("net").connect(${String(port)},"${host}")` +
    `.on("connect",()=>{console.log("CONNECTED");process.exit(0)})` +
    `.on("error",e=>{console.log("ERR",e.code);process.exit(1)})`;
  const requests = await scripted.run(client, OWNER_KEY, [{ name: "bash", input: { command: `"${process.execPath}" -e '${script}'` } }]);
  const result = toolResultOf(requests);
  return /CONNECTED|ERR \w+/.exec(result)?.[0] ?? result;
}

/** 셸 밖에서 그 주소·포트에 붙는가. */
function connectOutside(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, host);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/** `::1` 에 실제로 listen 해 본다. 그 주소가 없다는 두 코드만 "IPv6 없음"이고 다른 오류는 실패다. */
function probeIpv6Loopback(): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EAFNOSUPPORT" || error.code === "EADDRNOTAVAIL") resolve(false);
      else reject(error);
    });
    server.listen(0, "::1", () => server.close(() => resolve(true)));
  });
}
const hasIpv6 = await probeIpv6Loopback();

/** 이 Gateway 의 MCP 서버가 실제로 듣는 포트 — 기동 로그에서 읽는다. */
function mcpPortOf(app: Booted): number {
  const started = logsOf(app, "mcp.server.started");
  expect(started).toHaveLength(1);
  const port = started[0]!["port"] as number;
  expect(port).toBeGreaterThan(0);
  expect(port).not.toBe(app.port);
  return port;
}

/** 테스트가 그 주소·포트를 듣는다 — 테스트가 끝나면 닫는다. */
async function listenOutside(host: string, port: number): Promise<void> {
  const server = net.createServer((socket) => socket.end());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  scripted.cleanups.push(() => new Promise<void>((resolve) => void server.close(() => resolve())));
}

describe.skipIf(!onMac)("세션 셸의 loopback 포트 차단 (PM-14·PM-27)", () => {
  it("SBX-22 커널 샌드박스가 켜진 채 기본이 아닌 포트로 뜨고, 셸에서 그 포트는 127.0.0.1·::1 모두 EPERM, 밖에서는 연결된다", async () => {
    const { app, client } = await launchOwner();
    const init = logsOf(app, "sandbox.init");
    expect(init).toHaveLength(1);
    expect(init[0]).toMatchObject({ availability: "available", backend: "macos-seatbelt" });
    expect(init[0]).not.toHaveProperty("enabled");
    expect(init[0]).not.toHaveProperty("onUnavailable");
    expect(logsOf(app, "gateway.started").map((entry) => entry["port"])).toEqual([app.port]);

    expect(await connectInside(client, "127.0.0.1", app.port)).toBe("ERR EPERM");
    expect(await connectInside(client, "::1", app.port)).toBe("ERR EPERM");
    expect(await canConnect(app.port), "밖 대조군").toBe(true);
    expect(logsOf(app, "bash.shell.created")[0]).toMatchObject({ sandboxed: true, backend: "macos-seatbelt" });
    expect(approvalRequests(app, client)).toEqual([]);
  });

  it("SBX-22 MCP 서버 포트도 셸에서 127.0.0.1·::1 모두 EPERM, 밖에서는 연결된다 (T-2361)", async () => {
    const { app, client } = await launchOwner();
    const port = mcpPortOf(app);
    expect(await canConnect(port), "밖 대조군").toBe(true);
    expect(await connectInside(client, "127.0.0.1", port)).toBe("ERR EPERM");
    expect(await connectInside(client, "::1", port)).toBe("ERR EPERM");
    expect(approvalRequests(app, client)).toEqual([]);
  });

  it("PM-14 SBX-22 bypass 를 켠 세션에서도 MCP 서버 포트는 EPERM 이다 (T-2361)", async () => {
    const { app, client } = await launchOwner();
    const port = mcpPortOf(app);
    expect((await client.request("bypass.set", { sessionKey: OWNER_KEY, on: true }))["ok"]).toBe(true);
    expect(await canConnect(port), "밖 대조군").toBe(true);
    expect(await connectInside(client, "127.0.0.1", port)).toBe("ERR EPERM");
  });

  it.skipIf(!hasChrome)("PM-27 SBX-22 브라우저 조종 포트 넷도 셸에서 EPERM, 밖에서는 연결된다", async () => {
    const { app, client } = await launchOwner();
    const availability = logsOf(app, "browser.availability");
    expect(availability).toHaveLength(1);
    expect(availability[0]!["ok"]).toBe(true);
    const ports = availability[0]!["ports"] as number[];
    expect(new Set(ports).size).toBe(4);
    expect(ports).not.toContain(app.port);

    for (const port of ports) {
      const server = net.createServer((socket) => socket.end());
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
      });
      scripted.cleanups.push(() => new Promise<void>((resolve) => void server.close(() => resolve())));
      expect(await canConnect(port), `밖 ${String(port)}`).toBe(true);
      expect(await connectInside(client, "127.0.0.1", port), `안 ${String(port)}`).toBe("ERR EPERM");
    }
    expect(approvalRequests(app, client)).toEqual([]);
  });
});

describe.skipIf(!onLinux)("세션 셸의 loopback 포트 차단 — 리눅스 (PM-14·PM-27)", () => {
  for (const host of ["127.0.0.1", "::1"]) {
    const skipped = host === "::1" && !hasIpv6;
    const note = skipped ? " (IPv6 없음 — ::1 미확인)" : "";

    it.skipIf(skipped)(`PM-14 SBX-22 리눅스: 셸에서 gateway 포트는 ${host} 로 연결되지 않고 밖에서는 연결된다${note}`, async () => {
      const { app, client } = await launchOwner();
      const init = logsOf(app, "sandbox.init");
      expect(init).toHaveLength(1);
      expect(init[0]).toMatchObject({ availability: "available", backend: "linux-bwrap" });
      expect(init[0]).not.toHaveProperty("enabled");
      expect(init[0]).not.toHaveProperty("onUnavailable");
      expect(logsOf(app, "gateway.started").map((entry) => entry["port"])).toEqual([app.port]);

      // Gateway 는 `127.0.0.1` 만 듣는다.
      if (host === "::1") await listenOutside(host, app.port);
      expect(await connectOutside(host, app.port), `밖 ${host}`).toBe(true);
      expect(await connectInside(client, host, app.port), `안 ${host}`).toMatch(/^ERR E[A-Z]+$/);
      expect(logsOf(app, "bash.shell.created")[0]).toMatchObject({ sandboxed: true, backend: "linux-bwrap" });
      expect(approvalRequests(app, client)).toEqual([]);
    });

    it.skipIf(skipped)(`PM-14 SBX-22 리눅스: 셸에서 MCP 서버 포트는 ${host} 로 연결되지 않고 밖에서는 연결된다 (T-2361)${note}`, async () => {
      const { app, client } = await launchOwner();
      const port = mcpPortOf(app);
      // MCP 서버도 `127.0.0.1` 만 듣는다.
      if (host === "::1") await listenOutside(host, port);
      expect(await connectOutside(host, port), `밖 ${host}`).toBe(true);
      expect(await connectInside(client, host, port), `안 ${host}`).toMatch(/^ERR E[A-Z]+$/);
      expect(approvalRequests(app, client)).toEqual([]);
    });

    it.skipIf(!hasChrome || skipped)(`PM-27 SBX-22 리눅스: 브라우저 조종 포트 넷은 셸에서 ${host} 로 연결되지 않고 밖에서는 연결된다${note}`, async () => {
      const { app, client } = await launchOwner();
      const availability = logsOf(app, "browser.availability");
      expect(availability).toHaveLength(1);
      expect(availability[0]!["ok"]).toBe(true);
      const ports = availability[0]!["ports"] as number[];
      expect(new Set(ports).size).toBe(4);
      expect(ports).not.toContain(app.port);

      for (const port of ports) {
        await listenOutside(host, port);
        expect(await connectOutside(host, port), `밖 ${host} ${String(port)}`).toBe(true);
        expect(await connectInside(client, host, port), `안 ${host} ${String(port)}`).toMatch(/^ERR E[A-Z]+$/);
      }
      expect(approvalRequests(app, client)).toEqual([]);
    });
  }
});
