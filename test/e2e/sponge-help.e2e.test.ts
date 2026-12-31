/**
 * T-2317 — `sponge <command> --help`·`-h` 는 그 명령을 실행하지 않고 usage 를 내고 0 으로 끝난다. 실제 진입점(`bin/sponge.js`)으로 본다.
 *
 * 격리: `gateway-lifecycle-sandbox` 의 HOME·데이터 폴더·빈 포트. `PATH` 맨 앞의 가짜 `launchctl`·`systemctl`·`claude` 는 호출을
 * 기록만 한다 — 판정이 회귀해도 실제 서비스 관리자에 닿지 않고, 닿으려 한 것이 기록으로 남는다.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import catalog from "../../src/contracts/copy/ko/sponge.json" with { type: "json" };
import { canConnect } from "../helpers/gateway-boot.js";
import {
  AFTER_EACH_TIMEOUT_MS,
  BODY_CHECK_MARGIN_MS,
  COMMAND_TIMEOUT_MS,
  expectGatewayGone,
  gatewayPid,
  spongeWith,
  useLifecycleSandbox,
  type CommandResult,
  type Sandbox,
} from "../helpers/gateway-lifecycle-sandbox.js";

const sandboxes = useLifecycleSandbox();

/** A help call answers at once; a regression that starts a wizard or a Gateway is cut long before the lifecycle limit. */
const HELP_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = 4 * HELP_TIMEOUT_MS + BODY_CHECK_MARGIN_MS + AFTER_EACH_TIMEOUT_MS;

interface World {
  readonly box: Sandbox;
  /** `PATH` with the recording fakes first. */
  readonly env: Readonly<Record<string, string>>;
  readonly calls: () => string;
  readonly run: (...args: string[]) => Promise<CommandResult>;
}

async function makeWorld(): Promise<World> {
  const box = await sandboxes.make();
  expect(box.port).not.toBe(3000);
  const shim = path.join(box.home, "fake-bin");
  const log = path.join(box.home, "fake-calls.log");
  fs.mkdirSync(shim);
  for (const name of ["launchctl", "systemctl", "claude"]) {
    fs.writeFileSync(path.join(shim, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\nexit 1\n`, { mode: 0o755 });
  }
  const env = { PATH: `${shim}${path.delimiter}${process.env["PATH"] ?? ""}` };
  return {
    box,
    env,
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf-8") : ""),
    run: (...args) => spongeWith(box, { env, timeoutMs: HELP_TIMEOUT_MS }, ...args),
  };
}

/** Nothing ran: no file in the data folder beyond what the test wrote, no Gateway, no service manager call or definition. */
async function expectNothingRan(world: World, dataFiles: readonly string[] = []): Promise<void> {
  expect(fs.readdirSync(world.box.dataDir)).toEqual(dataFiles);
  expect(await canConnect(world.box.port)).toBe(false);
  expect(world.calls()).toBe("");
  expect(fs.existsSync(path.join(world.box.home, "Library", "LaunchAgents"))).toBe(false);
  expect(fs.existsSync(path.join(world.box.home, ".config", "systemd"))).toBe(false);
}

async function expectUsage(world: World, args: readonly string[], usage: string, dataFiles: readonly string[] = []): Promise<void> {
  const result = await world.run(...args);
  expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toEqual({ status: 0, stdout: usage, stderr: "" });
  await expectNothingRan(world, dataFiles);
}

async function fullHelp(world: World): Promise<string> {
  const help = await world.run("--help");
  expect(help.status).toBe(0);
  expect(help.stdout).toContain("Usage: sponge <command>");
  return help.stdout;
}

const words = (line: string): string[] => line.split(" ");

/** The config file `sponge` reads in this sandbox (`dataLayout`), written before the command. */
function writeConfig(world: World, content: string): string {
  const file = path.join(world.box.dataDir, "config", "sponge.config.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

describe("T-2317 sponge <명령> --help 는 실행하지 않고 usage 를 낸다", () => {
  it.each(["chat", "setup", "security", "security audit", "doctor"].flatMap((c) => [`${c} --help`, `${c} -h`]).concat("security audit --how-to-fix --help"))(
    "%s → 전체 도움말",
    async (line) => {
      const world = await makeWorld();
      await expectUsage(world, words(line), await fullHelp(world));
    },
    TEST_TIMEOUT_MS,
  );

  it.each([
    "gateway --help",
    "gateway -h",
    "gateway status --help",
    "gateway start --help",
    "gateway stop --help",
    "gateway restart --help",
    "gateway install --help",
    "gateway install -h",
    "gateway uninstall --help",
    "gateway uninstall -h",
    "gateway uninstall --force --help",
  ])(
    "%s → gateway usage",
    async (line) => {
      await expectUsage(await makeWorld(), words(line), catalog.gateway.usage);
    },
    TEST_TIMEOUT_MS,
  );

  it.each(["project --help", "project -h", "project new --help", "project new demo --help", "project new demo 설명 -h"])(
    "%s → project usage",
    async (line) => {
      await expectUsage(await makeWorld(), words(line), catalog.project.usage);
    },
    TEST_TIMEOUT_MS,
  );

  it.each(["--version --help", "-v -h", "help --help"])(
    "%s → 설정한 언어의 전체 도움말, 설정은 그대로",
    async (line) => {
      const world = await makeWorld();
      const config = writeConfig(world, '{"language":"en"}');
      const help = await fullHelp(world);
      expect(help).not.toMatch(/[가-힣]/);
      await expectUsage(world, words(line), help, ["config"]);
      expect(fs.readFileSync(config, "utf-8")).toBe('{"language":"en"}');
    },
    TEST_TIMEOUT_MS,
  );

  it.each(["chat --help", "setup -h"])(
    "깨진 설정에서도 %s 는 도움말이고 파일을 건드리지 않는다",
    async (line) => {
      const world = await makeWorld();
      const config = writeConfig(world, "{ not json");
      await expectUsage(world, words(line), await fullHelp(world), ["config"]);
      expect(fs.readFileSync(config, "utf-8")).toBe("{ not json");
    },
    TEST_TIMEOUT_MS,
  );
});

describe("T-2317 도움말로 새지 않는 것", () => {
  it.each(["daemon --help", "daemon -h", "chatx --help"])(
    "모르는 명령 %s 는 오류 그대로",
    async (line) => {
      const world = await makeWorld();
      const result = await world.run(...words(line));
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(catalog.entry.unknownCommand.replace("{{command}}", words(line)[0]!));
      await expectNothingRan(world);
    },
    TEST_TIMEOUT_MS,
  );

  it("--help 를 품기만 한 인자는 설명이다", async () => {
    const world = await makeWorld();
    const result = await world.run("project", "new", "Bad__Name", "--help 설명");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(catalog.project.badName.replace("{{name}}", "Bad__Name"));
    await expectNothingRan(world);
  }, TEST_TIMEOUT_MS);

  it("doctor --helpx 는 doctor 를 돈다", async () => {
    const world = await makeWorld();
    const help = await fullHelp(world);
    const result = await world.run("doctor", "--helpx");
    expect(result.status).toBe(0);
    expect(result.stdout).not.toBe(help);
  }, TEST_TIMEOUT_MS);
});

describe("T-2317 --help 없는 호출은 그대로", () => {
  it("project new (이름 없음) 는 usage 를 stderr 에 내고 1", async () => {
    const world = await makeWorld();
    const result = await world.run("project", "new");
    expect(result).toMatchObject({ status: 1, stdout: "", stderr: catalog.project.usage });
  }, TEST_TIMEOUT_MS);

  it("security audit --json 은 뒤 인자가 전달된다", async () => {
    const world = await makeWorld();
    const result = await world.run("security", "audit", "--json");
    expect(JSON.parse(result.stdout)).toHaveProperty("findings");
  }, TEST_TIMEOUT_MS);

  it("gateway bogus 는 알리고 usage, 1", async () => {
    const world = await makeWorld();
    const result = await world.run("gateway", "bogus");
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`${catalog.gateway.unknownSubcommand.replace("{{sub}}", "bogus")}${catalog.gateway.usage}`);
  }, TEST_TIMEOUT_MS);

  it("인자 없는 sponge 는 전체 도움말", async () => {
    const world = await makeWorld();
    const help = await fullHelp(world);
    expect(await world.run()).toMatchObject({ status: 0, stdout: help, stderr: "" });
  }, TEST_TIMEOUT_MS);

  it("project new demo 설명 은 Gateway 로 만들고 gateway stop 으로 끝난다", async () => {
    const world = await makeWorld();
    const run = (...args: string[]) => spongeWith(world.box, { env: world.env }, ...args);
    const created = await run("project", "new", "demo", "설명");
    expect(created.status, created.stderr).toBe(0);
    expect(created.stdout).toContain("'demo' 프로젝트를 만들었어요");
    const gateway = gatewayPid(world.box);
    expect((await run("gateway", "stop")).status).toBe(0);
    expectGatewayGone(gateway);
  }, 3 * COMMAND_TIMEOUT_MS + BODY_CHECK_MARGIN_MS);
});
