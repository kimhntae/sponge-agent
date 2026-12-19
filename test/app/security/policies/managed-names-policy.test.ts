/**
 * ManagedNamesPolicy — a managed-file call whose project's held skeleton names cannot be read is refused before it
 * runs (T-1718, run 20261127_bundle-g1 §5 MN). Only a throw refuses; `undefined` passes (the write watch then
 * watches every target, T-1432).
 */
import { describe, expect, it, vi } from "vitest";
import { ManagedNamesPolicy } from "../../../../src/app/security/policies/managed-names-policy.js";
import type { PolicyContext } from "../../../../src/contracts/security/tool-policy.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";

const HOME = "/home/u/.sponge/projects";
const SECRET = "/secret/place/project.json";
const ioError = (): Error => Object.assign(new Error(`EACCES: permission denied, open '${SECRET}'`), { code: "EACCES" });

const base = { channelId: "project:stocks:cli", channelType: "cli", isOwner: true } as const;
const bash = (command: string): PolicyContext => ({ ...base, toolName: "bash", command }) as PolicyContext;
const writeFile = (...paths: string[]): PolicyContext =>
  ({ ...base, toolName: "write_file", paths: paths.map((p) => ({ path: p, mode: "write" as const, content: "x" })) }) as PolicyContext;
const readFile = (p: string): PolicyContext =>
  ({ ...base, toolName: "read_file", paths: [{ path: p, mode: "read" as const }] }) as PolicyContext;

describe("ManagedNamesPolicy (T-1718)", () => {
  it("MN-1 관리 파일 대상의 held 조회가 던지면 거부한다", () => {
    const policy = new ManagedNamesPolicy(() => {
      throw ioError();
    });
    expect(policy.check(writeFile(`${HOME}/stocks/PROJECT.md`))).toBe("deny");
    expect(policy.check(bash("echo x >> ~/.sponge/projects/stocks/STRUCTURE.md"))).toBe("deny");
  });

  it("MN-2 held 조회가 undefined 면 통과한다", () => {
    const policy = new ManagedNamesPolicy(() => undefined);
    expect(policy.check(writeFile(`${HOME}/stocks/PROJECT.md`))).toBe("allow");
  });

  it("MN-3 held 조회가 목록을 주면 통과한다", () => {
    expect(new ManagedNamesPolicy(() => []).check(writeFile(`${HOME}/stocks/PROJECT.md`))).toBe("allow");
    expect(new ManagedNamesPolicy(() => ["STRUCTURE.md"]).check(writeFile(`${HOME}/stocks/STRUCTURE.md`))).toBe("allow");
  });

  it("MN-4 관리 파일이 아닌 호출은 조회하지 않고 통과한다", () => {
    const heldNames = vi.fn(() => {
      throw ioError();
    });
    const policy = new ManagedNamesPolicy(heldNames);
    expect(policy.check(writeFile(`${HOME}/stocks/notes/a.md`))).toBe("allow");
    expect(policy.check(readFile(`${HOME}/stocks/PROJECT.md`))).toBe("allow");
    expect(policy.check(bash("ls -la"))).toBe("allow");
    expect(policy.check({ ...base, toolName: "web_fetch" } as PolicyContext)).toBe("allow");
    expect(heldNames).not.toHaveBeenCalled();
  });

  it("MN-5 두 프로젝트 중 한쪽만 던져도 거부한다", () => {
    const policy = new ManagedNamesPolicy((projectId) => {
      if (projectId === "crypto") throw ioError();
      return [];
    });
    expect(policy.check(writeFile(`${HOME}/stocks/PROJECT.md`, `${HOME}/crypto/memory.md`))).toBe("deny");
  });

  it("MN-6 같은 프로젝트의 관리 파일 둘은 그 프로젝트를 한 번만 묻는다", () => {
    const heldNames = vi.fn(() => []);
    new ManagedNamesPolicy(heldNames).check(writeFile(`${HOME}/stocks/PROJECT.md`, `${HOME}/stocks/STRUCTURE.md`));
    expect(heldNames).toHaveBeenCalledTimes(1);
    expect(heldNames).toHaveBeenCalledWith("stocks");
  });

  it("MN-7 거부 로그는 프로젝트와 오류 이름만 남기고 경로·메시지를 싣지 않는다", () => {
    const logger = new InMemoryStructuredLogger();
    const policy = new ManagedNamesPolicy(() => {
      throw ioError();
    }, logger);
    policy.check(writeFile(`${HOME}/stocks/PROJECT.md`));
    const records = logger.snapshot().filter((e) => e.event === "security.managed_names.unreadable");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ projectId: "stocks" });
    const text = JSON.stringify(records);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("permission denied");
    expect(text).not.toContain(`${HOME}/stocks/PROJECT.md`);
  });

  it("MN-8 거부 문구는 project.json 을 말하고 경로·자리표시·한글이 없다", () => {
    const reason = MODEL_COPY.deny.engine.managedNamesUnreadable;
    expect(reason.length).toBeGreaterThan(0);
    expect(reason).toContain("project.json");
    expect(reason).not.toMatch(/[/~{}]/);
    expect(reason).not.toMatch(/[가-힣]/);
  });
});
