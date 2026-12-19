/**
 * CLI 가 자기 빌드 식별을 못 읽으면 cli.log 에 남긴다 (T-1739) — design §5 L-1~L-5.
 *
 * deps 는 `sponge` 명령이 쓰는 `createRealGatewayDeps` 그대로이고, 식별 읽기는 `status` 판정(`queryStatus`)이 부른다.
 * 읽기 실패는 `PATH` 맨 앞의 가짜 git 으로 만든다. 포트에는 아무도 없어 판정은 `unreachable` 로 끝난다.
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SPONGE_VERSION } from "../../../src/contracts/gateway/client-hello.js";
import { createRealGatewayDeps } from "../../../src/entrypoints/sponge/commands/gateway.js";
import { packageRootOf, readBuildIdentity } from "../../../src/platform/identity/build-identity.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

/** 배포 트리(`.git` 없음)에서는 식별이 패키지 버전이라 읽기가 실패할 수 없다. */
const IS_CHECKOUT = fs.existsSync(path.join(packageRootOf(), ".git"));
const EVENT = "build.identity_unreadable";

let root: string;
let dataDir: string;

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

beforeEach(async () => {
  root = makeTempDir("sponge-cli-build-log-");
  dataDir = path.join(root, "data");
  vi.stubEnv("SPONGE_DATA_DIR", dataDir);
  vi.stubEnv("PORT", String(await freePort()));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  cleanupDir(root);
});

/** `PATH` 맨 앞에 언제나 실패하는 git 을 둔다. */
function breakGit(): void {
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`);
}

function watchScreen() {
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  return { calls: () => [stdout.mock.calls.length, stderr.mock.calls.length] };
}

const logFile = () => path.join(dataDir, "logs", "cli.log");
const logLines = (): Record<string, unknown>[] =>
  fs
    .readFileSync(logFile(), "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

describe("CLI 빌드 식별 읽기 실패의 기록 (T-1739)", () => {
  it.skipIf(!IS_CHECKOUT)("L-1 식별을 못 읽으면 cli.log 에 Gateway 와 같은 warn 한 줄이 남고 화면에는 아무것도 없다", async () => {
    breakGit();
    const screen = watchScreen();

    const result = await createRealGatewayDeps("ko").queryStatus();

    expect(screen.calls()).toEqual([0, 0]);
    expect(result).toEqual({ kind: "unreachable" });
    const lines = logLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ event: EVENT, level: "warn", step: "log", packageRoot: packageRootOf() });
    // 덧붙인 바인딩이 없다 — 창의 줄과 달리 windowKey 도 없다.
    expect(Object.keys(lines[0]!).sort()).toEqual(["at", "error", "event", "level", "packageRoot", "step"]);
  });

  it.skipIf(!IS_CHECKOUT)("L-2 로그 폴더를 만들 수 없어도 판정은 실패하지 않고 화면에는 아무것도 없다", async () => {
    breakGit();
    const blocker = path.join(root, "file");
    fs.writeFileSync(blocker, "");
    vi.stubEnv("SPONGE_DATA_DIR", path.join(blocker, "data"));
    const screen = watchScreen();

    const result = await createRealGatewayDeps("ko").queryStatus();

    expect(screen.calls()).toEqual([0, 0]);
    expect(result).toEqual({ kind: "unreachable" });
  });

  it.skipIf(!IS_CHECKOUT)("L-3 같은 조립에서 판정을 두 번 해도 식별은 한 번 읽어 줄이 하나다", async () => {
    breakGit();
    const deps = createRealGatewayDeps("ko");

    await deps.queryStatus();
    await deps.queryStatus();

    expect(logLines()).toHaveLength(1);
  });

  it("L-4 식별을 읽으면 파일도 폴더도 만들지 않는다", async () => {
    expect(typeof (await readBuildIdentity({ packageRoot: packageRootOf(), version: SPONGE_VERSION }))).toBe("string");

    const deps = createRealGatewayDeps("ko");
    expect(fs.existsSync(dataDir)).toBe(false);
    await deps.queryStatus();

    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it.skipIf(!IS_CHECKOUT)("L-5 채팅 창이 쓴 줄은 그대로 두고 뒤에 덧붙인다", async () => {
    breakGit();
    const earlier = '{"event":"window.one","windowKey":"a"}\n{"event":"window.two","windowKey":"b"}\n';
    fs.mkdirSync(path.dirname(logFile()), { recursive: true });
    fs.writeFileSync(logFile(), earlier);

    await createRealGatewayDeps("ko").queryStatus();

    expect(fs.readFileSync(logFile(), "utf8").startsWith(earlier)).toBe(true);
    expect(logLines().map((line) => line["event"])).toEqual(["window.one", "window.two", EVENT]);
  });
});
