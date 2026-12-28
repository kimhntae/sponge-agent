/**
 * `sponge chat` 화면을 진짜 터미널에서 읽을 때 "떴다"와 "준비됐다"를 가르는 규칙 (T-2342).
 *
 * 화면은 Gateway 에 붙기 전에 먼저 그려진다. 입력줄 `❯` 가 보여도 `session.init` 답은 아직일 수 있고, 접속 줄(`Gateway 시작함`)·배너·
 * 첫 프로젝트(`daily`)는 그 답 뒤에야 있다. 작업 폴더 줄은 그 답으로만 그려진다 — 답이 배너보다 늦어도 자기 줄로 나온다.
 * 그래서 준비를 기다릴 때는 `CHAT_READY`, "채팅 화면이 뜨지 않았다"를 볼 때는 더 넓은 `CHAT_INPUT_LINE` 을 쓴다.
 */
import { cliText } from "../../src/adapters/channels/cli/cli-text.js";

/** 입력줄이 그려졌다 — 연결 전에도 그렇다. */
export const CHAT_INPUT_LINE = /^❯/m;

/** `session.init` 답까지 받은 화면: 작업 폴더 줄이 있고 그 아래에 입력줄이 있다. */
export const CHAT_READY = new RegExp(`${cliText("ko").workspaceDir("").trimEnd()}[\\s\\S]*${CHAT_INPUT_LINE.source}`, "m");
