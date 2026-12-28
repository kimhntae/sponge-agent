/**
 * E-1 T-2331 — macOS 에서 에이전트 셸의 `git` 은 `/usr/bin` 의 중계 명령이 아니라 개발 도구의 실제 `git` 이다. 실제 조립·실제 셸이고
 * 모델만 대본이다. 어느 파일인지만 묻고 `git` 을 실행하지 않는다. 개발 도구가 없는 기계(리눅스 포함)에는 견줄 폴더가 없어 건너뛴다.
 */
import path from "node:path";
import { expect, it, vi } from "vitest";
import { readDeveloperTools } from "../../src/platform/process/developer-tools.js";
import { failureOf } from "../helpers/gateway-boot.js";
import { OWNER_KEY, toolResultOf, useScriptedGateway } from "../helpers/scripted-gateway.js";

const { launch, run } = useScriptedGateway();
const { gitDir } = await readDeveloperTools();

it.skipIf(gitDir === null)("E-1 실제 Gateway 의 bash 에서 git 은 개발 도구의 실제 git 이다", async () => {
  const { client } = await launch({ prepare: () => vi.stubEnv("PATH", "/usr/bin:/bin:/usr/sbin:/sbin") });
  expect(failureOf(await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))).toBeUndefined();
  const requests = await run(client, OWNER_KEY, [{ name: "bash", input: { command: 'echo "found=$(command -v git)"' } }]);
  const result = toolResultOf(requests);
  expect(/found=([^\\"]*)/.exec(result)?.[1], result).toBe(path.join(gitDir ?? "", "git"));
});
