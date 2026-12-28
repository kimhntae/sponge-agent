/**
 * `sponge setup` 위자드를 진짜 터미널에서 넘기는 순서 — 스텝이 늘거나 자리가 바뀌면 여기만 고친다.
 * 배포할 때만 도는 launchd 화면 시험(`test/launchd/gateway-screens.launchd.ts`)과 e2e(`setup-wizard-terminal.e2e.test.ts`)가 같이 쓴다.
 * 터미널을 여는 쪽이 격리를 정한다 — 여기서는 화면을 기다리고 키를 누르기만 한다.
 */
import type { Terminal } from "../launchd/terminal.js";

export const RUN_MODE = "Gateway 실행 방식";
export const RESTART = "Gateway가 이미 실행 중입니다. 새 설정은 재시작해야 반영됩니다.";
export const REVIEW = "Enter로 저장하고 적용";
export const picked = (label: string): string => `> (●) ${label}`;

export interface SetupWalkOptions {
  /** 저장된 설정이 없으면 공급자(Claude Code CLI)를 고른다. */
  readonly pickProvider?: boolean;
  /** 도구 화면에서 web_search 를 뒤집는다 — 눈에 띄는 값 하나를 바꾼 설정을 만든다. */
  readonly toggleWebSearch?: boolean;
}

/** 위자드의 첫 화면부터 실행 방식 화면까지. */
export async function walkToRunMode(setup: Terminal, { pickProvider = false, toggleWebSearch = false }: SetupWalkOptions = {}): Promise<void> {
  await setup.waitFor(picked("한국어"));
  await setup.press("Enter");
  await setup.waitFor("Enter로 설정 시작");
  await setup.press("Enter");
  await setup.waitFor("AI 공급자 선택");
  if (pickProvider) {
    await setup.press("Space");
    await setup.waitFor("> [x] Claude Code CLI");
  }
  await setup.press("Enter");
  await setup.waitFor(/> .*cc-/);
  await setup.press("Enter");
  await setup.waitFor("Space로 web_search 토글");
  if (toggleWebSearch) await setup.press("Space");
  await setup.press("Enter");
  await setup.waitFor("내장 스킬 선택");
  await setup.press("Enter");
  await setup.waitFor("Space로 Telegram 토글");
  await setup.press("Enter");
  await setup.waitFor(RUN_MODE);
}

/** 실행 방식 화면에서 Enter — 다음에 온 화면. 질문은 키를 기다리므로 나왔다면 놓치지 않는다. */
export async function afterRunMode(setup: Terminal): Promise<"restart" | "review"> {
  await setup.press("Enter");
  return (await setup.waitFor(new RegExp(`${RESTART}|${REVIEW}`))).includes(RESTART) ? "restart" : "review";
}
