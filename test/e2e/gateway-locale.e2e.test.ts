/**
 * 설정의 `language` 가 실제 조립을 거쳐 RPC 오류 문장까지 닿는가 (T-50).
 *
 * 필수 옵션은 조립이 리터럴을 넘겨도 컴파일된다 — "부팅 때 정한 언어가 핸들러에 닿는다"는 실제 조립
 * (`entrypoints/gateway/start.ts`)을 띄워야 확인된다. 기계의 로캘에 흔들리지 않게 설정 파일로 언어를 정한다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { boot, connectClient, failureOf, type Booted, type Frame } from "../helpers/gateway-boot.js";

const HANGUL = /[가-힣]/;

let app: Booted | undefined;
let client: Awaited<ReturnType<typeof connectClient>> | undefined;
afterEach(async () => {
  client?.close();
  if (app) {
    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
    app.cleanup();
  }
  app = undefined;
  client = undefined;
});

/** 설정 파일에 언어를 적어 두고 띄운다. OS 로캘은 반대 언어로 둬서 설정이 이기는지도 함께 본다. */
async function bootWith(language: "en" | "ko") {
  app = await boot(
    { LC_ALL: language === "en" ? "ko_KR.UTF-8" : "en_US.UTF-8" },
    {
      prepare: () => {
        const configDir = path.join(process.env["SPONGE_DATA_DIR"]!, "config");
        fs.mkdirSync(configDir, { recursive: true });
        fs.writeFileSync(path.join(configDir, "sponge.config.json"), JSON.stringify({ language }));
      },
    },
  );
  client = await connectClient(app.port);
  const attached = await client.request("session.init", { cwd: "/tmp" });
  return { sessionKey: String((attached["payload"] as Frame)["sessionKey"]), client };
}

const messageOf = (response: Frame): string => {
  const failure = failureOf(response) as { message?: string } | undefined;
  return failure?.message ?? "";
};

describe("Gateway 의 언어 — 설정이 핸들러까지 닿는다", () => {
  it("T-50 language: en — RPC 오류 문장이 영어다", async () => {
    const { sessionKey, client: c } = await bootWith("en");

    const emptyValue = messageOf(await c.request("context.set", { sessionKey, key: "ticket", value: "   " }));
    expect(emptyValue).toBe("The value is empty.");
    const badKey = messageOf(await c.request("context.set", { sessionKey, key: "!!!", value: "v" }));
    expect(badKey).toContain("40");
    const bypass = messageOf(await c.request("bypass.set", { sessionKey: "project:nope:cli:main", on: true }));
    const skill = messageOf(await c.request("skill.show", { sessionKey, name: "no-such-skill" }));
    for (const message of [emptyValue, badKey, bypass, skill]) {
      expect(message).not.toBe("");
      expect(HANGUL.test(message)).toBe(false);
    }

    // /ctx-viz 의 행 이름도 Gateway 가 그 언어로 만든다.
    const inspect = (await c.request("context.inspect", { sessionKey }))["payload"] as { sections: Array<{ label: string }> };
    expect(inspect.sections.length).toBeGreaterThan(0);
    expect(inspect.sections.filter((s) => HANGUL.test(s.label))).toEqual([]);
  });

  it("T-50 language: ko — 같은 자리에 옮기기 전의 한국어 문장이 온다", async () => {
    const { sessionKey, client: c } = await bootWith("ko");

    expect(messageOf(await c.request("context.set", { sessionKey, key: "ticket", value: "   " }))).toBe("값이 비어 있습니다.");
    expect(messageOf(await c.request("context.set", { sessionKey, key: "!!!", value: "v" }))).toBe(
      "키는 영문·숫자·하이픈·언더스코어 1~40자여야 합니다.",
    );
    expect(messageOf(await c.request("bypass.set", { sessionKey: "project:nope:cli:main", on: true }))).toBe(
      "bypass는 CLI 세션에서만 켤 수 있습니다.",
    );
    expect(messageOf(await c.request("skill.show", { sessionKey, name: "no-such-skill" }))).toBe(
      "해당 이름의 초안이나 스킬을 찾을 수 없습니다.",
    );

    const inspect = (await c.request("context.inspect", { sessionKey }))["payload"] as { sections: Array<{ id: string; label: string }> };
    expect(inspect.sections.find((s) => s.id === "runtimePrompt")?.label).toBe("런타임 프롬프트");
  });
});
