import { describe, expect, it } from "vitest";
import { Type } from "@sinclair/typebox";
import {
  bareToolName,
  matchesFilledToolNames,
  renderToolDefinition,
  renderToolNames,
  renderToolNamesDeep,
  type ToolNaming,
} from "../../../src/core/tools/tool-name-placeholder.js";
import { spongeMcpToolName } from "../../../src/core/mcp/tool-name.js";
import { fillTemplate } from "../../../src/core/text/template.js";
import { defineTool } from "../../../src/adapters/tools/define-tool.js";
import { TEST_TOOL_SECURITY } from "../../helpers/tool-security.js";

const PREFIXED: ToolNaming = (name) => `mcp__sponge__${name}`;

describe("renderToolNames (T-1181)", () => {
  it("C1 자리표시를 이름 규칙으로 채운다", () => {
    expect(renderToolNames("use {{tool:grep}}", PREFIXED)).toBe("use mcp__sponge__grep");
  });

  it("C2 여러 개·같은 이름 반복을 전부 채우고 나머지 바이트는 그대로", () => {
    expect(renderToolNames("a {{tool:glob}}, b {{tool:grep}}, c {{tool:glob}}.", PREFIXED)).toBe(
      "a mcp__sponge__glob, b mcp__sponge__grep, c mcp__sponge__glob.",
    );
  });

  it("C3 값 자리표시는 건드리지 않는다", () => {
    expect(renderToolNames("{{tool:skill_update}} {{name}}", PREFIXED)).toBe("mcp__sponge__skill_update {{name}}");
  });

  it("C4 깨진 자리표시는 바꾸지 않는다", () => {
    for (const text of ["{{tool:}}", "{{tool:a b}}", "{tool:x}", "{{tool:Write}}"]) {
      expect(renderToolNames(text, PREFIXED)).toBe(text);
    }
  });

  it("C5 맨 이름 규칙은 자리표시 없는 원래 문장과 바이트가 같다", () => {
    expect(renderToolNames("Use {{tool:skill_update}} to revise it.", bareToolName)).toBe(
      "Use skill_update to revise it.",
    );
  });

  it("spongeMcpToolName 규칙으로 MCP 이름이 된다(접두가 두 번 붙지 않는다)", () => {
    expect(renderToolNames("{{tool:write_file}}", spongeMcpToolName)).toBe("mcp__sponge__write_file");
  });

  it("fillTemplate 는 도구 자리표시를 지나가고 값 자리표시만 채운다", () => {
    expect(fillTemplate("use {{tool:write_file}} for {{path}}", { path: "a" })).toBe("use {{tool:write_file}} for a");
  });

});

describe("matchesFilledToolNames", () => {
  const template = "use {{tool:web_fetch}} (a.b*) not {{tool:bash}}";
  it("맨 이름·접두 이름 어느 쪽으로 채워도 같은 줄로 본다", () => {
    expect(matchesFilledToolNames(template, "use web_fetch (a.b*) not bash")).toBe(true);
    expect(matchesFilledToolNames(template, "use mcp__sponge__web_fetch (a.b*) not mcp__sponge__bash")).toBe(true);
  });
  it("다른 이름·다른 글자는 아니다 (정규식 특수문자는 글자 그대로)", () => {
    expect(matchesFilledToolNames(template, "use grep (a.b*) not bash")).toBe(false);
    expect(matchesFilledToolNames(template, "use web_fetch (aXb*) not bash")).toBe(false);
    expect(matchesFilledToolNames(template, "use web_fetch (a.b*) not bash!")).toBe(false);
  });
  it("자리표시가 없으면 글자 그대로 비교", () => {
    expect(matchesFilledToolNames("plain", "plain")).toBe(true);
    expect(matchesFilledToolNames("plain", "plain ")).toBe(false);
  });
});

describe("renderToolNamesDeep", () => {
  it("숫자·boolean·null·undefined 는 같은 값", () => {
    for (const value of [1, true, false, null, undefined]) expect(renderToolNamesDeep(value, PREFIXED)).toBe(value);
  });

  it("배열·객체의 문자열 값만 채우고 모양·키는 그대로, 입력은 변하지 않는다", () => {
    const input = { ok: false, count: 2, notes: ["use {{tool:web_fetch}}", "plain"], "{{tool:bash}}": "k" };
    const before = structuredClone(input);
    const out = renderToolNamesDeep(input, PREFIXED);
    expect(out).toEqual({ ok: false, count: 2, notes: ["use mcp__sponge__web_fetch", "plain"], "{{tool:bash}}": "k" });
    expect(input).toEqual(before);
  });

  it("자리표시가 없으면 같은 참조를 돌려준다", () => {
    const input = { a: ["x", { b: "y" }] };
    expect(renderToolNamesDeep(input, PREFIXED)).toBe(input);
  });
});

describe("renderToolDefinition", () => {
  it("C6 설명과 inputSchema 의 모든 깊이 문자열을 채우고 name·구조 키는 그대로", () => {
    const schema = Type.Object({
      list: Type.Array(Type.Object({ id: Type.String({ description: "as shown by {{tool:cron_list}}" }) })),
    });
    const out = renderToolDefinition(
      defineTool("cron_update", "Same as {{tool:cron_create}}.", schema, TEST_TOOL_SECURITY),
      PREFIXED,
    );
    expect(out.name).toBe("cron_update");
    expect(out.description).toBe("Same as mcp__sponge__cron_create.");
    expect(JSON.stringify(out.inputSchema)).toBe(
      JSON.stringify(schema).replace("{{tool:cron_list}}", "mcp__sponge__cron_list"),
    );
    expect(JSON.stringify(out.inputSchema)).not.toContain("{{tool:");
    // TypeBox 의 심볼 표지는 복사본에도 남는다.
    expect(Object.getOwnPropertySymbols(out.inputSchema)).toEqual(Object.getOwnPropertySymbols(schema));
  });

  it("T-1284 R2-b 렌더한 정의의 키는 name·description·inputSchema 셋뿐이고 직렬화는 렌더 전과 같다", () => {
    const def = defineTool("t", "plain", Type.Object({ a: Type.String() }), TEST_TOOL_SECURITY);
    for (const naming of [bareToolName, PREFIXED]) {
      const out = renderToolDefinition(def, naming);
      expect(Object.keys(out).sort()).toEqual(["description", "inputSchema", "name"]);
      expect("parseInput" in out).toBe(false);
      expect(JSON.stringify(out)).toBe(
        JSON.stringify({ name: def.name, description: def.description, inputSchema: def.inputSchema }),
      );
    }
  });
});
