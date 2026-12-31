import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { shellHasNetwork } from "../../../src/core/security/trust-capabilities.js";
import fs from "node:fs";
import path from "node:path";
import { minimatch } from "minimatch";
import {
  THIRD_PARTY_CHANGE_DENY_RULES,
  TRUST_CLAMP_RULES,
} from "../../../src/app/security/tool-capability-tables.js";
import { assembleToolPolicy } from "../../../src/app/bootstrap/security.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { executeToolCall } from "../../../src/adapters/providers/_common/tool-executor.js";
import { BashPermissionGate, type BashGateInput } from "../../../src/adapters/tools/bash/permission-gate.js";
import { resolvePathBoundary, type SandboxProjectSource } from "../../../src/app/security/sandbox-resolver.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../../src/contracts/config/sandbox-config.js";
import type { AttemptInput } from "../../../src/contracts/execution.js";
import type { ProjectManifest } from "../../../src/contracts/projects/manifest.js";
import type { InputTrust, SessionTrust } from "../../../src/contracts/projects/context.js";
import type { RequestPathApproval } from "../../../src/contracts/security/approval.js";
import type { ToolRegistry } from "../../../src/contracts/tools/registry.js";
import { makeTempDir, cleanupDir } from "../../helpers/temp-dir.js";
import { createCanonicalToolRegistry, KNOWN_TOOL_NAMES } from "../../helpers/canonical-tool-registry.js";
import {
  PATH_DECLARING_TOOL_NAMES,
  declarePathsFor,
  isPathExemptToolName,
} from "../../../src/adapters/tools/path-declarations.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { listKnownTools } from "../../helpers/listed-tools.js";
import { defineTool } from "../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../helpers/tool-security.js";

/** 테스트의 상대경로 해석 기준 — 프로덕션에서는 조립부가 세션 루트를 채운다. */
const WD = "/tmp";

/**
 * 정책 도달성 검사 — "선언된 규칙이 실제로 무언가를 막을 수 있는가".
 *
 * 배경: `OwnerOnlyPolicy`는 `session.spawn`·`cron.*`·`agent.kill`을 막도록
 * 선언돼 있었지만 그런 이름의 도구는 존재한 적이 없다. 게이트는 죽어 있었고,
 * 테스트는 존재하지 않는 도구명으로만 검증해 초록불을 유지했다 — 6주간
 * 아무도 몰랐다. 사람 눈으로 잡히는 종류가 아니다.
 *
 * 검사를 두 겹으로 나눈 이유가 여기 있다. Test B만 두면 "검사 대상 목록이
 * 비어서 통과"하는 상태를 구분할 수 없는데, 그게 정확히 위 결함의 정체다.
 * Test A가 목록의 정합성을 먼저 보증해야 Test B의 통과가 의미를 갖는다.
 */

/**
 * 런타임에 실제로 등록되는 도구 이름.
 *
 * 이 목록은 Test A가 실제 조립 결과와 대조하므로 손으로 흘려 쓸 수 없다.
 * 도구를 추가·제거하면 Test A가 먼저 red가 되고, 그 다음 Test B가 정책들을
 * 새 목록 기준으로 다시 판정한다.
 */
/**
 * 정규 조립의 도구 이름 — 조립 옵션과 `KNOWN_TOOL_NAMES` 는 `test/helpers/canonical-tool-registry.ts` 에 있다
 * (설명문 형식 검사 `tooling/tool-descriptions-shape.test.ts` 와 같은 조립을 본다).
 */
async function canonicalToolNames(): Promise<string[]> {
  const tools = await createCanonicalToolRegistry().listTools();
  return tools.map((tool) => tool.name);
}

describe("도구 목록 정합성 (Test A)", () => {
  it("정규 조립이 만드는 도구 집합이 KNOWN_TOOL_NAMES와 정확히 일치한다", async () => {
    const assembled = [...(await canonicalToolNames())].sort();
    expect(assembled).toEqual([...KNOWN_TOOL_NAMES].sort());
  });
});

/**
 * 두 목록의 완전성 (Test F, 2026-09-20).
 *
 * `declarePathsFor`는 이제 어느 목록에도 없는 이름을 `[]`(거부)로 떨어뜨린다. 그 덕에
 * 새 도구가 경로 경계를 조용히 지나가지는 못하지만, **면제 목록에 넣는 것을 잊으면 그
 * 도구가 통째로 거부된다.** 그 실수를 사람 눈이 아니라 여기서 잡는다.
 *
 * `canonicalToolNames()`를 재사용하는 것이 요점이다 — 목록을 손으로 또 적으면 둘이 갈리고,
 * 갈린 쪽이 이 검사를 통과시킨다.
 */
describe("경로 선언 목록의 완전성 (Test F)", () => {
  it("조립되는 모든 도구가 두 목록 중 **정확히 하나**에 있다", async () => {
    const assembled = await canonicalToolNames();
    const missing = assembled.filter(
      (n) => !PATH_DECLARING_TOOL_NAMES.includes(n as never) && !isPathExemptToolName(n),
    );
    const both = assembled.filter(
      (n) => PATH_DECLARING_TOOL_NAMES.includes(n as never) && isPathExemptToolName(n),
    );
    expect({ missing, both }).toEqual({ missing: [], both: [] });
  });

  it("Test F-메타: 등록되지 않은 이름이 섞이면 위 검사가 실제로 실패한다", () => {
    const withFake = ["bash", "totally_new_tool"];
    const missing = withFake.filter(
      (n) => !PATH_DECLARING_TOOL_NAMES.includes(n as never) && !isPathExemptToolName(n),
    );
    // 검사가 장식이 아님을 보인다 — 빠진 이름이 실제로 걸린다.
    expect(missing).toEqual(["totally_new_tool"]);
  });
});

describe("정책 도달성 (Test B)", () => {
  /**
   * 판정 단위는 규칙 하나가 아니라 **정책 하나**다 — "이 정책이 지금 막을 수 있는
   * 도구가 하나라도 있는가".
   *
   * 규칙 단위로 검사하지 않는 이유는 선행 등록(아직 없는 도구를 미리 막아두는 것)을
   * 허용하기 위해서였다. **2026-08-09에 그 선행 등록을 전부 정리했다** —
   * `fs_write`·`fs_edit`·`fs_delete`·`fs_move`는 존재한 적 없는 이름이었고, 실제
   * 쓰기 도구(`write_file`·`edit_file`)가 생겼을 때 클램프가 발화하지 않을 뻔했다.
   * 아래 Test D가 그 상태로 되돌아가는 것을 막는다.
   */
  /**
   * 2026-11-25(T-1506): 프로파일 축이 없어졌다. 프로파일마다 돌던 이 검사는 그 목록이 남은 자리 — 제3자 축의
   * `THIRD_PARTY_CHANGE_DENY_RULES` — 를 계속 본다. 축 전체의 도달성은 아래 Test E 가 본다.
   */
  it("제3자 축의 변경 도구 목록은 실존 도구를 최소 하나 막을 수 있다", () => {
    const patterns = THIRD_PARTY_CHANGE_DENY_RULES.flatMap((rule) => rule.tools);
    expect(patterns.length).toBeGreaterThan(0);
    const reachable = patterns.some((pattern) => KNOWN_TOOL_NAMES.some((tool) => minimatch(tool, pattern)));
    expect(reachable).toBe(true);
  });
});

/**
 * 경로 선언 도달성 (Test C).
 *
 * Test A가 "도구 목록이 맞는가"를 보는 것과 다른 실패 모드를 본다: 파일 도구가
 * 조립됐는데 `PATH_DECLARERS`에 없으면, `declarePathsFor`가 `undefined`를
 * 반환해 **경로 정책이 그 도구를 아예 검사하지 않는다.** 목록은 정합한데
 * 게이트만 조용히 비는 상태 — `filesystem-sandbox.md` §3이 MCP에 대해 지적한
 * 것과 같은 구조다.
 *
 * 선언 맵은 `checkedDeclarers`가 모듈 로드 때 `PATH_DECLARING_TOOL_NAMES`(카탈로그의 `declaresPaths`에서
 * 파생)와 대조한다. 이 테스트는 실제로 조립된 도구 중 `declarePathsFor`가 알아보는 것이 그 목록과
 * 같은지 본다.
 */
describe("경로 선언 도달성 (Test C)", () => {
  it("경로를 인자로 받는 도구는 전부 선언 맵에 등록돼 있다", async () => {
    const assembled = await canonicalToolNames();
    const declared = assembled.filter(
      // `received_file` 은 꺼낼 때만 경로를 가진다 — 입력 없는 호출은 목록이다(T-2409).
      (name) => declarePathsFor(name, name === "received_file" ? { id: "x", copy_to: "a" } : {}, { workingDir: WD }) !== undefined,
    );
    expect([...declared].sort()).toEqual([...PATH_DECLARING_TOOL_NAMES].sort());
  });

  it("파일 도구가 아닌 도구는 경로 선언 대상이 아니다", () => {
    expect(declarePathsFor("bash", { command: "ls" }, { workingDir: WD })).toBeUndefined();
    expect(declarePathsFor("web_search", { query: "x" }, { workingDir: WD })).toBeUndefined();
  });

  it("입력이 스키마를 만족하지 않으면 빈 배열을 반환한다 (정책이 fail-closed로 거부)", () => {
    expect(declarePathsFor("read_file", {}, { workingDir: WD })).toEqual([]);
    expect(declarePathsFor("grep", { path: "." }, { workingDir: WD })).toEqual([]);
  });
});

/**
 * 선행 등록 금지 (Test D).
 *
 * Test B는 "정책이 무언가는 막을 수 있는가"만 본다 — 목록에 실존하지 않는 이름이
 * 섞여 있어도 통과한다. 그래서 이 목록(당시 이름 `READONLY_DENY_RULES`, T-1506 에서
 * `THIRD_PARTY_CHANGE_DENY_RULES`)이 6주간 죽은 이름 4개를 담고 있었고, 그 사실이
 * 실제 쓰기 도구를 만들 때가 되어서야 드러났다.
 *
 * `contracts/security/tool-policy.ts`의 지침("실존 도구명 기준으로 패턴을 쓸 것")을
 * 테스트로 강제한다.
 */
describe("선행 등록 금지 (Test D)", () => {
  it("THIRD_PARTY_CHANGE_DENY_RULES의 모든 이름이 실존 도구다", () => {
    const declared = THIRD_PARTY_CHANGE_DENY_RULES.flatMap((rule) => rule.tools);
    const phantom = declared.filter(
      (pattern) => !KNOWN_TOOL_NAMES.some((tool) => minimatch(tool, pattern)),
    );
    expect(phantom).toEqual([]);
  });

  it("쓰기 능력을 가진 도구가 빠짐없이 등록돼 있다", () => {
    const declared = THIRD_PARTY_CHANGE_DENY_RULES.flatMap((rule) => rule.tools);
    for (const tool of ["bash", "write_file", "edit_file", "delete_file"]) {
      expect(declared.some((pattern) => minimatch(tool, pattern))).toBe(true);
    }
  });
});

/**
 * 신뢰 축 도달성 (Test E).
 *
 * `TRUST_CLAMP_RULES`는 `Record<InputTrust, …>`라 값을 추가하면 **등록 누락이 컴파일
 * 오류**가 된다. 여기서는 그 다음 단계를 본다 — 등록은 됐는데 그 목록이 실존하지 않는
 * 이름뿐이라 아무것도 막지 못하는 경우(없어진 프로파일 표가 6주간 그랬다).
 *
 * `Object.entries` 전수 순회이므로 축에 값이 늘면 자동으로 검사 대상이 된다.
 * **테스트에 목록을 복제하지 말 것.**
 */
describe("신뢰 축 도달성 (Test E)", () => {
  it("규칙을 선언한 신뢰 축은 실존 도구를 최소 하나 막을 수 있다", () => {
    const dead: string[] = [];

    for (const [trust, rules] of Object.entries(TRUST_CLAMP_RULES)) {
      const patterns = rules.flatMap((rule) => rule.tools);
      // 빈 규칙은 "죽은 게이트"가 아니라 "게이트 없음"이다 (live-owner) — 면제.
      if (patterns.length === 0) continue;

      const reachable = patterns.some((pattern) =>
        KNOWN_TOOL_NAMES.some((tool) => minimatch(tool, pattern)),
      );
      if (!reachable) dead.push(`trust:${trust} → [${patterns.join(", ")}]`);
    }

    expect(dead).toEqual([]);
  });

  it("모든 신뢰 축 규칙의 이름이 실존 도구다 (선행 등록 금지)", () => {
    const phantom: string[] = [];
    for (const [trust, rules] of Object.entries(TRUST_CLAMP_RULES)) {
      for (const pattern of rules.flatMap((rule) => rule.tools)) {
        if (!KNOWN_TOOL_NAMES.some((tool) => minimatch(tool, pattern))) {
          phantom.push(`${trust}:${pattern}`);
        }
      }
    }
    expect(phantom).toEqual([]);
  });

  /**
   * 두 목록이 **같은 능력 집합**을 덮는지 본다.
   *
   * `DEFERRED_OWNER_DENY_RULES`를 별개 상수로 둔 이유는 크론 전용 예외를 조건문이
   * 아니라 목록 차이로 표현하기 위해서다. 그 대가로 "쓰기 도구를 추가하며 한쪽만
   * 갱신하는" 드리프트가 가능해지므로, 의도한 차이만 남기고 나머지는 여기서 고정한다.
   *
   * 2026-10-17(PM-25): 예약 실행 목록에는 경로로 판정되지 않는 지속 상태를 바꾸는 도구만 남는다 —
   * 파일 도구와 bash 는 경로 계층(쓰기 루트·carve-out·봉인)이 예약 실행의 쓰기 범위를 정한다.
   */
  it("두 룰셋의 차이는 의도된 항목뿐이다 (드리프트와 설계 결정을 구분한다)", () => {
    /**
     * (`skill_run` 은 T-1179 에서 도구째 없어져 이 차이에서 빠졌다.)
     * 파일 도구·bash 는 크론에서 도구 단위로 막지 않는다(PM-02) — 어디에 쓰는지는 경로 계층이,
     * 셸의 외부 네트워크는 커널이 막는다(PM-25).
     * 브라우저 도구는 예약 실행에 보인다(T-1472 D1) — 어느 사이트를 여는지는 사이트 판정이 정한다(PM-30).
     * `send_file` 은 예약 실행에 보인다(T-1863 D4) — 파일은 결과와 함께 소유자 대화로 가고, 개인 기억은 도구가 막는다.
     */
    const INTENDED_DIFF = [
      "bash",
      "browser_click",
      "browser_close",
      "browser_open",
      "browser_read",
      "browser_responses",
      "browser_screenshot",
      "browser_scroll",
      "browser_type",
      "delete_file",
      "edit_file",
      "move_file",
      "send_file",
      "write_file",
    ];

    const names = (rules: readonly { tools: readonly string[] }[]) =>
      new Set(rules.flatMap((rule) => rule.tools));
    // 2026-10-19(run trust-tool-exposure): 클램프가 실제로 쓰는 축(`TRUST_CLAMP_RULES`)을 비교한다 — 상수 둘을
    // 비교하면 양쪽에 다 있는 예약 도구(`SCHEDULING_DENY_RULES`)가 "크론에만 있는 금지"로 잘못 잡힌다.
    const thirdParty = names(TRUST_CLAMP_RULES["third-party"]);
    const deferred = names(TRUST_CLAMP_RULES["deferred-owner"]);

    const onlyThirdParty = [...thirdParty].filter((t) => !deferred.has(t)).sort();
    const onlyDeferred = [...deferred].filter((t) => !thirdParty.has(t)).sort();

    expect(onlyThirdParty).toEqual(INTENDED_DIFF);
    // 크론에만 있는 금지는 없어야 한다 — 있다면 제3자가 더 넓은 권한을 갖는다는 뜻이다.
    expect(onlyDeferred).toEqual([]);
  });

  it("ST-12 skill_status 는 상태만 읽으므로 어느 신뢰 축에서도 막지 않는다", () => {
    for (const rules of Object.values(TRUST_CLAMP_RULES)) {
      expect(rules.flatMap((rule) => rule.tools)).not.toContain("skill_status");
    }
  });
});

/**
 * PA-4 — 명세 PM-07의 일반 성질: **승인 요청이 발생한 모든 조합에서, 승인하면 호출이 실제로 실행된다.**
 *
 * 정책 엔진·resolver·`executeToolCall`은 실물이고 도구 본체와 승인 표면만 spy다. 순회 축은 원천에서 가져온다 —
 * 신뢰 축은 `TRUST_CLAMP_RULES`, 도구는 `PATH_DECLARING_TOOL_NAMES`(+ 경로 면제 `bash`) — 목록을 여기 복제하지 않는다.
 * 조립은 운영 조립 하나다 — `executeToolCall`에는 게이트를 주입하지 않고, bash 게이트는 도구 내부에서
 * 정책 **뒤에** 돈다(`persistent-registry.ts`의 순서를 도구 본체 fake로 재현). (예전에는 `executeToolCall`에 게이트를
 * 주입하는 "조립 A"도 돌았으나 운영에서 주입 0곳이라 그 분기와 함께 삭제됐다.)
 */
describe("승인 → 실행 성질 (Test G, PA-4)", () => {
  let tmp: string;
  let DATA: string;
  let PROJECT: string;
  let OUT: string;
  beforeEach(() => {
    tmp = makeTempDir("sponge-pa4-");
    DATA = path.join(tmp, "home", "u", ".sponge");
    PROJECT = path.join(DATA, "projects", "daily");
    OUT = path.join(tmp, "outside");
    fs.mkdirSync(PROJECT, { recursive: true });
    fs.mkdirSync(OUT, { recursive: true });
  });
  afterEach(() => cleanupDir(tmp));

  const trustOf = (trust: InputTrust): SessionTrust => ({
    reach: trust === "third-party" ? "third-party" : "owner-only",
    trust,
  });
  const source = (): SandboxProjectSource => ({
    projectDir: (name) => path.join(DATA, "projects", name),
    loadManifest: (name) => ({
      ok: true,
      value: {
        name,
        createdAt: "2026-01-01",
        templateVersion: 1,
        agent: {} as ProjectManifest["agent"],
      },
    }),
  });
  const engine = () =>
    assembleToolPolicy({
      rules: [],
      userHome: "/home/test", heldNames: () => [],
      logger: new InMemoryStructuredLogger(),
    });

  // `ownShared`·`otherShared`는 공용 구역(PM-18·PM-19)의 두 자리다 — 아래 `classes`(전수 순회)에는 넣지 않고
  // 공용 구역 케이스가 직접 고른다.
  // `homeFolder`는 집 안 폴더 속 파일이다 — 집 바로 아래 새 파일(`home`)은 신뢰와 무관하게 WM-03 이 막는다.
  // `skillNew`는 집 안 `skills/` 아래 새 폴더의 SKILL.md 다 — 초안 관문 없이 직접 쓰는 길(T-1179 §2).
  type PathClass = "home" | "homeFolder" | "outside" | "sealed" | "ownShared" | "otherShared" | "skillNew";
  const target = (cls: PathClass): string => {
    switch (cls) {
      case "home":
        return path.join(PROJECT, "a.txt");
      case "homeFolder":
        return path.join(PROJECT, "notes", "a.txt");
      case "skillNew":
        return path.join(PROJECT, "skills", "fresh", "SKILL.md");
      case "outside":
        return path.join(OUT, "x.txt");
      case "sealed":
        return path.join(DATA, "sponge.config.json");
      // 실경로 철자로 준다 — 셸 관문은 명령에 적힌 글자 그대로를 해석기의 (realpath) 경계와 견준다.
      case "ownShared":
        return path.join(fs.realpathSync.native(DATA), "shared", "daily", "out", "x.txt");
      case "otherShared":
        return path.join(fs.realpathSync.native(DATA), "shared", "news", "x.txt");
    }
  };

  /** 도구별 샘플 입력 — 만들 수 없는 도구(스킬 쓰기: 세션 스킬 루트가 필요)는 `undefined`. */
  const sampleInput = (tool: string, p: string): unknown => {
    switch (tool) {
      case "read_file":
      case "delete_file":
        return { path: p };
      case "move_file":
        return { from: p, to: path.join(path.dirname(p), "moved", "b.txt") };
      case "received_file":
        return { id: "x", copy_to: p };
      case "glob":
        return { pattern: "*", path: p };
      case "grep":
        return { pattern: "x", path: p };
      case "write_file":
        return { path: p, content: "x" };
      case "edit_file":
        return { path: p, old_string: "a", new_string: "b" };
      case "bash":
        return { command: `cat ${p}` };
      case "bash:write":
        return { command: `echo x > ${p}` };
      default:
        return undefined;
    }
  };

  const tools = [...PATH_DECLARING_TOOL_NAMES, "bash"] as const;
  const trusts = Object.keys(TRUST_CLAMP_RULES) as InputTrust[];
  const classes: PathClass[] = ["home", "outside", "sealed"];

  type Outcome = { asked: boolean; executed: boolean };

  async function runCombo(trust: InputTrust, tool: string, cls: PathClass): Promise<Outcome> {
    const toolInput = sampleInput(tool, target(cls));
    const b = resolvePathBoundary({
      config: DEFAULT_SANDBOX_CONFIG,
      homeDir: path.join(tmp, "home", "u"),
      spongeDataDir: DATA,
      trust,
      gatewayPort: null,
      mcpPort: null,
      guideDir: null,
      bundledSkillsDir: null,
      bypassOn: false,
      sessionKey: "project:daily:cli",
      projects: source(),
    });
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
    const gate = new BashPermissionGate({ homeDir: path.join(tmp, "home", "u") });
    let executed = false;
    const attemptInput: AttemptInput = {
      runId: "run-1",
      sessionId: "s",
      attempt: 1,
      provider: "anthropic",
      model: "m",
      history: [], turn: "",
      sessionKey: normalizeStoreSessionKey("project:daily:cli"),
      abortSignal: new AbortController().signal,
      workingDir: PROJECT,
      sessionTrust: trustOf(trust),
      isOwner: trust === "live-owner",
      sandbox: b.spec,
      pathGrants: b.grants,
      requestPathApproval: approval,
    };
    const registry: ToolRegistry = {
      listTools: listKnownTools,
      executeTool: async (name, toolIn) => {
        if (name === "bash") {
          const verdict = await gate.checkTool(defineTool(name, "", Type.Unknown(), TEST_TOOL_SECURITY), toolIn as BashGateInput, {
            channelId: attemptInput.sessionKey,
            channelType: "cli",
            sessionKey: attemptInput.sessionKey,
            isOwner: trust === "live-owner",
            workspaceRoot: PROJECT,
            sandbox: b.spec,
            pathGrants: b.grants,
            requestPathApproval: approval,
          });
          if (verdict.verdict === "deny") return `[DENIED by permission mode: ${verdict.reason}]`;
        }
        executed = true;
        return "ok";
      },
    };
    await executeToolCall(
      // `bash:write`는 쓰기 명령을 담은 bash 호출이다 — 도구 이름은 bash.
      { id: "t", name: tool === "bash:write" ? "bash" : tool, input: toolInput },
      attemptInput,
      new AbortController().signal,
      {
        model: "m",
        toolPolicy: engine(),
        toolRegistry: registry,
      },
    );
    // "물었다" = 경로 승인 함수가 불렸다 — bash 도 파일 도구와 같은 승인 함수를 쓴다(PM-05).
    const asked = approval.mock.calls.length > 0;
    return { asked, executed };
  }

  it("PM-07 PA-4 승인 요청이 발생한 모든 조합에서 승인하면 호출이 실행된다 (신뢰 축 전수 × 도구 × 경로 등급)", async () => {
    const skipped = tools.filter((t) => sampleInput(t, "/x") === undefined);
    // 샘플 입력을 못 만드는 도구가 조용히 검사에서 빠지면 성질이 공허해진다 — 목록을 고정하고, 새 도구가 생기면 여기서 멈춘다.
    expect(skipped).toEqual(["skill_create", "skill_update"]);
    const covered = tools.filter((t) => !skipped.includes(t));

    const lying: string[] = [];
    let asks = 0;
    let combos = 0;
    for (const trust of trusts) {
      for (const tool of covered) {
        for (const cls of classes) {
          combos++;
          const { asked, executed } = await runCombo(trust, tool, cls);
          if (asked) asks++;
          if (asked && !executed) lying.push(`${trust}/${tool}/${cls}`);
        }
      }
    }
    expect(lying).toEqual([]);
    // 공허한 통과 방지 — 조합이 실제로 돌았고, 승인이 발생한 조합이 존재한다(live-owner × 읽기 × 밖 등).
    expect(combos).toBe(trusts.length * covered.length * classes.length);
    expect(asks).toBeGreaterThan(0);
  });

  it("PM-17 PA-4 제3자 세션은 어느 도구·경로 등급에서도 승인을 묻지 않는다", async () => {
    const asked: string[] = [];
    for (const tool of tools.filter((t) => sampleInput(t, "/x") !== undefined)) {
      for (const cls of classes) {
        if ((await runCombo("third-party", tool, cls)).asked) asked.push(`${tool}/${cls}`);
      }
    }
    expect(asked).toEqual([]);
  });

  it("PM-16 PA-4 제3자 세션의 쓰기·삭제·bash는 집 안이어도 실행되지 않는다 · 집 안 읽기는 실행된다", async () => {
    for (const tool of ["write_file", "edit_file", "delete_file", "bash"]) {
      expect((await runCombo("third-party", tool, "home")).executed, tool).toBe(false);
    }
    for (const tool of ["read_file", "glob", "grep"]) {
      expect((await runCombo("third-party", tool, "home")).executed, tool).toBe(true);
    }
  });

  it("PM-18 PM-19 C-17 소유자 세션 — 자기 공유 폴더 쓰기와 공용 구역 읽기는 묻지 않고 실행된다 (파일 도구·셸)", async () => {
    for (const tool of ["write_file", "edit_file", "delete_file", "bash:write"]) {
      expect(await runCombo("live-owner", tool, "ownShared"), tool).toEqual({ asked: false, executed: true });
    }
    for (const tool of ["read_file", "glob", "grep", "bash"]) {
      expect(await runCombo("live-owner", tool, "otherShared"), tool).toEqual({ asked: false, executed: true });
    }
  });

  it("PM-19 C-17 소유자 세션 — 다른 프로젝트의 공유 폴더 쓰기는 묻지 않고 실행되지 않는다 (파일 도구·셸)", async () => {
    for (const tool of ["write_file", "edit_file", "delete_file", "bash:write"]) {
      expect(await runCombo("live-owner", tool, "otherShared"), tool).toEqual({ asked: false, executed: false });
    }
  });

  it("PM-19 PM-16 C-41 제3자 입력 세션 — 자기 공유 폴더 쓰기는 어느 도구로도 실행되지 않고, 공용 구역 읽기도 실행되지 않는다 (R-7)", async () => {
    for (const tool of ["write_file", "edit_file", "delete_file", "bash", "bash:write"]) {
      expect(await runCombo("third-party", tool, "ownShared"), tool).toEqual({ asked: false, executed: false });
    }
    for (const tool of ["read_file", "glob", "grep"]) {
      expect(await runCombo("third-party", tool, "otherShared"), tool).toEqual({ asked: false, executed: false });
      expect(await runCombo("third-party", tool, "ownShared"), tool).toEqual({ asked: false, executed: false });
    }
  });

  it("PM-19 PM-02 C-42 예약 실행 — 자기 공유 폴더·집 안 쓰기는 파일 도구와 bash 로 실행된다", async () => {
    for (const tool of ["write_file", "edit_file", "delete_file", "bash", "bash:write"]) {
      expect(await runCombo("deferred-owner", tool, "ownShared"), tool).toEqual({ asked: false, executed: true });
    }
    // 도구가 아니라 경로가 정한다 — 집 안 폴더도 묻지 않고 실행된다.
    for (const tool of ["write_file", "edit_file", "delete_file", "bash", "bash:write"]) {
      expect(await runCombo("deferred-owner", tool, "homeFolder"), tool).toEqual({ asked: false, executed: true });
    }
  });

  it("PM-18 C-15 예약 실행 — 공용 구역 읽기는 묻지 않고 실행된다", async () => {
    for (const tool of ["read_file", "glob", "grep"]) {
      expect(await runCombo("deferred-owner", tool, "otherShared"), tool).toEqual({ asked: false, executed: true });
    }
  });

  // T-1179 — `skill_run` 제거 뒤에도 `skills/` 에 직접 쓰는 길의 판정은 그대로다. 소유자 대화의 쓰기는
  // 막지 않고(PM-02) 로더가 승인 기록 없는 폴더를 빼며, 예약 실행·제3자는 쓰기 자체가 실행되지 않는다.
  it("SC-80 PM-25 skill_run 제거 뒤에도 예약 실행의 skills/ 쓰기는 파일 도구·bash 모두 거부", async () => {
    for (const tool of ["write_file", "edit_file", "bash:write"]) {
      expect((await runCombo("deferred-owner", tool, "skillNew")).executed, tool).toBe(false);
    }
  });

  it("SC-82 PM-16 제3자 세션은 skills/<새이름>/SKILL.md 를 파일 도구·bash 로 만들지 못한다", async () => {
    for (const tool of ["write_file", "edit_file", "bash", "bash:write"]) {
      expect(await runCombo("third-party", tool, "skillNew"), tool).toEqual({ asked: false, executed: false });
    }
  });

  it("SC-83 PM-02 소유자 대화가 skills/<새이름>/SKILL.md 를 쓰면 승인 요청 없이 성공하고, 로드에서만 빠진다", async () => {
    // 로드에서 빠지는 쪽은 로더 테스트(SC-21)가 본다 — 여기서는 쓰기가 막히지 않는다는 것만.
    for (const tool of ["write_file", "edit_file", "bash:write"]) {
      expect(await runCombo("live-owner", tool, "skillNew"), tool).toEqual({ asked: false, executed: true });
    }
  });

  it("SC-81 PM-25 예약 실행 셸의 네트워크 판정이 승인된 명령 여부에 의존하지 않는다", () => {
    // 판정 입력은 신뢰와 셸 백엔드 둘뿐이다 — 승인된 명령 플래그 같은 셋째 입력이 없다.
    expect(shellHasNetwork.length).toBe(2);
    expect(shellHasNetwork("deferred-owner", "macos-seatbelt")).toBe(true);
    const b = resolvePathBoundary({
      config: DEFAULT_SANDBOX_CONFIG,
      homeDir: path.join(tmp, "home", "u"),
      spongeDataDir: DATA,
      trust: "deferred-owner",
      shellBackend: "macos-seatbelt",
      gatewayPort: null,
      mcpPort: null,
      guideDir: null,
      bundledSkillsDir: null,
      bypassOn: false,
      sessionKey: "project:daily:cli",
      projects: source(),
    });
    expect(b.spec.denyOutboundNetwork).toBe(false);
  });

  it("PM-06 PA-4 봉인 구역은 어떤 신뢰 축에서도 승인을 묻지 않고 실행되지 않는다 (파일 도구)", async () => {
    for (const trust of trusts) {
      for (const tool of ["read_file", "write_file", "edit_file", "delete_file"]) {
        const outcome = await runCombo(trust, tool, "sealed");
        expect(outcome, `${trust}/${tool}`).toEqual({ asked: false, executed: false });
      }
    }
  });
});
