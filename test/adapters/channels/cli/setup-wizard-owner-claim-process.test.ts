/**
 * owner 확인 중의 실패가 설치 화면을 끄지 않고 토큰을 출력하지 않는다 (T-1806, PM-31).
 *
 * 실제 `runSetupWizard` 를 **자식 프로세스**에서 돌린다(`test/helpers/owner-claim-child.ts`). 처리 안 된 거부로 Node 가
 * 스택을 출력하고 끝나는 것은 같은 프로세스의 테스트로는 볼 수 없다. 자식의 stdout·stderr 전체와, 데이터 폴더에 생긴
 * 파일(로그 포함)을 바이트로 본다. 가짜 토큰만 쓰고 HOME 과 데이터 폴더는 새 임시 폴더다.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { FAKE_TOKEN } from "../../../helpers/fake-telegram-api.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";

const ROOT = path.resolve(import.meta.dirname, "../../../..");
const CHILD = path.join(ROOT, "test/helpers/owner-claim-child.ts");
const SECRET = FAKE_TOKEN.split(":")[1]!;

async function runChild(scenario: string) {
  const dir = makeTempDir("sponge-owner-claim-child-");
  onTestFinished(() => cleanupDir(dir));
  const env = { ...process.env, HOME: dir, SPONGE_DATA_DIR: path.join(dir, "data") };
  // grammy 의 DEBUG 출력이나 검사용 옵션이 켜져 있으면 다른 것을 보게 된다. CI 변수가 있으면 ink 가 마지막 화면만 그린다.
  for (const name of ["DEBUG", "NODE_OPTIONS", "CI", "CONTINUOUS_INTEGRATION"]) Reflect.deleteProperty(env, name);
  const child = spawn(process.execPath, ["--import", "tsx", CHILD, scenario, dir], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  onTestFinished(() => void child.kill("SIGKILL"));
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
  const exit = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal }));
  });
  const files = fs
    .readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((name) => name !== "sponge.config.json" && fs.statSync(path.join(dir, name)).isFile())
    .map((name) => `[${name}]\n${fs.readFileSync(path.join(dir, name), "latin1")}`);
  return { exit, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), files: files.join("\n") };
}

describe("owner 확인 중의 실패 — 실제 설치 화면, 자식 프로세스", () => {
  it.each([
    ["E1 PM-31 코드를 받은 뒤 stop() 의 요청이 끊겨도 확인 화면과 후보가 남고 한 줄로 알린다", "code-stop"],
    ["E1 PM-31 Esc 로 나갈 때 stop() 의 요청이 끊겨도 다시 들어갈 수 있다", "esc-stop"],
    ["E2 PM-31 getMe·deleteWebhook·getUpdates 의 끊김과 401·409 는 오류 화면이고, Enter 로 새 코드를 받는다", "errors"],
    ["G5 PM-31 밀린 개수 조회의 끊김과 401 은 오류 화면이고, 다시 시도하면 다시 조회한다", "pending"],
  ])(
    "%s — 위자드가 꺼지지 않고 토큰이 나오지 않는다",
    async (_name, scenario) => {
      const { exit, stdout, stderr, files } = await runChild(scenario);
      expect(exit, stderr).toEqual({ code: 0, signal: null });
      expect(stderr).toContain(`OWNER-CLAIM-CHILD-END ${scenario} setup aborted`);
      expect(stderr).not.toContain("UnhandledPromiseRejection");
      // 출력이 정말 모였는지: 설치 화면의 글이 있다.
      expect(stdout).toContain("Owner");
      // 토큰을 입력하는 시나리오에서 화면은 입력 중인 글자를 그대로 보인다(채널 단계의 기존 동작). 주소로 나온 것은 없어야 한다.
      expect(stdout).not.toContain(`bot${FAKE_TOKEN}`);
      if (scenario !== "pending") expect(stdout).not.toContain(SECRET);
      expect(stderr).not.toContain(SECRET);
      expect(files).not.toContain(SECRET);
    },
    60_000,
  );
});
