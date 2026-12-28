/**
 * T-2198 — Gateway 가 받은 `PATH` 로 bash 도구가 `claude` 를 찾는다. 실제 조립·실제 셸이고 모델만 대본이다.
 *
 * 예전에는 사람이 launchd 서비스 위에서 봤다(TC-DAEMON-06 — 둘로 나눠 옮기고 폐기). launchd 의 최소 `PATH` 가 아니라 install 한 셸의
 * `PATH` 가 서비스 프로세스에 닿는지는 배포할 때 `test/launchd/gateway-screens.launchd.ts` 의 "TC-DAEMON-06" 이 보고, 그 프로세스의
 * `PATH` 가 bash 결과까지 가는지를 여기서 본다. 가짜 `claude` 의 자리는 기계의 진짜와 겹치지 않아, 진짜를 찾아 통과할 수 없다.
 *
 * 셸은 login shell 이라 기계의 `/etc/profile` 이 물려받은 `PATH` 앞에 진짜 `claude` 의 폴더를 더할 수 있다(T-2333). 그 뒤에 읽히는 임시
 * HOME 의 `.bash_profile` 이 가짜 폴더를 맨 앞으로 되돌린다 — **이미 `PATH` 에 있을 때만**이라, Gateway 의 `PATH` 가 셸까지 오지 않으면
 * 되돌릴 것이 없어 실패한다.
 */
import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { failureOf } from "../helpers/gateway-boot.js";
import { OWNER_KEY, toolResultOf, useScriptedGateway } from "../helpers/scripted-gateway.js";

const { launch, run } = useScriptedGateway();
/** launchd 가 서비스에 주는 기본값. */
const LAUNCHD_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

it("DAEMON-06 bash 도구의 which claude 가 Gateway 의 PATH 에 있는 그 파일을 찾는다", async () => {
  let bin = "";
  const { client } = await launch({
    prepare: () => {
      bin = path.join(process.env["HOME"]!, ".local", "bin");
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      fs.writeFileSync(path.join(process.env["HOME"]!, ".bash_profile"), `case ":$PATH:" in *":${bin}:"*) PATH="${bin}:$PATH" ;; esac\n`);
      vi.stubEnv("PATH", `${bin}:${process.env["PATH"] ?? LAUNCHD_PATH}`);
    },
  });
  // 소유자의 CLI 자리로 들어온 대화에만 bash 가 있다.
  expect(failureOf(await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))).toBeUndefined();
  const requests = await run(client, OWNER_KEY, [{ name: "bash", input: { command: 'echo "found=$(which claude)"; echo "path=$PATH"' } }]);
  const result = toolResultOf(requests);
  expect(/found=([^\\"]*)/.exec(result)?.[1], result).toBe(path.join(bin, "claude")); // [06-1]
  const given = /path=([^\\"]*)/.exec(result)?.[1];
  expect(given?.split(":")).toContain(bin); // [06-2]
  expect(given).not.toBe(LAUNCHD_PATH);
});
