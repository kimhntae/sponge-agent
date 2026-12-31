/**
 * 정규 도구 목록(`TOOL_CATALOG`, T-1516 design §3 D2) — 표가 파생되는 원본이 실제 도구와 같은가.
 *
 * - C: 목록 자체(이름 수·이름 집합·중복 검사)
 * - F: 사실 칸 사이의 불변식(경로 선언 목록·변경 포함 관계·채널 조건)
 * - A: 정규 조립이 실제로 등록하는 정의의 사실 = 목록의 사실 — 목록만 맞고 정의가 다르면 표가 거짓이 된다
 */
import { describe, expect, it } from "vitest";
import { checkedCatalog, TOOL_CATALOG } from "../../../src/adapters/tools/catalog.js";
import { PATH_DECLARING_TOOL_NAMES } from "../../../src/adapters/tools/path-declarations.js";
import { createCanonicalToolRegistry, KNOWN_TOOL_NAMES } from "../../helpers/canonical-tool-registry.js";
import { createToolRegistry } from "../../../src/app/bootstrap/tools.js";
import { fakeToolSession, toolEnv } from "../../helpers/tool-session.js";

/** A Telegram session's registry: the ops from the environment, the channel from the session handle (T-1526). */
const telegramRegistry = () =>
  createToolRegistry(
    toolEnv({ messageOpsByChannel: { telegram: {} as never } }),
    fakeToolSession({
      workingDir: "/tmp",
      assembledOnChannel: "telegram",
      getChannelContext: () => ({ channelId: "c", channelType: "telegram", sessionKey: "c", isOwner: true }),
    }),
  );
import { TEST_TOOL_SECURITY } from "../../helpers/tool-security.js";
import { listToolsForModel } from "../../../src/adapters/providers/_common/tool-executor.js";
import { PROBE_RESULT } from "../../../src/adapters/tools/probe-result.js";
import type { ToolRegistry } from "../../../src/contracts/tools/registry.js";

const TELEGRAM = ["telegram_react", "telegram_edit_message", "telegram_delete_message"];
const names = TOOL_CATALOG.map((entry) => entry.name);

describe("T1516 정규 도구 목록", () => {
  it("T1516 C1 이름이 겹치지 않는다", () => {
    expect(new Set(names).size).toBe(names.length);
  });

  it("T1516 C2 이름 집합 = 정규 조립의 도구 + Telegram 메시지 도구 3개", () => {
    expect([...names].sort()).toEqual([...KNOWN_TOOL_NAMES, ...TELEGRAM].sort());
  });

  it("T1516 C3 같은 이름이 두 번 오면 목록을 만들지 않는다", () => {
    const one = { name: "x", security: TEST_TOOL_SECURITY };
    expect(() => checkedCatalog([one, one])).toThrow(/"x" is listed twice/);
    expect(checkedCatalog([one])).toEqual([one]);
  });
});

describe("T1516 사실 칸 불변식", () => {
  it("T1516 F1 declaresPaths 참 집합 = PATH_DECLARING_TOOL_NAMES (declarer Record 의 키)", () => {
    const declaring = TOOL_CATALOG.filter((entry) => entry.security.declaresPaths).map((entry) => entry.name);
    expect(declaring.sort()).toEqual([...PATH_DECLARING_TOOL_NAMES].sort());
  });

  it("T1516 F2 이후 세션을 바꾸는 도구는 모두 변화를 남긴다 (shapesLaterSessions ⊂ mutates)", () => {
    const violating = TOOL_CATALOG.filter((entry) => entry.security.shapesLaterSessions && !entry.security.mutates);
    expect(violating.map((entry) => entry.name)).toEqual([]);
  });

  it("T1516 F3 채널에 묶인 도구는 Telegram 메시지 도구 3개뿐이고 채널은 telegram", () => {
    const bound = TOOL_CATALOG.filter((entry) => entry.security.onlyOnChannel !== null);
    expect(bound.map((entry) => entry.name).sort()).toEqual([...TELEGRAM].sort());
    expect(new Set(bound.map((entry) => entry.security.onlyOnChannel))).toEqual(new Set(["telegram"]));
  });

  it("T1571 F4 사전 점검에서 실제로 도는 도구는 아무것도 남기지 않는다 (probeRunsReal ⇒ !mutates·!shapesLaterSessions)", () => {
    const violating = TOOL_CATALOG.filter(
      (entry) => entry.security.probeRunsReal && (entry.security.mutates || entry.security.shapesLaterSessions),
    );
    expect(violating.map((entry) => entry.name)).toEqual([]);
  });
});

describe("T1516 보안 사실은 모델에 광고되지 않는다", () => {
  it("T1516 S5 정규 조립을 모델에게 보이는 모양으로 렌더하면 security 와 그 칸 이름이 없다", async () => {
    const advertised = await listToolsForModel(createCanonicalToolRegistry());
    expect(advertised.length).toBe(KNOWN_TOOL_NAMES.length);
    for (const tool of advertised) expect(Object.keys(tool).sort(), tool.name).toEqual(["description", "inputSchema", "name"]);
    const text = JSON.stringify(advertised);
    for (const field of ["\"security\"", "\"mutates\"", "\"ingestsExternal\"", "\"onlyOnChannel\"", "\"shapesLaterSessions\"", "\"attachesLineMarks\""]) {
      expect(text.includes(field), field).toBe(false);
    }
  });
});

describe("줄머리를 붙이는 도구 표시 (T-2055)", () => {
  it("LP-02 결과에 줄머리를 붙인다고 표시한 도구는 넷이다", async () => {
    const tools = await createCanonicalToolRegistry().listTools();
    expect(tools.filter((tool) => tool.attachesLineMarks === true).map((tool) => tool.name).sort()).toEqual(["grep", "read_file", "received_file", "web_fetch"]);
  });
});

describe("T1516 조립된 정의의 사실 = 목록의 사실", () => {
  const byName = new Map(TOOL_CATALOG.map((entry) => [entry.name, entry.security]));

  it("T1516 A1 정규 조립의 모든 도구", async () => {
    const tools = await createCanonicalToolRegistry().listTools();
    expect(tools.length).toBe(KNOWN_TOOL_NAMES.length);
    for (const tool of tools) expect(tool.security, tool.name).toEqual(byName.get(tool.name));
  });

  it("T1516 A2 Telegram 세션 조립의 메시지 도구", async () => {
    const tools = await telegramRegistry().listTools();
    const messageTools = tools.filter((tool) => TELEGRAM.includes(tool.name));
    expect(messageTools.map((tool) => tool.name).sort()).toEqual([...TELEGRAM].sort());
    for (const tool of messageTools) expect(tool.security, tool.name).toEqual(byName.get(tool.name));
  });
});

describe("T-1548 도구 문으로 조립을 바꿔도 사전 점검(probe)을 가진 도구는 그대로다", () => {
  /**
   * The tools whose probe does something other than the registry's marker, read the way the change cannot fake:
   * a probe with an input no schema accepts either reads the input (and throws) or is the marker. Taken from main
   * before T-1548 changed the assembly (run 20261126_t1548-tool-input-parse-once, design header).
   */
  const PROBING_BEFORE_T1548 = ["bash", "browser_open", "skill_view"];
  const bogus = { __t1548_bogus: 1 };

  async function probing(registry: ToolRegistry): Promise<string[]> {
    const out: string[] = [];
    for (const { name } of await registry.listTools()) {
      const result = await registry.executeProbe!(name, bogus, new AbortController().signal).then(
        (value) => value,
        () => "threw",
      );
      if (result !== PROBE_RESULT) out.push(name);
    }
    return out.sort();
  }

  it("T1548 P1 executeProbe 를 가진 도구 이름 집합이 변경 전과 같다 (정규 조립 + Telegram 메시지 도구)", async () => {
    const telegram = telegramRegistry();
    const telegramProbing = (await probing(telegram)).filter((name) => TELEGRAM.includes(name));
    expect([...(await probing(createCanonicalToolRegistry())), ...telegramProbing].sort()).toEqual(PROBING_BEFORE_T1548);
  });
});
