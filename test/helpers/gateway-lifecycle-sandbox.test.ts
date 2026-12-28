/** T-2342 — Gateway 가 뜨지 않은 실패의 기록: 재료가 없거나 읽을 수 없어도 던지지 않아 원래 오류를 가리지 않는다. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { describeGatewayFailure, groupProcesses, useLifecycleSandbox } from "./gateway-lifecycle-sandbox.js";

const sandboxes = useLifecycleSandbox();

describe("describeGatewayFailure", () => {
  it("아무것도 뜨지 않은 샌드박스에서는 없는 것을 없다고 적고, 명령 출력·프로세스 표·부하를 싣는다", async () => {
    const box = await sandboxes.make();
    const text = await describeGatewayFailure(box, { output: "명령이 낸 글\n", processes: "프로세스 표" });
    expect(text).toContain("pid 파일: (없음)");
    expect(text).toContain(`포트 ${String(box.port)} 연결: false`);
    expect(text).toContain("── 끊기 직전 프로세스\n프로세스 표");
    expect(text).toContain("── 명령 출력\n명령이 낸 글");
    expect(text).toContain("── gateway-boot.log\n(없음)");
    expect(text).toContain("── gateway.log\n(없음)");
    expect(text).toMatch(/1분 부하 \d+\.\d\d/);
  });

  it("읽을 수 없는 로그가 있어도 나머지를 적는다", async () => {
    const box = await sandboxes.make();
    const logs = path.join(box.dataDir, "logs");
    fs.mkdirSync(path.join(logs, "gateway-boot.log"), { recursive: true });
    fs.writeFileSync(path.join(logs, "gateway.log"), "첫 줄\n끝 줄\n");
    const text = await describeGatewayFailure(box, { output: "" });
    expect(text).toContain("── gateway-boot.log\n(읽지 못함: ");
    expect(text).toContain("── gateway.log\n첫 줄\n끝 줄");
    expect(text).toContain("── 끊기 직전 프로세스\n(찍지 못함");
    expect(text).toContain("── 명령 출력\n(없음)");
  });
});

describe("groupProcesses", () => {
  it("산 그룹은 그 프로세스를, 끝난 그룹은 남은 것이 없음을 적는다", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    const pid = child.pid!;
    try {
      expect(groupProcesses(pid)).toMatch(new RegExp(`^\\s*${String(pid)}\\s`, "m"));
    } finally {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    expect(groupProcesses(pid)).toBe(`(그룹 ${String(pid)} 에 남은 프로세스 없음)`);
  });
});
