/**
 * 응답 언어 줄의 **배선** — 설정의 `language` 가 실제 조립을 지나 모델이 받는 요청까지 닿는다 (design §5 B9·B10).
 * 줄은 시스템 프롬프트가 아니라 사용자 턴 앞 `<project_context>` 블록의 끝에 실린다(T-1905).
 *
 * 기본 지시문이 영어 한 벌이 된 뒤 답변 언어를 정하는 것은 그 한 줄이다. 조립 지점 하나가 `locale` 을 빠뜨리면
 * 타입 검사는 통과해도(기본값을 넣었다면) 한국어 사용자가 영어 답을 받는다 — 그래서 실제 Gateway 를 띄워 모델 대역이
 * 받은 프롬프트를 본다. 실제 모델이 그 줄을 **따르는지**는 통합 TC-HARN-15 의 몫이다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GROUP_KEY, OWNER_KEY, systemOf, useScriptedGateway } from "../helpers/scripted-gateway.js";

const { launch, run } = useScriptedGateway();
const HANGUL = /[가-힣]/;

const withLanguage = (language: "ko" | "en") => ({
  prepare: (): void => {
    const configDir = path.join(process.env["SPONGE_DATA_DIR"]!, "config");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, "sponge.config.json"), JSON.stringify({ language }));
  },
});
const count = (text: string, needle: string): number => text.split(needle).length - 1;
/** The text of the request's first user message — the turn with the `<project_context>` block in front. */
const firstUserText = (request: { messages: unknown[] } | undefined): string => {
  const first = request?.messages[0] as { content?: unknown } | undefined;
  const content = first?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part) => (part as { text?: string }).text ?? "").join("\n");
  return "";
};

describe("응답 언어 줄이 모델에 닿는다", () => {
  it.each([
    ["en", "English"],
    ["ko", "Korean"],
  ] as const)("B10 language: %s — 소유자 세션과 제3자 세션의 요청에 '%s' 응답 언어 줄이 한 번, 사용자 턴 앞 블록의 마지막 줄로 있다 (T-1905)", async (language, name) => {
    const { app, client } = await launch(withLanguage(language));
    expect(app.exits).toEqual([]);
    expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);

    for (const sessionKey of [OWNER_KEY, GROUP_KEY]) {
      const request = (await run(client, sessionKey))[0];
      const system = systemOf(request);
      expect(count(system, "User's preferred language:"), sessionKey).toBe(0);
      expect(system.startsWith("You are sponge,"), sessionKey).toBe(true);
      const turn = JSON.stringify(request?.messages ?? []);
      expect(count(turn, "User's preferred language:"), sessionKey).toBe(1);
      const block = firstUserText(request);
      const inner = block.slice(block.indexOf("<project_context>"), block.indexOf("</project_context>")).trimEnd();
      expect(inner.endsWith(`User's preferred language: ${name}`), sessionKey).toBe(true);
    }
  });

  it("B9 한국어 설정에서도 sponge 가 쓴 지시문은 영어다 — 한글은 프로젝트가 가진 글에서만 온다", async () => {
    const { client } = await launch(withLanguage("ko"));
    expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
    const system = systemOf((await run(client, OWNER_KEY))[0]);
    const workspace = system.slice(0, system.indexOf("</sponge_workspace>"));
    expect(workspace).toContain("## Workspace");
    expect(workspace).not.toMatch(HANGUL);
  });
});

// 2026-10-13 — 화면 채널 밖에서 만드는 사용자 알림까지 설정의 언어가 닿는다 (design §5 N-81·N-92).
describe("설정의 언어가 런타임의 알림까지 닿는다", () => {
  it.each([
    ["en", "There is no conversation to compact yet"],
    ["ko", "압축할 대화가 아직 없습니다"],
  ] as const)("N-81 N-92 language: %s — 조립이 돌려주는 언어와, 대화 없는 세션의 /compact 사유", async (language, reason) => {
    const { app, client } = await launch(withLanguage(language));
    // 진입점이 내부 오류 알림의 언어로 쓰는 값이다.
    expect(app.running.locale).toBe(language);

    expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
    const response = await client.request("sessions.compact", { sessionKey: OWNER_KEY });
    // 조립이 설정값 대신 고정된 언어를 넘기면 두 언어 가운데 하나가 여기서 실패한다.
    expect(JSON.stringify(response)).toContain(reason);
  });
});
