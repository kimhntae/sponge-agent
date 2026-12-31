/**
 * 개인층을 쓰는 **코드 경로**의 왕복 테스트 (G5 안전망).
 *
 * 증류·일일 로그는 `ProjectStore`를 직접 부르며 도구 정책·경로 경계를 **지나지 않는다**
 * (`security` 서브시스템 — 의도된 설계). 그래서 개인층 쓰기
 * 경계를 좁혀도 영향을 받지 않아야 하는데, 그 사실을 고정하는 테스트가 없었다
 * (`01_arch_review.md` INFO-02: "검증 없는 믿음이며, 개인층 쓰기가 막히면 증류가 조용히
 * 죽는 것이 최악의 시나리오다").
 *
 * 각 케이스는 두 가지를 함께 단언한다:
 *   ① 코드 경로가 개인층에 **실제로 썼다**
 *   ② 같은 대상을 **도구로** 건드렸다면 정책이 **거부했을** 것이다
 *
 * ②가 있어야 ①이 의미를 갖는다 — "막히지 않는 상태에서 통과했다"는 아무것도 증명하지
 * 못하기 때문이다. 경계가 좁아진 뒤에도 ②는 그대로 deny이고 ①은 그대로 성공해야 한다.
 */
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { ManagedNamesPolicy } from "../../../src/app/security/policies/managed-names-policy.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DistillationService } from "../../../src/app/projects/distillation-service.js";
import { ALL_CHANNEL_DESCRIPTORS } from "../../../src/adapters/channels/descriptors.js";
import { createDailyLogRecorder } from "../../../src/app/projects/daily-log-recorder.js";
import {
  GlobToolPolicy,
  TrustClampPolicy,
} from "../../../src/app/security/tool-capability-tables.js";
import { ElevatedExecPolicy } from "../../../src/app/security/policies/elevated-exec-policy.js";
import { PersonalReadPolicy, PersonalWritePolicy } from "../../../src/app/security/policies/personal-layer-policies.js";
import { PathBoundaryPolicy } from "../../../src/app/security/policies/path-boundary-policy.js";
import { DeleteGuardPolicy } from "../../../src/app/security/policies/delete-guard-policy.js";
import { LayeredToolPolicyEngine } from "../../../src/app/security/tool-policy-engine.js";
import { InjectionWritePolicy } from "../../../src/app/security/injection-write-policy.js";
import { resolvePathBoundary } from "../../../src/app/security/sandbox-resolver.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../../src/contracts/config/sandbox-config.js";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";
import type { AttemptExecutor, AttemptOutput } from "../../../src/contracts/execution.js";
import type { PolicyContext } from "../../../src/contracts/security/tool-policy.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { ProjectStore } from "../../../src/platform/projects/store.js";
import { PersonalLayerWriter } from "../../../src/platform/projects/personal-layer-writer.js";
import { realPrompts } from "../../helpers/prompt-templates.js";

const NOW = new Date(2026, 8, 18, 4, 0); // 2026-09-18 04:00
const CRON_SESSION_KEY = "project:stocks:cron:daily-brief";
const DEFERRED_OWNER: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };

let tmpRoot: string;
let homeDir: string;
let dataDir: string;
let store: ProjectStore;
let writer: PersonalLayerWriter;
let projectDir: string;

function makeEngine(): LayeredToolPolicyEngine {
  return new LayeredToolPolicyEngine({
    globalLayer: new GlobToolPolicy([]),
    elevatedExecPolicy: new ElevatedExecPolicy(),
    personalReadPolicy: new PersonalReadPolicy(),
    trustClampPolicy: new TrustClampPolicy(),
    injectionWritePolicy: new InjectionWritePolicy(),
    pathBoundaryPolicy: new PathBoundaryPolicy(),
    deleteGuardPolicy: new DeleteGuardPolicy(undefined, "/home/test"),
    managedNamesPolicy: new ManagedNamesPolicy(() => []),
    personalWritePolicy: new PersonalWritePolicy(),
  });
}

/** "같은 대상을 도구로 건드렸다면" 판정. 예약 실행 좌표로 본다. */
function toolVerdictFor(target: string): "allow" | "deny" {
  const context: PolicyContext = {
    toolName: "write_file",
    channelId: CRON_SESSION_KEY,
    channelType: "cli",
    isOwner: false,
    sessionTrust: DEFERRED_OWNER,
    sandbox: resolvePathBoundary({
      sessionKey: CRON_SESSION_KEY,
      config: DEFAULT_SANDBOX_CONFIG,
      projects: store,
      homeDir,
      spongeDataDir: dataDir,
      trust: DEFERRED_OWNER.trust,
      gatewayPort: null,
      mcpPort: null,
      guideDir: null,
      bundledSkillsDir: null,
      bypassOn: false,
    }).spec,
    paths: [{ path: target, mode: "write", content: "증류가 남길 법한 한 줄" }],
  };
  return makeEngine().check(context);
}

function makeExecutor(text: string): AttemptExecutor {
  return vi.fn(async (): Promise<AttemptOutput> => ({ assistantText: text }));
}

beforeEach(() => {
  tmpRoot = realpathSync.native(mkdtempSync(path.join(tmpdir(), "sponge-personal-roundtrip-")));
  homeDir = path.join(tmpRoot, "home", "u");
  dataDir = path.join(homeDir, ".sponge");
  store = new ProjectStore({ dataDir });
  writer = new PersonalLayerWriter(store);
  store.createProject({ name: "stocks", tone: "concise and natural." });
  projectDir = store.projectDir("stocks");
  writer.appendDailyLog("stocks", new Date(2026, 8, 16), "- 10:00 [note] 배당주 선호");
  writer.appendDailyLog("stocks", new Date(2026, 8, 17), "- 11:00 [note] 단타 비선호");
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("증류 — memory.md 기록은 도구 경계 밖이다", () => {
  it("예약 실행이 돌리는 증류가 개인 기억에 실제로 쓴다", async () => {
    const service = new DistillationService({
      template: realPrompts().distill,
      outputLanguage: () => "Korean",
      store,
      writer,
      provider: "anthropic",
      model: "claude-sonnet-5",
      logger: new InMemoryStructuredLogger(),
      now: () => NOW,
    });

    // 증류는 문서 전체 재작성(4섹션) — 도구 경계를 지나지 않고 개인 기억에 실제로 쓰는지가 이 테스트의 관심사다.
    await service.distillProject("stocks", {
      executor: makeExecutor(
        "## Preferences\n- 사용자: 배당주 선호, 단타 비선호\n\n## Decisions\n\n## Lessons\n\n## Active interests\n",
      ),
    });

    const memory = readFileSync(path.join(projectDir, "memory.md"), "utf-8");
    expect(memory).toContain("배당주 선호");
  });

  it("같은 파일을 도구로 쓰려 했다면 거부됐을 것이다", () => {
    expect(toolVerdictFor(path.join(projectDir, "memory.md"))).toBe("deny");
  });
});

describe("일일 로그 — memory/ 기록은 도구 경계 밖이다", () => {
  it("훅이 개인 기억 디렉토리에 실제로 append 한다", async () => {
    const recorder = createDailyLogRecorder({
      store,
      writer,
      getSessionTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channels: ALL_CHANNEL_DESCRIPTORS,
      logger: new InMemoryStructuredLogger(),
      now: () => NOW,
    });

    await recorder({
      point: "after_run",
      payload: {
        sessionKey: "project:stocks:cli:main",
        message: "오늘 뭐 했지",
        status: "completed",
      },
    } as Parameters<typeof recorder>[0]);

    const logs = readdirSync(path.join(projectDir, "memory", "logs"));
    expect(logs.some((f) => f.startsWith("2026-09-18"))).toBe(true);
  });

  it("같은 디렉토리를 도구로 쓰려 했다면 거부됐을 것이다", () => {
    expect(toolVerdictFor(path.join(projectDir, "memory", "logs", "2026-09-18.md"))).toBe("deny");
  });
});
