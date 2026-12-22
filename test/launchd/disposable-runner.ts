/**
 * launchd 시험이 돌아도 되는 기계인가 — GitHub 가 한 번 쓰고 버리는 macOS 러너뿐이다.
 *
 * 서비스 라벨(`com.sponge.gateway`)과 정의 파일 자리는 계정에 하나다. 데이터 폴더를 격리해도 서비스는 격리되지 않아, 사용자 기계에서
 * 돌면 실사용 Gateway 서비스를 내리고 덮어쓴다. 그래서 건너뛰지 않고 **실패한다** — 건너뛴 시험은 통과로 보인다.
 * 계정 이름은 환경 변수가 아니라 OS 에서 읽는다: 셸에 남은 변수만으로는 열리지 않는다.
 */
import fs from "node:fs";
import os from "node:os";
import { launchdPlistPath } from "../../src/platform/daemon/service-manager.js";

export interface RunnerFacts {
  readonly platform: NodeJS.Platform;
  /** `GITHUB_ACTIONS` */
  readonly githubActions: string | undefined;
  /** `RUNNER_ENVIRONMENT` — GitHub 가 빌려준 러너는 `github-hosted`, 자기 기계를 붙인 것은 `self-hosted`. */
  readonly runnerEnvironment: string | undefined;
  /** OS 가 아는 계정 이름. */
  readonly userName: string;
  /** 이 계정에 Gateway 서비스 정의가 이미 있다 — 시험이 만든 것이 아니다. */
  readonly serviceInstalled: boolean;
}

/** 돌면 안 되는 이유 전부. 비어 있으면 돌아도 된다. */
export function runnerRefusals(facts: RunnerFacts): string[] {
  const refusals: string[] = [];
  if (facts.platform !== "darwin") refusals.push(`macOS 가 아니다 (${facts.platform})`);
  if (facts.githubActions !== "true") refusals.push("GitHub Actions 안이 아니다 (GITHUB_ACTIONS)");
  if (facts.runnerEnvironment !== "github-hosted") refusals.push("GitHub 가 빌려준 러너가 아니다 (RUNNER_ENVIRONMENT)");
  if (facts.userName !== "runner") refusals.push("러너 계정(runner)이 아니다");
  if (facts.serviceInstalled) refusals.push("Gateway 서비스가 이미 등록돼 있다");
  return refusals;
}

export function assertDisposableRunner(
  facts: RunnerFacts = {
    platform: process.platform,
    githubActions: process.env["GITHUB_ACTIONS"],
    runnerEnvironment: process.env["RUNNER_ENVIRONMENT"],
    userName: os.userInfo().username,
    serviceInstalled: fs.existsSync(launchdPlistPath(os.userInfo().homedir)),
  },
): void {
  const refusals = runnerRefusals(facts);
  if (refusals.length === 0) return;
  throw new Error(
    `launchd 시험은 GitHub 의 쓰고 버리는 macOS 러너에서만 돈다 — 이 계정의 실제 Gateway 서비스를 내리고 덮어쓰기 때문이다: ${refusals.join(" · ")}`,
  );
}
