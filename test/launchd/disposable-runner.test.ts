/** 막음의 판정(T-1781) — 조건 하나만 어긋나도 실제 launchd 시험은 시작하지 않는다. 실제 설정으로 부른 막음은 `launchd-release-gate.test.ts`. */
import { describe, expect, it } from "vitest";
import { assertDisposableRunner, runnerRefusals, type RunnerFacts } from "./disposable-runner.js";

const RUNNER: RunnerFacts = {
  platform: "darwin",
  githubActions: "true",
  runnerEnvironment: "github-hosted",
  userName: "runner",
  serviceInstalled: false,
};

describe("launchd 시험의 막음", () => {
  it("G1 GitHub 가 빌려준 macOS 러너면 돈다", () => {
    expect(runnerRefusals(RUNNER)).toEqual([]);
    expect(() => assertDisposableRunner(RUNNER)).not.toThrow();
  });

  const wrong: [string, Partial<RunnerFacts>, RegExp][] = [
    ["리눅스", { platform: "linux" }, /macOS 가 아니다/],
    ["Actions 밖", { githubActions: undefined }, /GitHub Actions 안이 아니다/],
    ["자기 기계를 붙인 러너", { runnerEnvironment: "self-hosted" }, /빌려준 러너가 아니다/],
    ["러너 변수가 없음", { runnerEnvironment: undefined }, /빌려준 러너가 아니다/],
    ["다른 계정", { userName: "someone" }, /러너 계정/],
    ["서비스가 이미 있음", { serviceInstalled: true }, /이미 등록돼 있다/],
  ];
  it.each(wrong)("G2 %s 이면 그 이유 하나로 멈춘다", (_name, change, reason) => {
    const facts = { ...RUNNER, ...change };
    expect(runnerRefusals(facts)).toEqual([expect.stringMatching(reason)]);
    expect(() => assertDisposableRunner(facts)).toThrow(/GitHub 의 쓰고 버리는 macOS 러너에서만 돈다/);
  });

  it("G3 개발자 기계에서는 맞지 않은 조건을 모두 말한다", () => {
    const facts: RunnerFacts = { platform: "darwin", githubActions: undefined, runnerEnvironment: undefined, userName: "someone", serviceInstalled: true };
    expect(runnerRefusals(facts)).toHaveLength(4);
    expect(runnerRefusals({ ...facts, platform: "linux" })).toHaveLength(5);
  });
});
