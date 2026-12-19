import { describe, it, expect } from "vitest";
import {
  MCP_SERVER_NAME,
  isolatesToClaudeNativeSearch,
  isolatesToSpongeTools,
  spongeMcpToolName,
  stripMcpPrefix,
  toolNamingFor,
} from "../../../src/core/mcp/tool-name.js";
import { MCP_BRIDGE_PROVIDER_ID } from "../../../src/contracts/providers/descriptor.js";
import { renderToolNames } from "../../../src/core/tools/tool-name-placeholder.js";

describe("spongeMcpToolName (T-1177)", () => {
  it("T-1177 내부 이름에 sponge MCP 접두사를 붙인다", () => {
    expect(spongeMcpToolName("bash")).toBe("mcp__sponge__bash");
  });

  it("T-1177 이미 접두사가 붙은 이름은 그대로 — 이중 접두사가 생기지 않는다", () => {
    expect(spongeMcpToolName("mcp__sponge__bash")).toBe("mcp__sponge__bash");
  });

  it("T-1177 stripMcpPrefix 의 역함수다", () => {
    for (const name of ["bash", "tool_output", "skill_update"]) {
      expect(stripMcpPrefix(spongeMcpToolName(name))).toBe(name);
    }
  });
});

describe("stripMcpPrefix", () => {
  it("sponge 접두를 벗겨 내부 이름을 돌려준다", () => {
    expect(stripMcpPrefix("mcp__sponge__bash")).toBe("bash");
    expect(stripMcpPrefix("mcp__sponge__skill_view")).toBe("skill_view");
  });

  it("접두가 없으면 그대로 돌려준다 (네이티브 provider 경로)", () => {
    expect(stripMcpPrefix("bash")).toBe("bash");
  });

  /**
   * 남의 서버 도구를 우리 이름으로 오인하면 sponge 정책이 엉뚱한 대상에 적용된다.
   * 접두는 우리 것만 벗긴다.
   */
  it("다른 MCP 서버의 접두는 벗기지 않는다", () => {
    expect(stripMcpPrefix("mcp__other__bash")).toBe("mcp__other__bash");
    expect(stripMcpPrefix("mcp__github__create_pr")).toBe("mcp__github__create_pr");
  });

  it("접두는 MCP 서버 이름에서 나온다", () => {
    expect(stripMcpPrefix(`mcp__${MCP_SERVER_NAME}__write_file`)).toBe("write_file");
  });
});

describe("isolatesToSpongeTools — 툴 격리 검증 (CRIT-01 보증)", () => {
  it("sponge MCP 도구만 있으면 true", () => {
    expect(isolatesToSpongeTools(["mcp__sponge__bash", "mcp__sponge__skill_view"])).toBe(true);
  });

  /**
   * deny-list가 낡아 네이티브가 하나라도 새어 나온 상태. 이걸 잡지 못하면 그 도구의 호출은
   * sponge 정책·스캔·훅을 통과하지 않고, **아무 신호도 남지 않는다**.
   */
  it("네이티브가 하나라도 섞이면 false", () => {
    expect(isolatesToSpongeTools(["mcp__sponge__bash", "Read"])).toBe(false);
    expect(isolatesToSpongeTools(["Bash"])).toBe(false);
  });

  it("다른 MCP 서버 도구가 섞여도 false", () => {
    expect(isolatesToSpongeTools(["mcp__sponge__bash", "mcp__other__x"])).toBe(false);
  });

  /** 도구 0개는 MCP 연결 실패를 뜻한다 — 조용히 무능해지는 것이지 안전한 게 아니다. */
  it("빈 배열은 false (정상 상태가 아니다)", () => {
    expect(isolatesToSpongeTools([])).toBe(false);
  });
});

describe("isolatesToClaudeNativeSearch — claude-native backend 격리 검증", () => {
  it("정확히 {StructuredOutput, WebSearch} + MCP 0개면 true", () => {
    expect(isolatesToClaudeNativeSearch(["StructuredOutput", "WebSearch"], 0)).toBe(true);
    expect(isolatesToClaudeNativeSearch(["WebSearch", "StructuredOutput"], 0)).toBe(true);
  });

  it("추가 도구가 섞이면 false", () => {
    expect(isolatesToClaudeNativeSearch(["StructuredOutput", "WebSearch", "Bash"], 0)).toBe(false);
  });

  it("MCP 서버가 하나라도 붙으면 false — 도구 목록이 일치해도", () => {
    expect(isolatesToClaudeNativeSearch(["StructuredOutput", "WebSearch"], 1)).toBe(false);
  });

  it("도구가 부족하면 false", () => {
    expect(isolatesToClaudeNativeSearch(["WebSearch"], 0)).toBe(false);
  });

  it("빈 배열은 false", () => {
    expect(isolatesToClaudeNativeSearch([], 0)).toBe(false);
  });

  /** 본 run의 isolatesToSpongeTools와 반대 불변식이다 — sponge MCP 도구만 있으면 여기선 false다. */
  it("isolatesToSpongeTools와 불변식이 다르다 (같은 입력에 다른 결과)", () => {
    const spongeAdvertised = ["mcp__sponge__bash"];
    expect(isolatesToSpongeTools(spongeAdvertised)).toBe(true);
    expect(isolatesToClaudeNativeSearch(spongeAdvertised, 1)).toBe(false);
  });
});

describe("toolNamingFor — provider 별 도구 이름 규칙 (T-1189)", () => {
  it("K1 MCP 브리지 provider 의 모델은 MCP 이름으로 부른다", () => {
    expect(renderToolNames("use {{tool:skill_create}}", toolNamingFor(MCP_BRIDGE_PROVIDER_ID))).toBe(
      "use mcp__sponge__skill_create",
    );
  });

  it("K2 그 밖의 provider(모르는 이름·default 포함)는 내부 이름 그대로다", () => {
    for (const provider of ["anthropic", "openai", "google", "default", "unknown"]) {
      expect(renderToolNames("use {{tool:skill_create}}", toolNamingFor(provider)), provider).toBe("use skill_create");
    }
  });
});
