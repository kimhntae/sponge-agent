/** T-2367 — 실제 조립이 리눅스 셸 격리가 읽을 파일의 폴더를 기동 때 준비하고, 셸은 그 자리에 남기는 것 없이 돈다(명세 PM-35). */
import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { getDefaultDataLayout } from "../../src/platform/config/default-paths.js";
import { OWNER_KEY, toolResultOf, useScriptedGateway } from "../helpers/scripted-gateway.js";

const scripted = useScriptedGateway();

it("PM-35 G1 남은 것은 기동 때 지워지고, bash 가 돌고, 종료 뒤 폴더가 비어 있다", { timeout: 60_000 }, async () => {
  let left = "";
  const { app, client } = await scripted.launch({
    prepare: () => {
      left = path.join(getDefaultDataLayout().sandboxFilesDir, "sponge-bwrap-old", "seccomp.bpf");
      fs.mkdirSync(path.dirname(left), { recursive: true });
      fs.writeFileSync(left, "x");
    },
  });
  const dir = path.join(app.dataDir, "state", "sandbox-files");
  expect(left.startsWith(dir)).toBe(true);
  expect(fs.readdirSync(dir)).toEqual([]);
  if (process.platform === "linux") expect(fs.statSync(dir).mode & 0o777).toBe(0o700);

  expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
  const requests = await scripted.run(client, OWNER_KEY, [{ name: "bash", input: { command: "echo launch-$((40 + 2))" } }]);
  expect(toolResultOf(requests)).toContain("launch-42");

  await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
  await app.running.dispose();
  expect(fs.readdirSync(dir)).toEqual([]);
});
