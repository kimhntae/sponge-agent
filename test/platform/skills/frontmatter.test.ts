import { describe, it, expect } from "vitest";
import {
  parseFrontmatter,
  type ParsedFrontmatter,
} from "../../../src/platform/skills/frontmatter.js";
import { describeSkillError } from "../../../src/core/skills/skill-error-text.js";
import { SkillMetadataSchema } from "../../../src/contracts/skills/types.js";

function ok(content: string): ParsedFrontmatter {
  const result = parseFrontmatter(content);
  if (!result.ok) throw new Error(`파싱 실패: ${JSON.stringify(result.failure)}`);
  return result.value;
}

describe("parseFrontmatter", () => {
  it("name·description 파싱", () => {
    const content = `---
name: github
description: Interact with GitHub using the gh CLI.
---

# GitHub Skill
`;
    const parsed = ok(content);
    expect(parsed.name).toBe("github");
    expect(parsed.description).toBe("Interact with GitHub using the gh CLI.");
  });

  it("metadata JSON 필드 파싱", () => {
    const content = `---
name: github
description: GitHub tool
metadata: {"sponge": {"requires": {"bins": ["gh"]}}}
---
`;
    expect(ok(content).metadata.sponge?.requires?.bins).toEqual(["gh"]);
  });

  const failureOf = (metadataLine: string) => {
    const result = parseFrontmatter(`---\nname: briefing\ndescription: d\nmetadata: ${metadataLine}\n---\n`);
    return result.ok ? undefined : result.failure;
  };
  const parsedWith = (metadataLine: string) => ok(`---\nname: briefing\ndescription: d\nmetadata: ${metadataLine}\n---\n`);

  // T-1731: the removed declarations are no longer read or dropped — the schema rejects them like any unknown key.
  it.each([
    ["skill-exec", '{"sponge": {"exec": [{"id": "fetch", "run": "curl x"}]}}'],
    ["skill-exec", '{"sponge": {"exec": "bad"}}'],
    ["skill-run", '{"sponge": {"run": "curl -sS https://example.com"}}'],
    ["skill-files", '{"sponge": {"files": ["/abs/a.py"]}}'],
    ["skill-run", '{"sponge": {"requires": {"bins": ["gh"]}, "run": "x", "files": ["/a"]}}'],
  ])("%s 옛 선언(%s)이 남은 스킬은 schema_mismatch", (_label, line) => {
    expect(failureOf(line)).toEqual({ kind: "malformed_metadata", reason: "schema_mismatch" });
  });

  it("LR-F05 SR1-F09 옛 칸이 아닌 모르는 sponge 키·틀린 requires 는 schema_mismatch", () => {
    for (const line of [
      '{"sponge": {"extra": 1}}',
      '{"sponge": {"run": "echo", "extra": 1}}',
      '{"sponge": {"requires": {"bins": "gh"}}}',
    ]) {
      expect(failureOf(line)).toEqual({ kind: "malformed_metadata", reason: "schema_mismatch" });
    }
  });

  it("LR-F06 다른 최상위 키 아래의 게이트 선언은 schema 보다 먼저 foreign_gate", () => {
    expect(failureOf('{"other": {"requires": {"bins": ["gh"]}}}')).toEqual({ kind: "malformed_metadata", reason: "foreign_gate" });
    // The sponge entry is wrong too, but the foreign gate is reported first — otherwise it would be lumped into schema_mismatch.
    expect(failureOf('{"x": {"requires": {}}, "sponge": {"bogus": 1}}')).toEqual({
      kind: "malformed_metadata",
      reason: "foreign_gate",
    });
  });

  it("foreign_gate — sponge 칸의 게이트 키마다, 다른 키 아래 두면 거부한다 (키 목록은 스키마가 원본)", () => {
    const gateKeys = Object.keys(SkillMetadataSchema.properties.sponge.properties);
    expect(gateKeys.length).toBeGreaterThanOrEqual(1);
    expect(gateKeys).toContain("requires");
    for (const key of gateKeys) {
      expect(failureOf(JSON.stringify({ x: { [key]: {} } })), key).toEqual({ kind: "malformed_metadata", reason: "foreign_gate" });
    }
  });

  it("foreign_gate — sponge 와 함께 있어도, 이름이 무엇이든 같은 모양이면 거부한다", () => {
    for (const line of [
      '{"sponge": {"requires": {"bins": ["gh"]}}, "other": {"requires": {}}}',
      '{"legacyTool": {"requires": {}}}',
      '{"anyTool": {"requires": {"env": ["X"]}}}',
    ]) {
      expect(failureOf(line), line).toEqual({ kind: "malformed_metadata", reason: "foreign_gate" });
    }
  });

  it("foreign_gate 가 아니다 — 게이트 키 없는 다른 키·객체 아닌 값·두 단계 아래·자기 키 아님·sponge 칸", () => {
    for (const line of [
      '{"legacyTool": {"run": "x"}}',
      '{"other": "requires"}',
      '{"other": null}',
      '{"other": [{"requires": {}}]}',
      '{"other": {"nested": {"requires": {}}}}',
      '{"other": {"__proto__": {"requires": {}}}}',
      '{"sponge": {"requires": {"bins": ["gh"]}}}',
    ]) {
      expect(failureOf(line), line).toBeUndefined();
    }
    expect(parsedWith('{"sponge": {"requires": {"bins": ["gh"]}}}').metadata.sponge?.requires?.bins).toEqual(["gh"]);
  });

  it("T-2081 C1 최상위에 바로 적은 requires 는 foreign_gate 로 거부한다", () => {
    expect(failureOf('{"requires": {"bins": ["gh"]}}')).toEqual({ kind: "malformed_metadata", reason: "foreign_gate" });
  });

  it("T-2081 C2 sponge 칸의 게이트 키마다, 최상위에 바로 두면 거부한다 (키 목록은 스키마가 원본)", () => {
    const gateKeys = Object.keys(SkillMetadataSchema.properties.sponge.properties);
    expect(gateKeys.length).toBeGreaterThanOrEqual(1);
    expect(gateKeys).toContain("requires");
    for (const key of gateKeys) {
      expect(failureOf(JSON.stringify({ [key]: {} })), key).toEqual({ kind: "malformed_metadata", reason: "foreign_gate" });
    }
  });

  it("T-2081 C3 최상위 게이트 키는 값의 모양과 무관하게, schema 보다 먼저 foreign_gate", () => {
    for (const line of [
      '{"requires": "gh"}',
      '{"requires": null}',
      '{"requires": []}',
      '{"requires": {}}',
      '{"requires": {"bins": "gh"}}',
    ]) {
      expect(failureOf(line), line).toEqual({ kind: "malformed_metadata", reason: "foreign_gate" });
    }
  });

  it("T-2081 C4 sponge 와 함께 있어도·sponge 칸이 틀려도 최상위 게이트 키는 foreign_gate 가 먼저", () => {
    for (const line of [
      '{"sponge": {"requires": {"bins": ["gh"]}}, "requires": {"bins": ["gh"]}}',
      '{"requires": {}, "sponge": {"bogus": 1}}',
    ]) {
      expect(failureOf(line), line).toEqual({ kind: "malformed_metadata", reason: "foreign_gate" });
    }
  });

  it("T-2081 C5 sponge.requires 는 통과한다", () => {
    expect(failureOf('{"sponge": {"requires": {"bins": ["gh"]}}}')).toBeUndefined();
    expect(parsedWith('{"sponge": {"requires": {"bins": ["gh"]}}}').metadata.sponge?.requires?.bins).toEqual(["gh"]);
  });

  it("T-2081 C6·C7 게이트 키가 없는 최상위 키·이름만 비슷한 키는 통과한다", () => {
    for (const line of [
      '{"other": {"run": "x"}}',
      '{"author": "me"}',
      '{"other": "requires"}',
      '{"tags": ["requires"]}',
      '{"requires_x": {}}',
      '{"sponge_requires": {}}',
    ]) {
      expect(failureOf(line), line).toBeUndefined();
    }
  });

  it("LR-F08 sponge 밖의 같은 이름 키는 건드리지 않는다", () => {
    const parsed = parsedWith('{"other": {"run": "x", "files": ["a"]}}');
    expect(Reflect.get(parsed.metadata, "other")).toEqual({ run: "x", files: ["a"] });
  });

  it("foreign_gate 안내는 sponge·requires 를 말한다 (ko·en)", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = describeSkillError({ kind: "malformed_metadata", reason: "foreign_gate" }, locale);
      expect(text).toContain('"sponge"');
      expect(text).toContain("requires");
    }
  });

  it("LR-E01 schema_mismatch 안내는 없어진 run·files 를 말하지 않는다 (ko·en)", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = describeSkillError({ kind: "malformed_metadata", reason: "schema_mismatch" }, locale);
      expect(text).toContain("requires");
      // The wrapper sentence says "run requirements (requires)" — only the key list must not name the old keys.
      expect(text).not.toMatch(/\bfiles\b|run a string|run 은/);
    }
  });

  it("run 없는 기존 metadata도 그대로 파싱된다 (선택 필드 — 회귀 없음)", () => {
    const content = `---
name: github
description: GitHub tool
metadata: {"sponge": {"requires": {"bins": ["gh"]}}}
---
`;
    expect(ok(content).metadata.sponge?.requires?.bins).toEqual(["gh"]);
  });

  it("SC-43 SR1-F04 계열 — 실행 줄과 무관한 기존 거절(schema_mismatch)은 그대로", () => {
    expect(failureOf('{"sponge": {"requires": {"bins": "gh"}}}')).toEqual({ kind: "malformed_metadata", reason: "schema_mismatch" });
  });

  it("SC-43 SR1-F10 회귀 — 빈 metadata 객체·sponge 없는 metadata 는 성공, 다른 키 아래 게이트는 foreign_gate", () => {
    expect(failureOf("{}")).toBeUndefined();
    expect(failureOf('{"other": {"x": 1}}')).toBeUndefined();
    expect(failureOf('{"other": {}}')).toBeUndefined();
    expect(failureOf('{"other": {"requires": {"bins": ["gh"]}}}')).toEqual({
      kind: "malformed_metadata",
      reason: "foreign_gate",
    });
  });

  it("metadata 필드 없을 때 빈 metadata 반환 (게이팅할 뜻이 없는 스킬)", () => {
    const content = `---
name: mytool
description: A tool
---
`;
    expect(ok(content).metadata).toEqual({});
  });

  it("name 없을 때 missing_required", () => {
    const result = parseFrontmatter(`---
description: A tool
---
`);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.kind).toBe("missing_required");
      if (result.failure.kind === "missing_required") {
        expect(result.failure.missing).toEqual(["name"]);
      }
    }
  });

  it("description 없을 때 missing_required", () => {
    const result = parseFrontmatter(`---
name: mytool
---
`);
    expect(result.ok).toBe(false);
    if (!result.ok && result.failure.kind === "missing_required") {
      expect(result.failure.missing).toEqual(["description"]);
    }
  });

  it("frontmatter 블록 없을 때 no_frontmatter", () => {
    const result = parseFrontmatter(`# Just markdown, no frontmatter
Some content here.
`);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.kind).toBe("no_frontmatter");
  });

  it("frontmatter 블록 닫히지 않을 때 no_frontmatter", () => {
    const result = parseFrontmatter(`---
name: mytool
description: A tool
`);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.kind).toBe("no_frontmatter");
  });

  it("name·description 앞뒤 공백 제거", () => {
    const parsed = ok(`---
name:   github
description:   Some desc
---
`);
    expect(parsed.name).toBe("github");
    expect(parsed.description).toBe("Some desc");
  });

  it("백틱 있는 description 처리 (실제 SKILL.md 형식)", () => {
    const parsed = ok(`---
name: github
description: Interact with GitHub using the \`gh\` CLI.
metadata: {"sponge": {"requires": {"bins": ["gh"]}}}
---
`);
    expect(parsed.description).toContain("`gh`");
  });

  it("frontmatter 블록 이후 body 내용 추출", () => {
    const parsed = ok(`---
name: github
description: GitHub tool
---

# GitHub Skill
Some content here.
`);
    expect(parsed.body).toBe("# GitHub Skill\nSome content here.");
  });

  it("frontmatter 이후 아무것도 없으면 빈 문자열 body 반환", () => {
    expect(
      ok(`---
name: mytool
description: A tool
---
`).body,
    ).toBe("");
  });

  // -------------------------------------------------------------------------
  // metadata fail-closed
  //
  // 이 블록이 막는 것: `metadata` 한 줄이 깨졌을 때 예전 구현은 `{}`를 돌려줬고,
  // `isEligible`은 빈 metadata를 "요구사항 없음 = 항상 적격"으로 읽었다. 결과적으로
  // 오타 하나가 requires.bins·requires.env 게이팅을 통째로 제거해, 자격증명 없는
  // 환경에 스킬이 그대로 노출됐다. 예외도 로그도 없이.
  // -------------------------------------------------------------------------
  describe("metadata가 깨지면 스킬 전체를 거부한다 (fail-closed)", () => {
    function failureOf(metadataLine: string) {
      const result = parseFrontmatter(`---
name: mytool
description: A tool
${metadataLine}
---
`);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      return result.failure;
    }

    it("잘못된 JSON → malformed_metadata(invalid_json)", () => {
      const failure = failureOf("metadata: {not valid json}");
      expect(failure.kind).toBe("malformed_metadata");
      if (failure.kind === "malformed_metadata") {
        expect(failure.reason).toBe("invalid_json");
      }
    });

    it("닫는 중괄호 누락 → malformed_metadata", () => {
      // 실제로 가장 흔한 형태의 오타.
      const failure = failureOf('metadata: {"sponge": {"requires": {"bins": ["gh"]}}');
      expect(failure.kind).toBe("malformed_metadata");
    });

    it("값이 비면 → malformed_metadata(empty)", () => {
      // 선언은 남았는데 값이 사라진 형태 — 게이팅 유실과 구분되지 않으므로 거부한다.
      const failure = failureOf("metadata:");
      expect(failure.kind).toBe("malformed_metadata");
      if (failure.kind === "malformed_metadata") {
        expect(failure.reason).toBe("empty");
      }
    });

    it("JSON이지만 객체가 아니면 → malformed_metadata(not_an_object)", () => {
      // JSON.parse는 통과하므로 try/catch만으로는 안 걸린다.
      for (const raw of ["metadata: 42", "metadata: null", 'metadata: ["gh"]']) {
        const failure = failureOf(raw);
        expect(failure.kind).toBe("malformed_metadata");
        if (failure.kind === "malformed_metadata") {
          expect(failure.reason).toBe("not_an_object");
        }
      }
    });

    // JSON으로는 멀쩡한데 **모양**이 틀린 경우. JSON.parse만 믿으면 전부 통과한다.
    it.each([
      ['metadata: {"sponge": {"requires": {"env": null}}}', "env 선언이 통째로 무시됨"],
      ['metadata: {"sponge": {"requires": {"bins": 42}}}', "isEligible 순회 중 예외"],
      ['metadata: {"sponge": {"requires": {"bins": "gh"}}}', "문자 단위로 순회됨"],
      ['metadata: {"sponge": {"requires": {"env": ["OK", 7]}}}', "배열 원소 타입 불일치"],
      ['metadata: {"sponge": "gh"}', "네임스페이스가 객체가 아님"],
    ])("모양이 틀린 metadata는 거부한다 — %s (%s)", (line) => {
      const failure = failureOf(line);
      expect(failure.kind).toBe("malformed_metadata");
      if (failure.kind === "malformed_metadata") {
        expect(failure.reason).toBe("schema_mismatch");
      }
    });

    // ★ 개명으로 새로 닫힌 구멍. `sponge`는 우리 네임스페이스라 유효한 키를 전부
    // 알기 때문에 오타를 거부할 수 있다 — 남의 이름이었다면 "우리가 모르는 새 키"와
    // 오타를 구분할 수 없어 열어둘 수밖에 없었다.
    it.each([
      'metadata: {"sponge": {"requiresBin": ["gh"]}}',
      'metadata: {"sponge": {"requires": {"bin": ["gh"]}}}',
      'metadata: {"sponge": {"requires": {"bins": ["gh"]}, "platform": ["darwin"]}}',
    ])("sponge 안의 필드명 오타·미구현 키를 거부한다 — %s", (line) => {
      const failure = failureOf(line);
      expect(failure.kind).toBe("malformed_metadata");
      if (failure.kind === "malformed_metadata") {
        expect(failure.reason).toBe("schema_mismatch");
      }
    });

    it("★ 다른 키 아래 둔 게이트 선언은 조용히 무시하지 않고 거부한다", () => {
      // 무시하면 최상위 모르는 키로 취급돼 requires가 사라지고 **항상 적격**이 된다.
      // 다른 도구의 칸에 적은 요구 조건이 게이팅 유실을 되살리지 않게 막는 것이 이 케이스의 목적이다.
      const failure = failureOf('metadata: {"someOtherTool": {"requires": {"bins": ["gh"]}}}');
      expect(failure.kind).toBe("malformed_metadata");
      if (failure.kind === "malformed_metadata") {
        expect(failure.reason).toBe("foreign_gate");
      }
    });

    it("모르는 키는 허용한다 — 다른 도구의 메타데이터가 섞여도 스킬을 버리지 않는다", () => {
      const parsed = ok(`---
name: mytool
description: A tool
metadata: {"sponge": {"requires": {"bins": ["gh"]}}, "someOtherTool": {"x": 1}}
---
`);
      expect(parsed.metadata.sponge?.requires?.bins).toEqual(["gh"]);
    });

    it("빈 JSON 객체는 정상 — 선언했으나 요구사항이 없는 경우", () => {
      expect(ok(`---
name: mytool
description: A tool
metadata: {}
---
`).metadata).toEqual({});
    });
  });
});
