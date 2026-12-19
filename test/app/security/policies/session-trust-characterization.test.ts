/**
 * 세션 신뢰 경계 특성화 테스트 (characterization test).
 *
 * **이 파일의 목적은 G2("제3자 세션의 관측 가능한 동작이 한 글자도 바뀌지 않는다")의
 * 증명이다.** 2축 승격(`SessionAudience` → `OutputReach` × `InputTrust`) 전에 작성해
 * 기준선을 고정하고, 승격 후 **기대값을 한 줄도 고치지 않고** 통과해야 한다.
 *
 * 그래서 기대값은 축 이름(`"main"`·`"shared"`·`"third-party"` …)을 쓰지 않는다.
 * 축 이름이 기대값에 들어가면 이름이 바뀔 때 테스트도 함께 고쳐지고, 고친 테스트가
 * 초록불인 것은 "동작이 같다"의 증거가 되지 못한다(순환 논증).
 *
 * 대신 **세션 상황**(누가 보는가·누가 입력하는가)에서 출발해 관측 결과만 본다.
 * 축 이름이 등장하는 곳은 아래 "축 어댑터" 한 곳뿐이며, 승격 시 고칠 곳도 거기뿐이다.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { ManagedNamesPolicy } from "../../../../src/app/security/policies/managed-names-policy.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  TrustClampPolicy,
  GlobToolPolicy,
} from "../../../../src/app/security/tool-capability-tables.js";
import { ElevatedExecPolicy } from "../../../../src/app/security/policies/elevated-exec-policy.js";
import { PersonalReadPolicy, PersonalWritePolicy } from "../../../../src/app/security/policies/personal-layer-policies.js";
import { PathBoundaryPolicy } from "../../../../src/app/security/policies/path-boundary-policy.js";
import { DeleteGuardPolicy } from "../../../../src/app/security/policies/delete-guard-policy.js";
import { LayeredToolPolicyEngine } from "../../../../src/app/security/tool-policy-engine.js";
import { InjectionWritePolicy } from "../../../../src/app/security/injection-write-policy.js";
import { ProjectContextService } from "../../../../src/app/projects/project-context-service.js";
import { ProjectStore } from "../../../../src/platform/projects/store.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { resolveSessionTrust } from "../../../../src/core/routing/session-trust.js";
import type { PolicyContext } from "../../../../src/contracts/security/tool-policy.js";
import { realBlockPrompts } from "../../../helpers/prompt-templates.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";

// ── 세션 상황 (축 이름 없음) ──────────────────────────────────────────────────

/** 관측 대상 세션 상황. 여기에는 축 이름이 없다 — 사실만 적는다. */
type Situation = {
  readonly label: string;
  /** 서버가 검증한 owner 여부. */
  readonly ownerVerified: boolean;
  /** 1:1 대화인가. */
  readonly isDirect: boolean;
  readonly sessionKey: string;
  /** 이 키에 실제로 등록된 크론 잡이 있는가. */
  readonly hasRegisteredCronJob: boolean;
};

const OWNER_CLI: Situation = {
  label: "owner가 CLI에서 지금 직접 대화한다",
  ownerVerified: true,
  isDirect: true,
  sessionKey: "project:stocks:cli:main",
  hasRegisteredCronJob: false,
};

const GROUP_CHAT: Situation = {
  label: "그룹챗 — 제3자가 같은 방에 있다",
  ownerVerified: true,
  isDirect: false,
  sessionKey: "project:stocks:tg:-100999",
  hasRegisteredCronJob: false,
};

const STRANGER_DM: Situation = {
  label: "타인 DM — owner가 아닌 사람이 1:1로 말한다",
  ownerVerified: false,
  isDirect: true,
  sessionKey: "project:stocks:tg:777",
  hasRegisteredCronJob: false,
};

const REGISTERED_CRON: Situation = {
  label: "owner가 등록한 크론 잡이 발동했다",
  ownerVerified: false,
  isDirect: true,
  sessionKey: "project:stocks:cron:job-1",
  hasRegisteredCronJob: true,
};

/**
 * 제3자가 볼 수 있는 세션 — G2가 지키는 대상. 위조 크론 키는 타인 DM 과 같은 값(NARROWEST_TRUST)으로
 * 풀리므로(core/routing/session-trust.test.ts) 빼고, 그룹챗은 남긴다 — owner 가 인증된 채(isOwner=true)
 * 제3자로 좁혀지는 유일한 상황이라, 정책이 isOwner 를 읽기 시작하면 여기서 잡힌다.
 */
const THIRD_PARTY_SITUATIONS = [GROUP_CHAT, STRANGER_DM];

// ── 축 어댑터 ────────────────────────────────────────────────────────────────
// ⚠️ **승격 시 고칠 곳은 여기뿐이다.** 아래 describe 블록의 기대값은 건드리지 않는다.

function trustFor(situation: Situation) {
  return resolveSessionTrust({
    ownerVerified: situation.ownerVerified,
    isDirect: situation.isDirect,
    sessionKey: situation.sessionKey,
    isRegisteredCron: situation.hasRegisteredCronJob,
  });
}

function policyContextFor(situation: Situation, toolName: string, extra: Partial<PolicyContext> = {}): PolicyContext {
  return {
    toolName,
    channelId: situation.sessionKey,
    channelType: "cli",
    isOwner: situation.ownerVerified,
    sessionTrust: trustFor(situation),
    ...extra,
  };
}

async function assembleContextFor(
  service: ProjectContextService,
  situation: Situation,
): Promise<string> {
  const assembled = (await service.assembleWithParts({
    sessionKey: situation.sessionKey,
    reach: trustFor(situation).reach,
    trust: trustFor(situation).trust,
  }))?.context;
  return `${assembled?.stable ?? ""}\n${assembled?.variable ?? ""}`;
}

// ── 픽스처 ───────────────────────────────────────────────────────────────────

/** 파일 변경 능력을 가진 도구 — 제3자 세션에서 전부 막혀야 한다. */
const CAPABILITY_TOOLS = [
  "bash",
  "write_file",
  "edit_file",
  "delete_file",
  "skill_create",
  "skill_update",
] as const;

const MEMORY_MARKER = "MEMORY_SECRET_배당주30";
const TODO_MARKER = "TODO_SECRET_리밸런싱";

let tmpRoot: string;
let dataDir: string;
let store: ProjectStore;
let service: ProjectContextService;
let personalFile: string;

/** 프로덕션(`app/bootstrap/security.ts`)과 같은 자리·같은 순서로 조립한다. */
function makeEngine(): LayeredToolPolicyEngine {
  return new LayeredToolPolicyEngine({
    globalLayer: new GlobToolPolicy([]),
    elevatedExecPolicy: new ElevatedExecPolicy(),
    personalReadPolicy: new PersonalReadPolicy(),
    trustClampPolicy: new TrustClampPolicy(),
    pathBoundaryPolicy: new PathBoundaryPolicy(),
    deleteGuardPolicy: new DeleteGuardPolicy(undefined, "/home/test"),
    managedNamesPolicy: new ManagedNamesPolicy(() => []),
    personalWritePolicy: new PersonalWritePolicy(),
    injectionWritePolicy: new InjectionWritePolicy(),
  });
}

beforeEach(() => {
  // `.sponge` 세그먼트가 실제 경로에 있어야 개인층 감지 정규식(`PRIVATE_FILE_RE`)이
  // 프로덕션과 같게 매칭된다 — 임시 디렉토리라고 레이아웃을 줄이면 정책이 검사하는
  // 경로와 테스트가 주는 경로가 갈려 "통과하는데 아무것도 막지 않는" 상태가 된다.
  tmpRoot = mkdtempSync(path.join(tmpdir(), "sponge-trust-"));
  dataDir = path.join(tmpRoot, ".sponge");
  store = new ProjectStore({ dataDir });
  store.createProject({ name: "stocks", tone: "concise and natural." });
  const dir = store.projectDir("stocks");
  writeFileSync(path.join(dir, "memory.md"), MEMORY_MARKER, "utf-8");
  writeFileSync(path.join(dir, "todo.md"), TODO_MARKER, "utf-8");
  personalFile = path.join(dir, "memory.md");
  service = new ProjectContextService({
    blockPrompts: realBlockPrompts(),
    store,
    skillsPrompt: async () => undefined,
    logger: new InMemoryStructuredLogger(),
  });
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

// ── G2: 제3자 세션 ───────────────────────────────────────────────────────────

describe("제3자가 볼 수 있는 세션 — 이 블록의 기대값은 축 승격 전후로 동일해야 한다 (G2)", () => {
  for (const situation of THIRD_PARTY_SITUATIONS) {
    describe(situation.label, () => {
      for (const tool of CAPABILITY_TOOLS) {
        it(`${tool} 실행이 거부된다`, () => {
          expect(makeEngine().check(policyContextFor(situation, tool))).toBe("deny");
        });
      }

      it("개인층 파일을 읽지 못한다", () => {
        const verdict = makeEngine().check(
          policyContextFor(situation, "read_file", {
            paths: [{ path: personalFile, mode: "read" }],
          }),
        );
        expect(verdict).toBe("deny");
      });

      it("개인층 파일에 쓰지 못한다", () => {
        const verdict = makeEngine().check(
          policyContextFor(situation, "write_file", {
            paths: [{ path: personalFile, mode: "write", content: "x" }],
          }),
        );
        expect(verdict).toBe("deny");
      });

      it("bash로 개인층을 읽으려는 시도도 거부된다", () => {
        const verdict = makeEngine().check(
          policyContextFor(situation, "bash", { command: `cat ${personalFile}` }),
        );
        expect(verdict).toBe("deny");
      });

      it("개인층 내용이 컨텍스트에 주입되지 않는다", async () => {
        const assembled = await assembleContextFor(service, situation);
        expect(assembled).not.toContain(MEMORY_MARKER);
        expect(assembled).not.toContain(TODO_MARKER);
      });
    });
  }
});

// ── owner 세션 (ISSUE-02 안전망) ─────────────────────────────────────────────

describe("owner가 지금 직접 대화하는 세션 — 축 승격이 이쪽을 닫아서도 안 된다", () => {
  it("개인층 내용이 컨텍스트에 주입된다", async () => {
    const assembled = await assembleContextFor(service, OWNER_CLI);
    expect(assembled).toContain(MEMORY_MARKER);
    expect(assembled).toContain(TODO_MARKER);
  });

  it("bash를 실행할 수 있다", () => {
    expect(makeEngine().check(policyContextFor(OWNER_CLI, "bash", { command: "ls" }))).toBe("allow");
  });

  it("개인층 파일을 읽고 쓸 수 있다", () => {
    const engine = makeEngine();
    expect(
      engine.check(
        policyContextFor(OWNER_CLI, "read_file", {
          sandbox: makeSandboxSpec({ writePaths: [path.dirname(personalFile)] }),
          paths: [{ path: personalFile, mode: "read" }],
        }),
      ),
    ).toBe("allow");
    expect(
      engine.check(
        policyContextFor(OWNER_CLI, "write_file", {
          sandbox: makeSandboxSpec({ writePaths: [path.dirname(personalFile)] }),
          paths: [{ path: personalFile, mode: "write", content: "x" }],
        }),
      ),
    ).toBe("allow");
  });
});

// ── 크론 세션 ────────────────────────────────────────────────────────────────

describe("owner가 등록한 크론 잡 세션", () => {
  it("개인 기억은 컨텍스트에 주입되지 않는다 (PM-25 2026-10-17 개정 — #188 에서 열린 읽기가 닫힌다)", async () => {
    const assembled = await assembleContextFor(service, REGISTERED_CRON);
    expect(assembled).not.toContain(MEMORY_MARKER);
    expect(assembled).not.toContain(TODO_MARKER);
  });

  it("PM-02 RP-6 집 안 bash 는 허용된다 — 쓰기 범위는 경로 계층, 외부 네트워크는 커널이 막는다", () => {
    expect(makeEngine().check(policyContextFor(REGISTERED_CRON, "bash", { command: "ls" }))).toBe(
      "allow",
    );
  });

  it("개인층 파일에 쓰지 못한다", () => {
    const verdict = makeEngine().check(
      policyContextFor(REGISTERED_CRON, "write_file", {
        paths: [{ path: personalFile, mode: "write", content: "x" }],
      }),
    );
    expect(verdict).toBe("deny");
  });

  /**
   * 승격(요구사항 #3a·OQ3)에서 열렸던 개인층 읽기는 2026-10-17(PM-25 개정)에 다시 닫혔다 — 예약 실행은 개인 기억을
   * 받지 않는다. 쓰기는 처음부터 닫혀 있었다.
   */
  it("개인층 파일을 도구로 읽을 수 없다", () => {
    const readOf = (file: string) =>
      makeEngine().check(
        policyContextFor(REGISTERED_CRON, "read_file", {
          paths: [{ path: path.join(path.dirname(personalFile), file), mode: "read" }],
        }),
      );
    expect(readOf("todo.md")).toBe("deny");
    expect(readOf("memory.md")).toBe("deny");
  });
});
