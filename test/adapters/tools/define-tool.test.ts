/**
 * `defineTool`·`invalidInputText` (T-1219) — 스키마와 검증기가 한 원본에서 나오고, 광고에는 검증기가 새지 않으며,
 * 위반 사유 문장은 칸·이유를 담는다. run 20261112_t1219-tool-input-validation §5 D1·D2·위험 1·B1.
 */
import { Type } from "@sinclair/typebox";
import { describe, expect, it, vi } from "vitest";
import { listToolsForModel } from "../../../src/adapters/providers/_common/tool-executor.js";
import { defineTool, implementTool, invalidInputText } from "../../../src/adapters/tools/define-tool.js";
import { parserFor } from "../../../src/contracts/parse.js";
import { createReadFileTool } from "../../../src/adapters/tools/fs/read-file-tool.js";
import { createCronTools } from "../../../src/adapters/tools/cron/index.js";
import { TEST_TOOL_SECURITY } from "../../helpers/tool-security.js";
import { toolRegistryForTest } from "../../helpers/test-tool-registry.js";

const createCronToolRegistry = (deps: Parameters<typeof createCronTools>[0]) =>
  toolRegistryForTest(createCronTools(deps));

const Schema = Type.Object({ n: Type.Integer({ minimum: 1 }) }, { additionalProperties: false });

describe("defineTool", () => {
  it("D1 inputSchema 는 스키마 그대로, parseInput 은 그 스키마로 판정한다", () => {
    const def = defineTool("t", "desc", Schema, TEST_TOOL_SECURITY);
    expect(def.inputSchema).toBe(Schema);
    expect(def.parseInput({ n: 2 })).toEqual({ ok: true, value: { n: 2 } });
    const bad = def.parseInput({ n: 0 });
    expect(bad?.ok).toBe(false);
    if (bad && !bad.ok) expect(bad.issues.map((i) => i.path)).toContain("/n");
  });

  it("위험 1 광고 정의에는 parseInput 이 없다 (맨 이름·MCP 이름 둘 다)", async () => {
    const registry = { listTools: async () => [defineTool("t", "desc", Schema, TEST_TOOL_SECURITY)], executeTool: async () => "x" };
    for (const naming of [undefined, (n: string) => `mcp__sponge__${n}`]) {
      const listed = await listToolsForModel(registry, naming);
      for (const tool of listed) {
        expect(Object.keys(tool).sort()).toEqual(["description", "inputSchema", "name"]);
        expect(JSON.stringify(tool)).not.toContain("parseInput");
      }
    }
  });

  it("T-1284 D3 Type.Unknown() 대역은 {} 로 직렬화되고 어떤 입력도 받는다", () => {
    const def = defineTool("x", "d", Type.Unknown(), TEST_TOOL_SECURITY);
    expect(JSON.stringify(def.inputSchema)).toBe("{}");
    for (const input of [{}, { a: 1 }, "s", 1, null, []]) {
      expect(def.parseInput(input).ok, JSON.stringify(input)).toBe(true);
    }
  });
});

describe("invalidInputText", () => {
  it("D2 칸: 이유를 '; ' 로 잇고, 빈 칸은 / 로, 같은 항목은 한 번", () => {
    const text = invalidInputText("read_file", [
      { path: "", message: "Expected object" },
      { path: "/offset", message: "Expected number to be greater or equal to 1" },
      { path: "/offset", message: "Expected number to be greater or equal to 1" },
    ]);
    expect(text).toMatch(/^read_file: invalid input — \/: Expected object; \/offset: Expected number to be greater or equal to 1\. /);
    expect(text.match(/\/offset/g)).toHaveLength(1);
  });

  it("D2 사유가 비어도 문장이 된다", () => {
    expect(invalidInputText("x", [])).toMatch(/^x: invalid input — \/: /);
  });
});

describe("B1 깔때기 밖에서 도구 본문을 직접 불러도 실제 위반 칸이 실린다", () => {
  it("read_file offset 0 — 'path is required' 같은 고정 문장이 아니다", async () => {
    const tool = toolRegistryForTest([createReadFileTool("/tmp")]);
    await expect(tool.executeTool("read_file", { path: "a.txt", offset: 0 })).rejects.toThrow(/read_file: invalid input — \/offset: /);
  });

  it("cron_delete — 없는 id 칸이 사유에 실린다", async () => {
    const registry = createCronToolRegistry({} as never);
    await expect(registry.executeTool("cron_delete", {}, new AbortController().signal)).rejects.toThrow(
      /cron_delete: invalid input — \/id: /,
    );
  });
});

/**
 * T-1548 — 도구 문(`implementTool`): 본문은 정의의 parser 가 넘긴 값만 받고, 틀린 입력은 본문 앞에서 공통 문장으로 끝난다.
 * run 20261126_t1548-tool-input-parse-once §5 G1·G2.
 */
describe("implementTool (T-1548)", () => {
  const definition = defineTool("t1548", "d", Schema, TEST_TOOL_SECURITY);
  const signal = () => new AbortController().signal;
  const issuesOf = (input: unknown) => {
    const parsed = parserFor(Schema)(input);
    return parsed.ok ? [] : parsed.issues;
  };

  it("T1548 G1 틀린 입력은 TypeError(invalidInputText(...)) 로 던지고 본문을 부르지 않는다 — execute·executeProbe 둘 다", async () => {
    const execute = vi.fn(async () => "ran");
    const executeProbe = vi.fn(async () => "probed");
    const tool = implementTool(definition, { execute, executeProbe });
    const bad = { n: 0 };
    const expected = invalidInputText("t1548", issuesOf(bad));
    for (const run of [() => tool.execute(bad, signal()), () => tool.executeProbe!(bad, signal())]) {
      const error = await run().then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(TypeError);
      expect(error instanceof Error ? error.message : undefined).toBe(expected);
    }
    expect(execute).not.toHaveBeenCalled();
    expect(executeProbe).not.toHaveBeenCalled();
  });

  it("T1548 G2 body 에 executeProbe 가 있을 때만 Tool.executeProbe 가 있고, 파싱된 값을 받는다", async () => {
    const without = implementTool(definition, { execute: async () => "ran" });
    expect(typeof without.executeProbe).toBe("undefined");

    const executeProbe = vi.fn(async (input: { n: number }) => input.n);
    const withProbe = implementTool(definition, { execute: async () => "ran", executeProbe });
    expect(typeof withProbe.executeProbe).toBe("function");
    const input = { n: 2 };
    expect(await withProbe.executeProbe!(input, signal())).toBe(2);
    // `parserFor` hands back the same reference it checked (§2), so the body got the parser's value itself.
    expect(executeProbe.mock.calls[0]?.[0]).toBe(input);
  });

  it("T1548 G3 refuseFirst 는 입력 검사보다 앞이다 — 꺼진 도구는 틀린 입력에도 꺼짐을 말한다", async () => {
    const execute = vi.fn(async () => "ran");
    const off = implementTool(definition, {
      refuseFirst: () => {
        throw new Error("off");
      },
      execute,
    });
    await expect(off.execute({ n: 0 }, signal())).rejects.toThrow(/^off$/);
    await expect(off.execute({ n: 1 }, signal())).rejects.toThrow(/^off$/);
    expect(execute).not.toHaveBeenCalled();
  });
});
