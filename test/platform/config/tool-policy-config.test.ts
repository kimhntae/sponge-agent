import { describe, it, expect } from "vitest";
import { loadToolPolicyConfig, ToolPolicyValidationError } from "../../../src/platform/config/tool-policy-config.js";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { BROKEN_YAML_WITH_MARK, YAML_MARK } from "../../helpers/broken-yaml.js";
import { P_CLASS, P_EXT, UNREADABLE_PATTERN_MARK } from "../../helpers/unreadable-tool-patterns.js";
import { toolPatternProblem } from "../../../src/core/security/tool-name-pattern.js";
import { isDeniedByGlobalRules } from "../../../src/app/security/tool-capability-tables.js";
import { TOOL_CATALOG } from "../../../src/adapters/tools/catalog.js";

function writeTempYaml(content: string): string {
  const filePath = path.join(os.tmpdir(), `tool-policy-test-${Date.now()}-${Math.random()}.yaml`);
  fs.writeFileSync(filePath, content, "utf-8");
  return filePath;
}

describe("loadToolPolicyConfig", () => {
  it("ENOENT → { rules: [] } 반환 (graceful 저하)", () => {
    const result = loadToolPolicyConfig("/nonexistent/path/tool-policy.yaml");
    expect(result).toEqual({ rules: [] });
  });

  it("deny 규칙이 있는 유효한 YAML 파싱", () => {
    const filePath = writeTempYaml(`
rules:
  - effect: deny
    tools:
      - bash_exec
    reason: "blocked"
`);
    try {
      const config = loadToolPolicyConfig(filePath);
      expect(config.rules).toHaveLength(1);
      expect(config.rules[0]!.effect).toBe("deny");
      expect(config.rules[0]!.tools).toContain("bash_exec");
    } finally {
      fs.unlinkSync(filePath);
    }
  });

  it("잘못된 YAML → ToolPolicyValidationError throw", () => {
    const filePath = writeTempYaml("this: is: bad: yaml: {{{");
    try {
      expect(() => loadToolPolicyConfig(filePath)).toThrow(ToolPolicyValidationError);
    } finally {
      fs.unlinkSync(filePath);
    }
  });

  it.each(BROKEN_YAML_WITH_MARK)("파싱 오류 문장은 줄·칸만 싣고 파일 내용은 싣지 않는다 — %s", (_name, body) => {
    const filePath = writeTempYaml(body);
    try {
      let message = "";
      try {
        loadToolPolicyConfig(filePath);
      } catch (err) {
        message = err instanceof Error ? err.message : "";
      }
      expect(message).toContain("Failed to parse tool-policy YAML");
      expect(message).toMatch(/\(line \d+, column \d+\)/);
      expect(message).not.toContain(YAML_MARK);
    } finally {
      fs.unlinkSync(filePath);
    }
  });

  it("effect가 allow|deny 아닐 때 ToolPolicyValidationError throw", () => {
    const filePath = writeTempYaml(`
rules:
  - effect: block
    tools:
      - bash
`);
    try {
      expect(() => loadToolPolicyConfig(filePath)).toThrow(ToolPolicyValidationError);
      // 사용자가 터미널에서 읽는 기동 실패 사유 — 어긋난 자리(path)와 이유가 그대로 실린다.
      expect(() => loadToolPolicyConfig(filePath)).toThrow(
        `tool-policy.yaml schema validation failed at ${filePath}:\n  /rules/0/effect: Expected union value`,
      );
    } finally {
      fs.unlinkSync(filePath);
    }
  });

  it("tools 배열이 비어있으면 ToolPolicyValidationError throw (minItems: 1)", () => {
    const filePath = writeTempYaml(`
rules:
  - effect: deny
    tools: []
`);
    try {
      expect(() => loadToolPolicyConfig(filePath)).toThrow(ToolPolicyValidationError);
    } finally {
      fs.unlinkSync(filePath);
    }
  });

  it("version: '1' 필드 허용", () => {
    const filePath = writeTempYaml(`
version: "1"
rules:
  - effect: allow
    tools:
      - read_file
`);
    try {
      const config = loadToolPolicyConfig(filePath);
      expect(config.version).toBe("1");
    } finally {
      fs.unlinkSync(filePath);
    }
  });

  it("ENOENT 아닌 읽기 에러 → ToolPolicyValidationError throw", () => {
    // Passing a directory path triggers EISDIR, not ENOENT
    expect(() => loadToolPolicyConfig(os.tmpdir())).toThrow(ToolPolicyValidationError);
  });

  // T-1731: the retired `profile` key is no longer accepted — it is an unknown top-level key like any other.
  it.each(["profile: readonly", "profile: full"])("tool-policy-profile-invalid %j 가 든 파일은 검증에 실패한다", (line) => {
    const filePath = writeTempYaml(`${line}\nrules: []\n`);
    try {
      expect(() => loadToolPolicyConfig(filePath)).toThrow(ToolPolicyValidationError);
    } finally {
      fs.unlinkSync(filePath);
    }
  });

  it("T1506-C11 다른 모르는 최상위 키는 여전히 실패한다 (스키마는 닫힌 채)", () => {
    const filePath = writeTempYaml("unknownKey: 1\nrules: []\n");
    try {
      expect(() => loadToolPolicyConfig(filePath)).toThrow(ToolPolicyValidationError);
    } finally {
      fs.unlinkSync(filePath);
    }
  });
});

describe("loadToolPolicyConfig — minimatch 가 못 읽는 패턴 (T-1814)", () => {
  type Rule = { effect: "allow" | "deny"; tools: string[] };
  // JSON is valid YAML, so patterns with any characters land in the file unchanged.
  const policyFile = (rules: Rule[]): string => writeTempYaml(`rules: ${JSON.stringify(rules)}\n`);
  const errorOf = (filePath: string): ToolPolicyValidationError => {
    try {
      loadToolPolicyConfig(filePath);
    } catch (err) {
      if (err instanceof ToolPolicyValidationError) return err;
      throw err;
    }
    throw new Error("expected ToolPolicyValidationError");
  };
  const withFile = <T>(filePath: string, body: (filePath: string) => T): T => {
    try {
      return body(filePath);
    } finally {
      fs.unlinkSync(filePath);
    }
  };

  it("T1814 L1 못 읽는 패턴은 설정 오류 — 파일 경로·규칙 번호", () => {
    withFile(policyFile([{ effect: "deny", tools: [P_EXT] }]), (filePath) => {
      const err = errorOf(filePath);
      expect(err.message.startsWith(`tool-policy.yaml pattern check failed at ${filePath}:`)).toBe(true);
      expect(err.message).toContain("rule 1, pattern 1: ");
    });
  });

  it("T1814 L2 메시지에 패턴 글자가 없다", () => {
    withFile(policyFile([{ effect: "deny", tools: [P_EXT] }, { effect: "deny", tools: [P_CLASS] }]), (filePath) => {
      expect(errorOf(filePath).message).not.toContain(UNREADABLE_PATTERN_MARK);
    });
  });

  it("T1814 L3 못 읽는 패턴을 모두, 1부터 센 위치로", () => {
    const rules: Rule[] = [
      { effect: "allow", tools: ["read_file"] },
      { effect: "deny", tools: ["bash", "browser_*", P_EXT] },
      { effect: "deny", tools: [P_CLASS] },
    ];
    withFile(policyFile(rules), (filePath) => {
      const lines = errorOf(filePath).message.split("\n").slice(1);
      expect(lines).toEqual([
        `  rule 2, pattern 3: ${toolPatternProblem(P_EXT)!}`,
        `  rule 3, pattern 1: ${toolPatternProblem(P_CLASS)!}`,
      ]);
    });
  });

  it("T1814 L4 파일 없음은 그대로", () => {
    expect(loadToolPolicyConfig("/nonexistent/path/tool-policy.yaml")).toEqual({ rules: [] });
  });

  it("T1814 L5 빈 규칙은 그대로 시작한다", () => {
    withFile(writeTempYaml("rules: []\n"), (filePath) => {
      expect(loadToolPolicyConfig(filePath)).toEqual({ rules: [] });
    });
  });

  it("T1814 L6 정상 패턴 파일은 전과 같은 값", () => {
    const rules: Rule[] = [
      { effect: "allow", tools: ["read_file", "mcp__*"] },
      { effect: "deny", tools: ["{bash,write_file}", "browser_*"] },
      { effect: "deny", tools: ["*"] },
    ];
    withFile(policyFile(rules), (filePath) => {
      expect(loadToolPolicyConfig(filePath)).toEqual({ rules });
    });
  });

  it("T1814 L7 스키마 오류가 먼저", () => {
    withFile(writeTempYaml(`rules: ${JSON.stringify([{ effect: "maybe", tools: [P_EXT] }])}\n`), (filePath) => {
      const message = errorOf(filePath).message;
      expect(message).toContain("schema validation failed");
      expect(message).not.toContain("pattern check");
    });
  });

  it("T1814 P1 로더를 통과한 정책은 판정 때 던지지 않는다", () => {
    const rules: Rule[] = [
      { effect: "allow", tools: ["read_file", "mcp__*", "!(bash)"] },
      { effect: "deny", tools: ["{bash,write_file}", "browser_*", "*"] },
    ];
    withFile(policyFile(rules), (filePath) => {
      const config = loadToolPolicyConfig(filePath);
      for (const entry of TOOL_CATALOG) {
        expect(() => isDeniedByGlobalRules(config.rules, entry.name)).not.toThrow();
      }
    });
  });
});

describe("ToolPolicyValidationError", () => {
  it("name이 ToolPolicyValidationError", () => {
    const err = new ToolPolicyValidationError("test");
    expect(err.name).toBe("ToolPolicyValidationError");
  });
});
