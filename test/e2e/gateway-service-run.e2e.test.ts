/**
 * 서비스 정의가 부르는 `bin/sponge.js gateway run` — **실제 래퍼 아래의 실제 Gateway** (T-2304).
 *
 * launchd·systemd 는 래퍼만 안다. 래퍼에 보낸 종료 신호가 Gateway 의 종료 절차까지 가는지, 래퍼가 Gateway 의 종료 코드로 끝나는지
 * (0 은 되살리지 않음, 78 은 설정 오류), `status`·`stop` 이 래퍼가 아니라 Gateway 를 알아보는지를 본다. 실제 서비스 관리자는 부르지 않는다 —
 * 그 위의 동작은 `test/launchd/` 가 배포할 때 본다. 가짜 진입점으로 보는 신호·종료 코드 조합은 `test/bin/sponge-signal.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { CONFIG_ERROR_EXIT_CODE } from "../../src/core/daemon/service-definition.js";
import { errorMessage } from "../../src/contracts/errors.js";
import { canConnect } from "../helpers/gateway-boot.js";
import {
  BODY_CHECK_MARGIN_MS,
  COMMAND_TIMEOUT_MS,
  describeGatewayFailure,
  expectGatewayGone,
  expectServing,
  groupProcesses,
  sponge,
  spongeWith,
  useLifecycleSandbox,
  type CommandResult,
  type Sandbox,
} from "../helpers/gateway-lifecycle-sandbox.js";
import { resolveBin } from "../helpers/git-env.js";

const sandboxes = useLifecycleSandbox();
const TEST_TIMEOUT_MS = 3 * COMMAND_TIMEOUT_MS + BODY_CHECK_MARGIN_MS;

const parentOf = (pid: number): number => Number(execFileSync(resolveBin("ps"), ["-o", "ppid=", "-p", String(pid)], { encoding: "utf-8" }).trim());

interface ServiceRun {
  readonly gateway: number;
  readonly wrapper: number;
  /** 래퍼가 끝난 결과. */
  readonly ended: Promise<CommandResult>;
}

/** `gateway run` 을 띄우고 Gateway 가 답할 때까지 기다린다. 도우미는 명령을 자기 프로세스 그룹으로 띄운다 — 그룹의 머리가 래퍼다. 못 보면 원래 오류에 그때의 상태를 붙인다. */
async function serviceRun(box: Sandbox): Promise<ServiceRun> {
  let output = "";
  let processes: string | undefined;
  const ended = spongeWith(box, { onOutput: (chunk) => (output += chunk), beforeCut: (pgid) => (processes = groupProcesses(pgid)) }, "gateway", "run");
  const gateway = await vi.waitFor(() => expectServing(box), { timeout: COMMAND_TIMEOUT_MS, interval: 200 }).catch(async (error: unknown) => {
    const state = await describeGatewayFailure(box, { output, ...(processes === undefined ? {} : { processes }) });
    throw new Error(`${errorMessage(error)}\n${state}`, { cause: error });
  });
  return { gateway, wrapper: parentOf(gateway), ended };
}

async function expectCleanEnd(box: Sandbox, run: ServiceRun): Promise<void> {
  const result = await run.ended;
  expect(result.cut).toBe(false);
  expect(result.pgid).toBe(run.wrapper);
  expect(result.status, result.stderr).toBe(0);
  expectGatewayGone(run.gateway);
  expect(await canConnect(box.port)).toBe(false);
  expect(fs.existsSync(box.pidFile)).toBe(false);
}

describe("sponge gateway run — 서비스 관리자가 보는 프로세스", () => {
  it.each([
    ["래퍼에만 (launchd)", (wrapper: number) => wrapper],
    ["그룹 전체에 (systemd)", (wrapper: number) => -wrapper],
  ])("SIGTERM 을 %s 보내면 Gateway 가 종료 절차를 마치고 래퍼가 0 으로 끝난다", async (_name, target) => {
    const box = await sandboxes.make();
    const run = await serviceRun(box);
    process.kill(target(run.wrapper), "SIGTERM");
    await expectCleanEnd(box, run);
    const log = fs.readFileSync(dataLayout(box.dataDir).gatewayLogFile, "utf-8");
    expect(log.split("\n").filter((line) => line.includes('"gateway.shutdown"'))).toHaveLength(1);
  }, TEST_TIMEOUT_MS);

  it("status 와 stop 은 래퍼가 아니라 Gateway 를 알아보고, stop 뒤 래퍼도 0 으로 끝난다", async () => {
    const box = await sandboxes.make();
    const run = await serviceRun(box);
    expect(run.wrapper).not.toBe(process.pid);
    const status = await sponge(box, "gateway", "status");
    expect(status.stdout).toContain(`실행 중 (pid ${String(run.gateway)})`);
    const stop = await sponge(box, "gateway", "stop");
    expect(stop.status, stop.stderr).toBe(0);
    await expectCleanEnd(box, run);
  }, TEST_TIMEOUT_MS);

  it("설정이 손상돼 거부하면 래퍼도 설정 오류 코드로 끝나고 이유가 래퍼의 출력으로 나온다", async () => {
    const box = await sandboxes.make();
    const { configFile } = dataLayout(box.dataDir);
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, '{ "version": 1, ');
    const result = await sponge(box, "gateway", "run");
    expect(result.status).toBe(CONFIG_ERROR_EXIT_CODE);
    expect(result.stdout + result.stderr).toContain("설정 파일이 손상돼 Gateway 가 시작되지 않습니다");
  }, TEST_TIMEOUT_MS);
});
