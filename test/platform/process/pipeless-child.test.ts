/** T-2355 — 파일 한도에 걸려 파이프 없이 온 자식을 알아보기 (journal 20261226_pipeless-child-mac, design §5 P1~P6). */
import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { pipelessError } from "../../../src/platform/process/pipeless-child.js";
import { PipelessChild, withoutUncaught } from "../../helpers/pipeless-child.js";

describe("T-2355 pipelessError", () => {
  it.each<[string, StdioOptions]>([
    ["P1 모두 pipe", "pipe"],
    ["P2 stdin 만 ignore", ["ignore", "pipe", "pipe"]],
    ["P3 모두 ignore", "ignore"],
  ])("%s 인 자식은 null", async (_label, stdio) => {
    const child = spawn(process.execPath, ["-e", ""], { stdio });
    const closed = new Promise((resolve) => child.once("close", resolve));
    expect(pipelessError(child)).toBeNull();
    await closed;
  });

  it("P4 없는 실행 파일의 자식은 pid 가 없어도 null", async () => {
    const child = spawn("/no/such/program", [], { stdio: "pipe" });
    const failed = new Promise((resolve) => child.once("error", resolve));
    expect(child.pid).toBeUndefined();
    expect(pipelessError(child)).toBeNull();
    expect(await failed).toMatchObject({ code: "ENOENT" });
  });

  it("P5 파이프 없는 자식은 error 의 오류로 이행된다", async () => {
    await withoutUncaught(async () => {
      const child = new PipelessChild("/bin/x") as unknown as ChildProcess;
      expect(await pipelessError(child)).toMatchObject({ code: "EMFILE" });
    });
  });

  it("P6 ENFILE 도 낸 오류 객체 그대로다", async () => {
    const child = new EventEmitter();
    const error = Object.assign(new Error("spawn x ENFILE"), { code: "ENFILE" });
    process.nextTick(() => child.emit("error", error));
    expect(await pipelessError(child as unknown as ChildProcess)).toBe(error);
  });
});
